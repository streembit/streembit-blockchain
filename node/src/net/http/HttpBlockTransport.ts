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
 * Both the live push path and the catch-up path apply blocks through
 * PeerMesh.processInboundPublish, which serializes application, verifies the
 * block hash, handles duplicates idempotently and writes published markers.
 */

import type { Block, BlockTransport } from 'streembit-bc-types';
import { logger } from '../../common/util/logger';
import { getCurrentNodeIdentity } from '../../common/services/registry';
import { getPeerMesh, CLUSTER_ROLE } from '../../api/rest/service/PeerMesh';
import { getNodeStatus, NodeStatus } from '../../common/services/cluster';
import { engineHalt } from '../../consensus/engine/EngineService';
import { getBlocksCount } from '../../storage';

// How often the Accountable Node peers' tips are polled: the safety net for missed pushes, and this node's
// check that it can reach its Accountable Node
const SYNC_POLL_INTERVAL_MS = 5_000;

// Consecutive polls on which no Accountable Node peer answered before it is reported unreachable, once
const CREATOR_MISSES_BEFORE_REPORT = 3;

// Number of blocks fetched per range request during catch-up
const RANGE_WINDOW = 50;

/** The Accountable Node's reachability as this node sees it, for the status route: the last answer and since when it is reported unreachable (ms epoch) */
export interface CreatorContact {
    lastContact: number | null;
    unreachableSince: number | null;
}

export class HttpBlockTransport implements BlockTransport {
    private nodeId: string = '';
    private started = false;
    private syncing = false;
    private pollTimer: NodeJS.Timeout | null = null;
    // Consecutive polls on which no Accountable Node peer answered, when the first of them was, the last answer, and since when the outage is reported
    private creatorMisses = 0;
    private firstMissAt = 0;
    private lastCreatorContact: number | null = null;
    private creatorUnreachableSince: number | null = null;

    /**
     * Resolve node identity and register the gap handler so an inbound block
     * that reveals a local gap triggers an immediate catch-up sync.
     */
    async initialize(): Promise<void> {
        const identity = await getCurrentNodeIdentity();
        this.nodeId = identity.nodeId;

        getPeerMesh().setGapHandler(() => {
            void this.syncOnce();
        });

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
     * One catch-up round: find the best Accountable Node tip and fetch missing ranges
     * until the local chain has caught up. Re-entrancy is guarded so the
     * poll timer, the gap handler and manual triggers cannot overlap.
     */
    private async syncOnce(): Promise<void> {
        if (this.syncing || !this.started) {
            return;
        }
        // A halted node fetches nothing: the creator's block does not apply here and an operator must act
        if (engineHalt()) {
            return;
        }
        this.syncing = true;

        try {
            // Only Accountable Nodes define the tip; validators are mirrors and are never a sync source. A standby
            // machine of the Accountable Node catches up from the other machines of its cluster
            const mesh = getPeerMesh();
            const peerIds = mesh.listPeersByRole(getNodeStatus() === NodeStatus.STANDBY ? CLUSTER_ROLE : 'creator');
            if (peerIds.length === 0) {
                return;
            }

            // Find the best tip among the reachable Accountable Nodes
            let bestPeer: string | null = null;
            let bestHeight = 0;
            let answered = false;
            for (const peerId of peerIds) {
                try {
                    const latest = await mesh.requestLatest(peerId);
                    answered = true;
                    if (latest.height > bestHeight) {
                        bestHeight = latest.height;
                        bestPeer = peerId;
                    }
                } catch (error) {
                    logger.debug(`[HttpBlockTransport] Peer ${peerId} tip query failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            this.noteCreatorPoll(peerIds, answered);

            let localCount = await getBlocksCount();
            if (!bestPeer || bestHeight <= localCount) {
                return;
            }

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
                    await mesh.processInboundPublish(envelope);
                }

                const newCount = await getBlocksCount();
                if (newCount <= localCount) {
                    logger.warn(`[HttpBlockTransport] Catch-up made no progress at height ${localCount + 1}, stopping round`);
                    break;
                }
                localCount = newCount;
            }

            logger.info(`[HttpBlockTransport] Catch-up sync round complete, local block count ${localCount}`);
        } catch (error) {
            logger.error(`[HttpBlockTransport] Catch-up sync failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.syncing = false;
        }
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
