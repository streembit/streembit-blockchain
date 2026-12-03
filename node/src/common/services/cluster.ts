/**
 * Cluster service: the status of this machine in the Accountable Node's cluster, held in memory.
 *
 * A module asks the status in one of two ways. What must be right at the moment of an act (writing a block,
 * accepting a transaction) asks getNodeStatus or requireActive at that act. What only runs while the machine is
 * active (the validator service, the mint scheduler, the lookup client) is started and stopped on the status
 * event, NODE_EVENTS.STATUS_CHANGED of the node events (nodeevents.ts).
 *
 * Every machine of the Accountable Node starts standby; joinCluster, called at the end of the node's start, is
 * where a machine becomes active.
 *
 * Which machine is active is decided in one of two ways, by the config. With an etcd section the lease decides:
 * every machine campaigns for it, the one that holds it becomes active, and a machine that can no longer confirm
 * that it holds it becomes standby. Without an etcd section the operator decides, with the commands set-active
 * and set-standby (makeActive, makeStandby); a machine without a cluster section is the only one and becomes
 * active by itself.
 *
 * A machine becomes active only after it has caught up with the other machines of its cluster. The cluster
 * service does not know how that is done or by which module: it emits NODE_EVENTS.CATCHUP_REQUEST with a
 * callback, the module that performs the catch-up calls the callback with the result, and only a successful
 * result sets the status. A failed catch-up leaves the machine standby; under a lease the machine then gives the
 * lease up, so another machine can win it. Without a lease makeActive does not check that no other machine is
 * active: the operator makes the active machine standby first.
 *
 * The lease. The library reports a lost lease only after twice the lease time, while etcd frees it after one, so
 * the active machine does not wait for that report: every third of the lease time it asks etcd who holds the
 * lease, and when no answer has named this machine for two thirds of the lease time it becomes standby by itself,
 * before etcd can have elected another machine. The same rule is asked at every act of the active machine
 * (requireActive), so a machine that was frozen for longer than that writes no block when it runs again.
 *
 * Leaving active by choice (set-standby, the stop of the process) is done in order: the machine asks with
 * NODE_EVENTS.LEAVE_ACTIVE_REQUEST, stays active until the set in work is finished, becomes standby, and only then
 * gives the lease up. A lost lease is not a choice: the machine becomes standby at once.
 */

import { Etcd3 } from 'etcd3';
import type { Campaign, Election } from 'etcd3';
import { IsCreatorIdentity, ClusterMachines, ClusterSelfUrl, EtcdLease } from './config';
import nodeEvents, { NODE_EVENTS, type CatchUpDone } from './nodeevents';
import { AppError, ErrorCode } from '../errors';
import { logger } from '../util/logger';

/** The status of a machine of the Accountable Node: the active machine produces the blocks, a standby machine receives them */
export enum NodeStatus {
    ACTIVE = 'active',
    STANDBY = 'standby'
}

let initialized = false;
// null on a validator: it is not a machine of an Accountable Node's cluster and has no status
let status: NodeStatus | null = null;

// The name of the election in etcd; the machines of one Accountable Node campaign in it
const ELECTION_NAME = 'accountable-node';
// A machine that gave the lease up, lost it or failed to campaign campaigns again after this pause
const CAMPAIGN_PAUSE_MS = 5_000;

// The lease, on a machine whose config has an etcd section; all null or zero otherwise
let etcd: Etcd3 | null = null;
let election: Election | null = null;
// The campaign this machine runs now; null between two campaigns. Events of an earlier campaign are ignored
let campaign: Campaign | null = null;
// What this machine campaigns with: its URL in the cluster section and its start, so no two processes share it
let campaignValue = '';
let leaseMs = 0;
// When etcd last named this machine as the holder of the lease (ms epoch)
let lastConfirmed = 0;
let confirmTimer: NodeJS.Timeout | null = null;
let campaignTimer: NodeJS.Timeout | null = null;
// Set once a failed campaign was reported, so an unreachable etcd logs one line, not one per attempt
let campaignFailing = false;
// Set by leaveCluster: the process is stopping and campaigns no more
let leaving = false;

/**
 * The one place that changes the status: it stores the new status and emits the status event. Everything that
 * makes this machine active or standby goes through it.
 */
function setStatus(next: NodeStatus): void {
    status = next;
    nodeEvents.emit(NODE_EVENTS.STATUS_CHANGED, next);
}

/**
 * Ask for the catch-up and wait for its answer: the height this machine is at. Rejects when the catch-up
 * failed, and at once when no module listens for the request.
 */
function requestCatchUp(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const done: CatchUpDone = (error, height) => {
            if (error) {
                reject(new AppError(ErrorCode.ERR_SYNC_FAILED, `This machine could not catch up with the other machines of its cluster and stays standby: ${error.message}`));
                return;
            }
            resolve(height ?? 0);
        };
        if (!nodeEvents.emit(NODE_EVENTS.CATCHUP_REQUEST, done)) {
            reject(new AppError(ErrorCode.ERR_NOT_INITIALIZED, 'No module answers the catch-up request: the block transport of this node is not initialised; this machine stays standby'));
        }
    });
}

/**
 * Set the status the machine starts with: every machine of the Accountable Node starts standby. A validator has
 * no status.
 */
export async function initCluster(): Promise<void> {
    status = IsCreatorIdentity() ? NodeStatus.STANDBY : null;
    initialized = true;
}

/** Campaign for the lease. The machine that holds it is told by the campaign's elected event; a failed campaign by its error event */
function startCampaign(): void {
    if (!election || leaving) {
        return;
    }
    const current = election.campaign(campaignValue);
    campaign = current;
    current.on('elected', () => {
        void onElected(current);
    });
    current.on('error', (error) => {
        endCampaign(current, error instanceof Error ? error.message : String(error));
    });
}

/** Campaign again after the pause, so that another machine can win the lease in between */
function campaignAfterPause(): void {
    if (leaving || campaignTimer) {
        return;
    }
    campaignTimer = setTimeout(() => {
        campaignTimer = null;
        startCampaign();
    }, CAMPAIGN_PAUSE_MS);
}

function stopConfirming(): void {
    if (confirmTimer) {
        clearInterval(confirmTimer);
        confirmTimer = null;
    }
}

/**
 * This machine holds the lease: it catches up with the other machines of the cluster, and only then becomes
 * active and starts confirming the lease. When the catch-up fails it gives the lease up and campaigns again
 * after the pause, so another machine can win.
 */
async function onElected(current: Campaign): Promise<void> {
    if (campaign !== current) {
        return;
    }
    campaignFailing = false;
    logger.info('[Cluster] This machine holds the lease; catching up before it becomes active');
    try {
        const height = await requestCatchUp();
        if (campaign !== current) {
            return;
        }
        lastConfirmed = Date.now();
        confirmTimer = setInterval(() => {
            void confirmLease(current);
        }, leaseMs / 3);
        logger.info(`[Cluster] This machine holds the lease and is at height ${height}: it becomes active`);
        changeStatus(NodeStatus.ACTIVE);
    } catch (error) {
        logger.error(`[Cluster] This machine holds the lease but does not become active: ${error instanceof Error ? error.message : String(error)}; it gives the lease up and campaigns again in ${CAMPAIGN_PAUSE_MS / 1000} s`);
        endCampaign(current, null);
    }
}

/**
 * Ask etcd who holds the lease. An answer that names this machine confirms it. When another machine is named,
 * or no answer has named this machine for two thirds of the lease time, this machine is no longer the active one.
 */
async function confirmLease(current: Campaign): Promise<void> {
    if (campaign !== current || !election) {
        return;
    }
    try {
        const holder = await election.leader();
        if (campaign !== current) {
            return;
        }
        if (holder === campaignValue) {
            lastConfirmed = Date.now();
            return;
        }
        endCampaign(current, `etcd names ${holder ?? 'no machine'} as the holder of the lease`);
        return;
    } catch (error) {
        logger.debug(`[Cluster] The lease was not confirmed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (campaign === current && leaseStale()) {
        endCampaign(current, `etcd has not confirmed the lease for ${Date.now() - lastConfirmed} ms`);
    }
}

/** True when etcd has not named this machine as the holder of the lease for two thirds of the lease time */
function leaseStale(): boolean {
    return Date.now() - lastConfirmed >= (2 * leaseMs) / 3;
}

/**
 * Stop being the active machine in order. The machine stays active until the module that works on sets answers
 * that the set in work is finished and no further one is started; the status becomes standby inside that answer.
 * With nobody listening, and on a machine that is not active, there is nothing to wait for.
 */
function leaveActive(): Promise<void> {
    return new Promise<void>((resolve) => {
        const done = (): void => {
            if (getNodeStatus() === NodeStatus.ACTIVE) {
                changeStatus(NodeStatus.STANDBY);
            }
            resolve();
        };
        if (getNodeStatus() !== NodeStatus.ACTIVE || !nodeEvents.emit(NODE_EVENTS.LEAVE_ACTIVE_REQUEST, done)) {
            done();
        }
    });
}

/**
 * End this campaign: the machine becomes standby if it was active, gives the lease up, and campaigns again after
 * the pause. reason is why the lease or the campaign was lost; null when the machine gives the lease up itself.
 */
function endCampaign(current: Campaign, reason: string | null): void {
    if (campaign !== current) {
        return;
    }
    campaign = null;
    stopConfirming();
    if (getNodeStatus() === NodeStatus.ACTIVE) {
        if (reason !== null) {
            logger.error(`[Cluster] This machine no longer holds the lease (${reason}): it becomes standby`);
        }
        changeStatus(NodeStatus.STANDBY);
    } else if (reason !== null && !campaignFailing) {
        campaignFailing = true;
        logger.error(`[Cluster] The campaign for the lease failed (${reason}); this machine stays standby and campaigns again every ${CAMPAIGN_PAUSE_MS / 1000} s`);
    }
    current.resign().catch(() => undefined);
    campaignAfterPause();
}

/**
 * Join the cluster: called once by the application start, after everything of the node is initialised. This is
 * where a machine starts on its way to becoming active. With an etcd section it starts campaigning for the lease
 * and stays standby until it holds it. Without one, a machine with a cluster section stays standby until the
 * operator's command, and a machine without a cluster section, the only one, becomes active here. A validator
 * has no status.
 */
export async function joinCluster(): Promise<void> {
    if (getNodeStatus() !== NodeStatus.STANDBY) {
        return;
    }
    const lease = EtcdLease();
    if (lease) {
        leaseMs = lease.leaseSeconds * 1000;
        campaignValue = `${ClusterSelfUrl()} started ${new Date().toISOString()}`;
        // A call that is not a stream gives up after a third of the lease time, so an unreachable etcd is noticed in time
        etcd = new Etcd3({ hosts: lease.hosts, dialTimeout: leaseMs / 3, defaultCallOptions: context => context.isStream ? {} : { deadline: Date.now() + leaseMs / 3 } });
        election = etcd.election(ELECTION_NAME, lease.leaseSeconds);
        leaving = false;
        logger.info(`[Cluster] Campaigning for the lease at ${lease.hosts.join(', ')} with a lease time of ${lease.leaseSeconds} s`);
        startCampaign();
        return;
    }
    if (ClusterMachines().length === 0) {
        setStatus(NodeStatus.ACTIVE);
    }
}

/**
 * Leave the cluster: called when the process stops. An active machine finishes the set in work and becomes
 * standby. With an etcd section it then gives the lease up, so another machine wins it at once and does not wait
 * for the lease to run out, and the connection to etcd is closed.
 */
export async function leaveCluster(): Promise<void> {
    leaving = true;
    if (campaignTimer) {
        clearTimeout(campaignTimer);
        campaignTimer = null;
    }
    await leaveActive();
    stopConfirming();
    const current = campaign;
    campaign = null;
    if (current) {
        await current.resign().catch(() => undefined);
    }
    if (etcd) {
        etcd.close();
        etcd = null;
        election = null;
    }
}

/**
 * Make this machine the active machine of the Accountable Node: the operator's command set-active. Without an
 * etcd section the machine first catches up with the other machines of its cluster; only then is the status set.
 * When the catch-up fails the machine stays standby and the error says why. Returns the status after the call; a
 * machine that is already active stays as it is, asks for no catch-up, and nothing is emitted. With an etcd
 * section the lease decides and the command is refused.
 */
export async function makeActive(): Promise<NodeStatus> {
    if (getNodeStatus() === NodeStatus.STANDBY) {
        if (EtcdLease()) {
            throw new AppError(ErrorCode.ERR_FORBIDDEN, 'The etcd lease decides which machine is active: make the active machine standby (set-standby) and another machine takes over');
        }
        await requestCatchUp();
    }
    return changeStatus(NodeStatus.ACTIVE);
}

/**
 * Make this machine a standby machine: the operator's command set-standby. The active machine first finishes the
 * set in work; then the write routes refuse, the engine writes no block, and the services of the active machine
 * stop on the status event. Returns the status after the call; a machine that is already standby stays as it is
 * and nothing is emitted. With an etcd section the machine then gives the lease up and campaigns again after the
 * pause, so another machine takes over: the planned switch.
 */
export async function makeStandby(): Promise<NodeStatus> {
    if (getNodeStatus() !== NodeStatus.ACTIVE) {
        return changeStatus(NodeStatus.STANDBY);
    }
    const current = campaign;
    await leaveActive();
    if (current) {
        logger.info('[Cluster] set-standby: this machine gives the lease up');
        endCampaign(current, null);
    }
    return NodeStatus.STANDBY;
}

function changeStatus(next: NodeStatus): NodeStatus {
    if (getNodeStatus() === null) {
        throw new AppError(ErrorCode.ERR_FORBIDDEN, 'A validator is not a machine of an Accountable Node and has no active or standby status');
    }
    if (getNodeStatus() !== next) {
        setStatus(next);
    }
    return next;
}

/**
 * The status of this machine at this moment; null on a validator. A caller that needs the active machine
 * compares with NodeStatus.ACTIVE, never with "not STANDBY", which is also true on a validator.
 */
export function getNodeStatus(): NodeStatus | null {
    if (!initialized) {
        throw new Error('Cluster service not initialized');
    }
    return status;
}

/**
 * Thrown by requireActive: this machine is not the active one at this moment. It carries no context, and its text
 * is for the client: whether a machine is active or standby is internal, the client is told to send the request
 * again. Code inside the node recognises the refusal by this type.
 */
export class NotActiveError extends AppError {
    constructor() {
        super(ErrorCode.ERR_NOT_INITIALIZED, 'The node is not accepting requests at the moment; send the request again');
        this.name = 'NotActiveError';
    }
}

/**
 * Throws unless this machine is the active one at this moment. The one rule for everything that only the active
 * machine does: a write route refuses its request with it (HTTP 503), the creator engine drops the set in work.
 * Under a lease the machine is the active one only while etcd confirmed that within two thirds of the lease time:
 * a machine that was frozen for longer becomes standby here, before its timer has run again.
 */
export function requireActive(): void {
    if (getNodeStatus() !== NodeStatus.ACTIVE) {
        throw new NotActiveError();
    }
    const current = campaign;
    if (current && leaseStale()) {
        endCampaign(current, `etcd has not confirmed the lease for ${Date.now() - lastConfirmed} ms`);
        throw new NotActiveError();
    }
}
