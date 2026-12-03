/**
 * Cluster service: the status of this machine in the Accountable Node's cluster, held in memory.
 *
 * A module asks the status in one of two ways. What must be right at the moment of an act (writing a block,
 * accepting a transaction) asks getNodeStatus or requireActive at that act. What only runs while the machine is
 * active (the validator service, the mint scheduler, the lookup client) is started and stopped on the status
 * event, registered with onNodeStatusChange.
 *
 * Every machine of the Accountable Node starts standby; joinCluster, called at the end of the node's start, is
 * where a machine becomes active.
 *
 * The operator changes the status of a running machine with the commands set-active and set-standby
 * (makeActive, makeStandby).
 *
 * A machine becomes active only after it has caught up with the other machines of its cluster. The cluster
 * service does not know how that is done or by which module: it emits the catch-up event with a callback, the
 * module that performs the catch-up (subscribed with onCatchUpRequest) calls the callback with the result, and
 * only a successful result sets the status. A failed catch-up leaves the machine standby.
 *
 * MOCK: joinCluster makes the machine without a cluster section active. makeActive does not check that no other
 * machine is active: that is what the lease will decide. The lease will become active through the same order,
 * catch-up then status; getNodeStatus and the events stay as they are for their callers.
 */

import { EventEmitter } from 'node:events';
import { IsCreatorIdentity, ClusterMachines } from './config';
import { AppError, ErrorCode } from '../errors';

/** The status of a machine of the Accountable Node: the active machine produces the blocks, a standby machine receives them */
export enum NodeStatus {
    ACTIVE = 'active',
    STANDBY = 'standby'
}

let initialized = false;
// null on a validator: it is not a machine of an Accountable Node's cluster and has no status
let status: NodeStatus | null = null;

// The events are local to the node: whether a machine is active or standby is internal
const STATUS_EVENT = 'status';
const CATCHUP_EVENT = 'catchup';
const statusEvents = new EventEmitter();

/** The answer to a catch-up request: an error when the machine could not catch up, otherwise the height it is at */
export type CatchUpDone = (error: Error | null, height?: number) => void;

/**
 * The one place that changes the status: it stores the new status and emits the status event. Everything that
 * makes this machine active or standby goes through it.
 */
function setStatus(next: NodeStatus): void {
    status = next;
    statusEvents.emit(STATUS_EVENT, next);
}

/** Register a listener that is called with the new status each time this machine becomes active or standby */
export function onNodeStatusChange(listener: (status: NodeStatus) => void): void {
    statusEvents.on(STATUS_EVENT, listener);
}

/**
 * The module that performs the catch-up subscribes here. Its listener is called when this machine is about to
 * become active, with the callback it must call exactly once, on success and on failure.
 */
export function onCatchUpRequest(listener: (done: CatchUpDone) => void): void {
    statusEvents.on(CATCHUP_EVENT, listener);
}

/**
 * Ask for the catch-up and wait for its answer: the height this machine is at. Rejects when the catch-up
 * failed, and at once when no module is subscribed to the request.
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
        if (!statusEvents.emit(CATCHUP_EVENT, done)) {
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

/**
 * Join the cluster: called once by the application start, after everything of the node is initialised. This is
 * where a machine becomes active.
 *
 * MOCK: for now it emulates that this machine has become the active machine of the cluster and emits the status
 * event. That holds for a machine of the Accountable Node without a cluster section; a machine with a cluster
 * section stays standby and nothing is emitted, and a validator has no status. The lease (acquired, lost) and the
 * operator command will call setStatus from here.
 */
export async function joinCluster(): Promise<void> {
    if (getNodeStatus() === NodeStatus.STANDBY && ClusterMachines().length === 0) {
        setStatus(NodeStatus.ACTIVE);
    }
}

/**
 * Make this machine the active machine of the Accountable Node: the operator's command set-active. The machine
 * first catches up with the other machines of its cluster; only then is the status set. When the catch-up fails
 * the machine stays standby and the error says why. Returns the status after the call; a machine that is already
 * active stays as it is, asks for no catch-up, and nothing is emitted.
 */
export async function makeActive(): Promise<NodeStatus> {
    if (getNodeStatus() === NodeStatus.STANDBY) {
        await requestCatchUp();
    }
    return changeStatus(NodeStatus.ACTIVE);
}

/**
 * Make this machine a standby machine: the operator's command set-standby. From this moment the write routes
 * refuse, the engine writes no block, and the services of the active machine stop on the status event. Returns
 * the status after the call; a machine that is already standby stays as it is and nothing is emitted.
 */
export async function makeStandby(): Promise<NodeStatus> {
    return changeStatus(NodeStatus.STANDBY);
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
 */
export function requireActive(): void {
    if (getNodeStatus() !== NodeStatus.ACTIVE) {
        throw new NotActiveError();
    }
}
