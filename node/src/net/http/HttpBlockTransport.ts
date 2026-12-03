/**
 * HTTP Block Transport Implementation
 *
 * Signed HTTP mesh-based block propagation transport. Replaces the broker
 * (NATS JetStream) with direct peer-to-peer REST communication:
 * - Publish: signed POST /p2p/stream/publish fan-out to all registered peers (via PeerMesh)
 * - Live consume: peers push blocks to this node's external REST server
 * - Catch-up: on start and periodically, query the Accountable Node peers' /p2p/latest and fetch
 *   missing ranges via /p2p/blocks from the one with the highest tip until the local chain matches it
 *
 * Both the live push path and the catch-up path hand each block over through PeerMesh.deliverInboundBlock,
 * which emits the node event BLOCK_RECEIVED. The transport does nothing with a block itself: the engine service
 * decides whether it is the next block of this node's chain and writes it.
 *
 * The transport also answers the cluster service's catch-up request: before a machine of the Accountable Node
 * becomes active it must be at the highest height the other machines of its cluster report.
 */

import type { Block, BlockTransport } from 'streembit-bc-types';
import { logger } from '../../common/util/logger';
import { getCurrentNodeIdentity } from '../../common/services/registry';
import { getPeerMesh, CLUSTER_ROLE } from '../../api/rest/service/PeerMesh';
import { getNodeStatus, NodeStatus } from '../../common/services/cluster';
import nodeEvents, { NODE_EVENTS, type CatchUpDone } from '../../common/services/nodeevents';
import { getBlocksCount, getBlockIndexByCount } from '../../storage';

// How often the Accountable Node peers' tips are polled: the safety net for missed pushes, and this node's
// check that it can reach its Accountable Node
const SYNC_POLL_INTERVAL_MS = 5_000;

// After a round that failed (a peer did not serve a range, or a block was not applied) no round is started for
// this long, whether the poll timer or a gap asks for one
const SYNC_PAUSE_AFTER_FAILURE_MS = 30_000;

// Consecutive polls on which no Accountable Node peer answered before it is reported unreachable, once
const CREATOR_MISSES_BEFORE_REPORT = 3;

// Number of blocks fetched per range request during catch-up
const RANGE_WINDOW = 50;

/** A peer's answer to the tip question */
interface PeerTip {
    peer: string;
    height: number;
    hash: string;
}

/** What one catch-up round found: this node's height after it, the highest height a peer reported, that peer, and every tip that was answered */
interface RoundResult {
    local: number;
    target: number;
    source: string | null;
    tips: PeerTip[];
}

/** The Accountable Node's reachability as this node sees it, for the status route: the last answer and since when it is reported unreachable (ms epoch) */
export interface CreatorContact {
    lastContact: number | null;
    unreachableSince: number | null;
}

export class HttpBlockTransport implements BlockTransport {
    private nodeId: string = '';
    private started = false;
    // The catch-up rounds run one after the other through this chain; pending counts the rounds waiting or running
    private chain: Promise<void> = Promise.resolve();
    private pending = 0;
    // The node events are subscribed to once, however often initialize runs
    private subscribed = false;
    private pollTimer: NodeJS.Timeout | null = null;
    // No round is started before this time (ms epoch); set when a round failed
    private pausedUntil = 0;
    // Consecutive polls on which no Accountable Node peer answered, when the first of them was, the last answer, and since when the outage is reported
    private creatorMisses = 0;
    private firstMissAt = 0;
    private lastCreatorContact: number | null = null;
    private creatorUnreachableSince: number | null = null;

    /**
     * Resolve node identity and listen for the node events the transport reacts to: a gap that a received
     * block revealed, and the catch-up request of the cluster service.
     */
    async initialize(): Promise<void> {
        const identity = await getCurrentNodeIdentity();
        this.nodeId = identity.nodeId;

        if (!this.subscribed) {
            this.subscribed = true;
            // A received block showed that blocks are missing: catch up at once
            nodeEvents.on(NODE_EVENTS.BLOCK_GAP, () => {
                void this.syncOnce();
            });
            // The cluster service asks for a catch-up before this machine becomes active
            nodeEvents.on(NODE_EVENTS.CATCHUP_REQUEST, (done) => {
                void this.catchUp(done);
            });
        }

        logger.info(`[HttpBlockTransport] Initialized for node ${this.nodeId}`);
    }

    /**
     * Publish a block to all registered peers (best-effort fan-out).
     * Per the accountable-node authority model, publication is not gated on
     * peer acknowledgements; failures are logged and lagging peers recover
     * through their periodic catch-up sync.
     */
    async publishBlock(block: Block, blockCount: number): Promise<void> {
        await getPeerMesh().broadcastBlock(block, blockCount);
        logger.debug(`[HttpBlockTransport] Block ${blockCount} queued for ${getPeerMesh().listPeers().length} peer(s)`);
    }

    /**
     * Start consuming blocks: run an initial catch-up sync against peers,
     * then poll periodically as a safety net for missed pushes.
     * Live inbound blocks arrive via the external REST server route
     * (/p2p/stream/publish) independently of this loop.
     */
    async startConsuming(localBlockCount: number): Promise<void> {
        this.started = true;

        logger.info(`[HttpBlockTransport] Starting consumer at local block count ${localBlockCount}`);

        await this.syncOnce();

        this.pollTimer = setInterval(() => {
            void this.syncOnce();
        }, SYNC_POLL_INTERVAL_MS);
    }

    /**
     * Stop the periodic sync poll
     */
    async stopConsuming(): Promise<void> {
        this.started = false;
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        logger.info('[HttpBlockTransport] Consumer stopped');
    }

    /**
     * Transport health: the HTTP mesh has no broker to check; the transport
     * is healthy once initialized. Peer reachability is handled per-request.
     */
    async isHealthy(): Promise<boolean> {
        return true;
    }

    /**
     * One catch-up round from the poll timer or the gap handler. No round is started while one is waiting or
     * running, nor during the pause after a failed round; a failure is logged and tried again after the pause.
     */
    private async syncOnce(): Promise<void> {
        if (this.pending > 0 || !this.started || Date.now() < this.pausedUntil) {
            return;
        }
        try {
            await this.queued(() => this.runRound());
        } catch (error) {
            this.pausedUntil = Date.now() + SYNC_PAUSE_AFTER_FAILURE_MS;
            logger.error(`[HttpBlockTransport] Catch-up sync failed, next round in ${SYNC_PAUSE_AFTER_FAILURE_MS / 1000} s: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Run fn after every round queued before it and before any queued after it, so two rounds never run at the
     * same time. pending counts the rounds waiting or running.
     */
    private queued<T>(fn: () => Promise<T>): Promise<T> {
        this.pending += 1;
        const run = this.chain.then(fn);
        const settle = (): void => { this.pending -= 1; };
        this.chain = run.then(settle, settle);
        return run;
    }

    /**
     * The answer to the cluster service's catch-up request, made when this machine is about to become active. Its
     * round is queued behind a round in progress, so the heights it compares are asked after the request. The
     * answer is the height reached; it is an error when the consumer is not started, when the round failed, when
     * this machine could not reach the highest height a machine reported, or when a machine holds a different
     * block than this machine at a height both have. A machine that does not answer reports nothing and is left
     * out. done is called exactly once.
     */
    private async catchUp(done: CatchUpDone): Promise<void> {
        let failure: Error | null = null;
        let height = 0;
        try {
            if (!this.started) {
                throw new Error('the block consumer of this node is not started');
            }
            const result = await this.queued(() => this.runRound());
            if (result.local < result.target) {
                throw new Error(`at height ${result.local}, below height ${result.target} reported by ${result.source}`);
            }
            const differing = await this.differingMachine(result.tips, result.local);
            if (differing) {
                throw new Error(`the block of this machine at height ${differing.height} is not the block ${differing.peer} holds at that height: the two chains differ`);
            }
            height = result.local;
            logger.info(`[HttpBlockTransport] Catch-up before becoming active complete at height ${height}`);
        } catch (error) {
            failure = error instanceof Error ? error : new Error(String(error));
        }
        if (failure) {
            done(failure);
        } else {
            done(null, height);
        }
    }

    /**
     * The first machine whose tip is not this machine's block at that height, among the machines that answered
     * with a height this machine has; null when every such tip is on this machine's chain. An empty chain has no
     * block to compare.
     */
    private async differingMachine(tips: PeerTip[], local: number): Promise<PeerTip | null> {
        for (const tip of tips) {
            if (tip.height < 1 || tip.height > local) {
                continue;
            }
            const own = await getBlockIndexByCount(tip.height);
            if (!own || own.hash !== tip.hash) {
                return tip;
            }
        }
        return null;
    }

    /**
     * One catch-up round: ask every source peer for its tip at the same time, then fetch the missing ranges from
     * the one with the highest tip until the local chain has caught up. Returns this node's height after the
     * round, the highest height a peer reported, and every tip that was answered; throws when a range request or
     * a block application fails.
     */
    private async runRound(): Promise<RoundResult> {
        // Only Accountable Nodes define the tip; validators are mirrors and are never a sync source. A standby
        // machine of the Accountable Node catches up from the other machines of its cluster
        const mesh = getPeerMesh();
        const peerIds = mesh.listPeersByRole(getNodeStatus() === NodeStatus.STANDBY ? CLUSTER_ROLE : 'creator');
        if (peerIds.length === 0) {
            const count = await getBlocksCount();
            return { local: count, target: count, source: null, tips: [] };
        }

        // Every peer is asked at once: the round waits for the slowest answer or one timeout, not for their sum
        const answers = await Promise.allSettled(peerIds.map(peerId => mesh.requestLatest(peerId)));
        const tips: PeerTip[] = [];
        answers.forEach((answer, i) => {
            if (answer.status === 'fulfilled') {
                tips.push({ peer: peerIds[i], height: answer.value.height, hash: answer.value.hash });
            } else {
                logger.debug(`[HttpBlockTransport] Peer ${peerIds[i]} tip query failed: ${answer.reason instanceof Error ? answer.reason.message : String(answer.reason)}`);
            }
        });
        this.noteCreatorPoll(peerIds, tips.length > 0);

        // The best tip among the peers that answered
        let best: PeerTip | null = null;
        for (const tip of tips) {
            if (tip.height > (best ? best.height : 0)) {
                best = tip;
            }
        }

        let localCount = await getBlocksCount();
        if (!best || best.height <= localCount) {
            return { local: localCount, target: localCount, source: best ? best.peer : null, tips };
        }
        const bestPeer = best.peer;
        const bestHeight = best.height;

        logger.info(`[HttpBlockTransport] Catch-up sync from peer ${bestPeer}: local=${localCount} remote=${bestHeight}`);

        while (localCount < bestHeight) {
            const start = localCount + 1;
            const end = Math.min(start + RANGE_WINDOW - 1, bestHeight);

            const range = await mesh.requestRange(bestPeer, { start, end });
            if (!range.blocks || range.blocks.length === 0) {
                logger.warn(`[HttpBlockTransport] Peer ${bestPeer} returned empty range ${start}-${end}, stopping catch-up round`);
                break;
            }

            for (const envelope of range.blocks) {
                await mesh.deliverInboundBlock(envelope);
            }

            const newCount = await getBlocksCount();
            if (newCount <= localCount) {
                logger.warn(`[HttpBlockTransport] Catch-up made no progress at height ${localCount + 1}, stopping round`);
                break;
            }
            localCount = newCount;
        }

        logger.info(`[HttpBlockTransport] Catch-up sync round complete, local block count ${localCount}`);
        return { local: localCount, target: bestHeight, source: bestPeer, tips };
    }

    /**
     * One poll's outcome. An answer from any Accountable Node peer is contact. CREATOR_MISSES_BEFORE_REPORT
     * misses in a row are reported once at error, since this node then receives no set and closes no gap; the
     * return is reported once at info with the outage length. A single missed poll logs nothing above debug.
     */
    private noteCreatorPoll(peerIds: string[], answered: boolean): void {
        const now = Date.now();
        if (answered) {
            this.lastCreatorContact = now;
            this.creatorMisses = 0;
            if (this.creatorUnreachableSince !== null) {
                logger.info(`[HttpBlockTransport] Accountable Node reachable again after ${Math.round((now - this.creatorUnreachableSince) / 1000)} s`);
                this.creatorUnreachableSince = null;
            }
            return;
        }
        this.creatorMisses += 1;
        if (this.creatorMisses === 1) {
            this.firstMissAt = now;
        }
        if (this.creatorMisses === CREATOR_MISSES_BEFORE_REPORT && this.creatorUnreachableSince === null) {
            this.creatorUnreachableSince = this.firstMissAt;
            logger.error(`[HttpBlockTransport] Accountable Node unreachable: ${peerIds.join(',')} failed ${this.creatorMisses} consecutive tip queries over ${Math.round((now - this.firstMissAt) / 1000)} s; this node receives no set and closes no gap until it answers`);
        }
    }

    /** The Accountable Node's reachability for the status route; null on a node without an Accountable Node peer */
    creatorContact(): CreatorContact | null {
        if (getPeerMesh().listPeersByRole('creator').length === 0) {
            return null;
        }
        return { lastContact: this.lastCreatorContact, unreachableSince: this.creatorUnreachableSince };
    }
}

/* ------------------------ Block Transport Singleton --------------------- */

let _blockTransport: HttpBlockTransport | null = null;

/**
 * Get the singleton BlockTransport instance
 */
function getBlockTransport(): HttpBlockTransport {
    if (!_blockTransport) {
        _blockTransport = new HttpBlockTransport();
    }
    return _blockTransport;
}

/**
 * Initialize the block transport
 * Must be called during bootstrap after the registry and PeerMesh are ready
 */
export async function initBlockTransport(): Promise<void> {
    await getBlockTransport().initialize();
}

/* ----------------------- Block Transport Facade ------------------------ */

/**
 * Publish a block to the transport layer
 */
export async function publishBlock(block: Block, blockCount: number): Promise<void> {
    return getBlockTransport().publishBlock(block, blockCount);
}

/**
 * Start consuming blocks from the transport layer
 */
export async function startBlockConsumer(localBlockCount: number): Promise<void> {
    return getBlockTransport().startConsuming(localBlockCount);
}

/**
 * Stop consuming blocks (graceful shutdown)
 */
export async function stopBlockConsumer(): Promise<void> {
    return getBlockTransport().stopConsuming();
}

/**
 * The Accountable Node's reachability as this node sees it, for the status route; null on a node without an Accountable Node peer
 */
export function creatorContact(): CreatorContact | null {
    return getBlockTransport().creatorContact();
}
