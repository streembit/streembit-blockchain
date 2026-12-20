import { URL } from 'node:url';

import type { Block, BlockIndex, StateDiff } from 'streembit-bc-types';
import { NSkey } from 'streembit-bc-types';

import { logger } from '../../../common/util/logger';
import { getCurrentNodeIdentity } from '../../../common/services/registry';
import { encodeDeterministicJSON, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { createSignedRequestHeaders, verifySignedResponse } from '../auth/peer-auth';
import { computeBlockHash } from '../../../core/block/Block';
import { get, getBlock, getBlockDetached, getBlockIndex, getBlockIndexByCount, getBlocksCount, getTipHash } from '../../../storage';
import type { BlockBatchEntry, InboundBlockEnvelope } from '../../../consensus/engine/Engine';
import { ClusterMachines, GetPeers, GetNodeIdentity } from '../../../common/services/config';
import nodeEvents, { NODE_EVENTS } from '../../../common/services/nodeevents';
import { AppError, ErrorCode } from '../../../common/errors';
import fastq from 'fastq';
import type { queueAsPromised } from 'fastq';

import type {
    BlockEnvelope,
    BlockCursor,
    BlockRangeRequest,
    BlockRangeResponse,
    LatestResponse
} from '../messages/p2p';

function isMirrorOnly(roles: string[]): boolean {
    return roles.includes('mirror') && !roles.includes('creator') && !roles.includes('validator');
}

/** The role, in this table only, of another machine of this Accountable Node's cluster */
export const CLUSTER_ROLE = 'cluster';

function isClusterMachine(roles: string[]): boolean {
    return roles.includes(CLUSTER_ROLE);
}

function countsSince(now: DeliveryCounts, then: DeliveryCounts): DeliveryCounts {
    return { skipped: now.skipped - then.skipped, failed: now.failed - then.failed, rejected: now.rejected - then.rejected };
}

/** A block signed once for the publish route, waiting in a peer's send queue */
interface SendEntry {
    cursor: BlockCursor;
    canonicalBody: string;
    headers: Record<string, string>;
    signedAt: number;
}

/** Blocks a peer did not take: skipped with a full queue, failed to send, or rejected with a nak */
interface DeliveryCounts {
    skipped: number;
    failed: number;
    rejected: number;
}

/** Set while a peer is not taking blocks: when it went down and the counts at that time and at the last report */
interface PeerDown {
    since: number;
    atDown: DeliveryCounts;
    atReport: DeliveryCounts;
    reportedAt: number;
}

/** A peer as the config service describes it at this moment; the mesh keeps no copy of these values */
interface MeshPeer {
    peerId: string;
    baseUrl: string;
    roles: string[];
    // The node id the peer signs its replies under: its own, or this node's for a machine of this node's cluster
    signerId: string;
}

/** What the mesh itself keeps per peer: its send queue and what it observed of the deliveries */
interface PeerState {
    // One send at a time per peer, in height order; a slow or dead peer delays only its own queue
    queue: queueAsPromised<SendEntry, void>;
    // Totals since the peer table was built
    counts: DeliveryCounts;
    down: PeerDown | null;
    lastAck?: BlockCursor;
}

export interface PeerSendStats {
    peerId: string;
    waiting: number;
    running: number;
    down: boolean;
    skipped: number;
    failed: number;
    rejected: number;
    lastAck?: BlockCursor;
}

// Blocks waiting in one peer's send queue; above this the block is skipped for that peer
const SEND_QUEUE_MAX = 16;
// A peer not taking blocks logs one line when it goes down, one summary per this interval while it stays down, and
// one line when it takes a block again; every other skip, failure or nak only counts
const DOWN_REPORT_INTERVAL_MS = 60_000;
// A queued entry older than this is signed again before the send, so it stays inside the receiver's skew window
const RESIGN_AFTER_MS = 30_000;
const PUBLISH_PATH = '/p2p/stream/publish';
const PUBLISH_TIMEOUT_MS = 5_000;
const RANGE_TIMEOUT_MS = 10_000;
const LATEST_TIMEOUT_MS = 3_000;
// The tip question to another machine of this node's cluster: the machines share a private network, and a machine
// that is off or cut from it does not refuse the connection, so this is what such a machine adds to a takeover
const CLUSTER_LATEST_TIMEOUT_MS = 1_000;

class PeerMesh {
    // The mesh's own state per peer id; the peers themselves are the config service's
    private states = new Map<string, PeerState>();

    private initializedIdentity = false;

    /**
     * The peers of this node, asked of the config service at every use: the peers list without this node (a
     * producer never publishes to itself) and without entries that have no baseUrl, and the other machines of the
     * Accountable Node's cluster. Those run this node's identity, so each is a peer under its URL with the role
     * cluster and signs its replies under this node's own id. The state of a peer that is no longer a peer is
     * dropped here.
     */
    private currentPeers(): MeshPeer[] {
        const selfNodeId = GetNodeIdentity().nodeId;
        const peers: MeshPeer[] = [];
        for (const peer of GetPeers()) {
            if (peer.nodeId === selfNodeId || !peer.baseUrl) {
                continue;
            }
            peers.push({ peerId: peer.nodeId, baseUrl: peer.baseUrl, roles: peer.roles ?? [], signerId: peer.nodeId });
        }
        for (const machine of ClusterMachines()) {
            peers.push({ peerId: machine.url, baseUrl: machine.url, roles: [CLUSTER_ROLE], signerId: selfNodeId });
        }

        for (const [peerId, state] of this.states) {
            if (!peers.some(peer => peer.peerId === peerId)) {
                state.queue.kill();
                this.states.delete(peerId);
                logger.info(`[PeerMesh] Peer ${peerId} is no longer a peer of this node: its send queue is dropped`);
            }
        }
        return peers;
    }

    /** The peer of that id as the config service describes it now; throws when it is not a peer */
    private peerOf(peerId: string): MeshPeer {
        const peer = this.currentPeers().find(candidate => candidate.peerId === peerId);
        if (!peer) {
            throw new AppError(ErrorCode.ERR_PEER_UNKNOWN, 'Peer not registered', { peerId });
        }
        return peer;
    }

    /** The mesh's state of a peer, created the first time the peer is used */
    private stateOf(peerId: string): PeerState {
        let state = this.states.get(peerId);
        if (!state) {
            const created: PeerState = {
                queue: fastq.promise((entry: SendEntry) => this.sendQueued(peerId, created, entry), 1),
                counts: { skipped: 0, failed: 0, rejected: 0 },
                down: null
            };
            this.states.set(peerId, created);
            state = created;
        }
        return state;
    }

    /**
     * Queue a block for every registered peer and return at once. The envelope carries the block and, beside it,
     * the public keys and signatures its envelopes name, read from the store. The envelope is encoded and signed once and the
     * same bytes go into each peer's send queue; a peer with only the mirror role gets the envelope with the block's
     * state diff. Each queue sends one block at a time in height order, so a slow or dead peer delays only itself.
     * A peer whose queue holds SEND_QUEUE_MAX blocks does not get this one and recovers it by catch-up sync.
     */
    public async broadcastBlock(block: Block, blockCount: number): Promise<void> {
        await this.ensureIdentity();

        const peers = this.currentPeers();
        if (peers.length === 0) {
            return;
        }

        const blockHash = computeBlockHash(block);
        const parentHash = blockCount > 1
            ? await this.getParentHash(blockCount)
            : '';

        const envelope: BlockEnvelope = {
            cursor: await this.cursorOf(blockCount, blockHash),
            parentHash,
            block,
            detached: await getBlockDetached(block)
        };

        const mirrors = peers.filter(peer => isMirrorOnly(peer.roles));
        const machines = peers.filter(peer => isClusterMachine(peer.roles));
        const validators = peers.filter(peer => !isMirrorOnly(peer.roles) && !isClusterMachine(peer.roles));

        // The standby machines of this Accountable Node get the envelope with the block's batch entry
        if (machines.length > 0) {
            const batch = await this.readBatchEntry(blockCount);
            const machineEntry = await this.signEntry(batch ? { ...envelope, batch } : envelope);
            for (const peer of machines) {
                this.enqueue(peer.peerId, this.stateOf(peer.peerId), machineEntry);
            }
        }

        if (validators.length > 0) {
            const entry = await this.signEntry(envelope);
            for (const peer of validators) {
                this.enqueue(peer.peerId, this.stateOf(peer.peerId), entry);
            }
        }

        if (mirrors.length > 0) {
            const stateDiff = await this.readStateDiff(blockCount);
            const mirrorEntry = await this.signEntry(stateDiff ? { ...envelope, stateDiff } : envelope);
            for (const peer of mirrors) {
                this.enqueue(peer.peerId, this.stateOf(peer.peerId), mirrorEntry);
            }
        }
    }

    /**
     * Make sure a peer holds this node's tip before a set is sent to it. Nothing to do when the peer's last
     * acknowledged block is the tip, or when its queue has a block waiting or running (the tip is on its way).
     * Otherwise the tip block is signed and queued for that peer alone, through its ordinary send queue. A peer
     * that is current but has not acknowledged anything yet (a fresh start) gets one redundant push, which it
     * acknowledges as a duplicate.
     */
    public async pushTipIfBehind(peerId: string): Promise<void> {
        await this.ensureIdentity();
        this.peerOf(peerId);
        const state = this.stateOf(peerId);

        // An empty chain has no block to push
        const tipHash = await getTipHash();
        if ((await getBlocksCount()) === 0 || state.lastAck?.hash === tipHash) {
            return;
        }
        if (state.queue.length() > 0 || state.queue.running() > 0) {
            return;
        }

        const blockCount = await getBlocksCount();
        const block = await getBlock(tipHash);
        if (!block) {
            logger.warn(`[PeerMesh] Tip block ${tipHash} not found in the store, no push to peer ${peerId}`);
            return;
        }

        const envelope: BlockEnvelope = {
            cursor: await this.cursorOf(blockCount, tipHash),
            parentHash: blockCount > 1 ? await this.getParentHash(blockCount) : '',
            block,
            detached: await getBlockDetached(block)
        };
        logger.debug(`[PeerMesh] Pushing tip ${blockCount} to peer ${peerId} before a set`);
        this.enqueue(peerId, state, await this.signEntry(envelope));
    }

    /** Per-peer send queue state, for the status route and tests */
    public peerSendStats(): PeerSendStats[] {
        return this.currentPeers().map(({ peerId }) => {
            const state = this.stateOf(peerId);
            return {
                peerId,
                waiting: state.queue.length(),
                running: state.queue.running(),
                down: state.down !== null,
                skipped: state.counts.skipped,
                failed: state.counts.failed,
                rejected: state.counts.rejected,
                lastAck: state.lastAck
            };
        });
    }

    /** Resolves once every peer's send queue is empty. For shutdown and tests. */
    public async sendQueuesDrained(): Promise<void> {
        await Promise.all(Array.from(this.states.values()).map(state => state.queue.drained()));
    }

    private async signEntry(envelope: InboundBlockEnvelope): Promise<SendEntry> {
        const canonicalBody = encodeDeterministicJSON(envelope, { asString: true });
        const headers = await createSignedRequestHeaders('POST', PUBLISH_PATH, canonicalBody);
        return { cursor: envelope.cursor, canonicalBody, headers, signedAt: Date.now() };
    }

    private enqueue(peerId: string, state: PeerState, entry: SendEntry): void {
        if (state.queue.length() >= SEND_QUEUE_MAX) {
            this.notDelivered(peerId, state, 'skipped', `send queue full (${SEND_QUEUE_MAX} waiting), block ${entry.cursor.height} not queued; the peer catches up by sync`);
            return;
        }
        // sendQueued never rejects, so nothing is left unhandled here
        void state.queue.push(entry).catch(() => undefined);
    }

    /** The per-peer queue worker: sends one queued block to the peer's address of that moment and never rejects */
    private async sendQueued(peerId: string, state: PeerState, entry: SendEntry): Promise<void> {
        try {
            let headers = entry.headers;
            if (Date.now() - entry.signedAt > RESIGN_AFTER_MS) {
                logger.debug(`[PeerMesh] Signing block ${entry.cursor.height} again for peer ${peerId} after waiting in its queue`);
                headers = await createSignedRequestHeaders('POST', PUBLISH_PATH, entry.canonicalBody);
            }
            const peer = this.peerOf(peerId);
            const result = await this.sendPublish(peer, entry.cursor, entry.canonicalBody, headers);
            if (result.status === 'ack') {
                this.delivered(peerId, state, result.cursor);
                return;
            }
            this.notDelivered(peerId, state, 'rejected', `block ${entry.cursor.height} rejected: ${result.reason}`);
            // Announced for the validator service; a machine of this node's cluster is not a validator
            if (!isClusterMachine(peer.roles)) {
                nodeEvents.emit(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, peerId, entry.cursor.height, result.reason ?? 'unknown', result.code);
            }
        } catch (error) {
            this.notDelivered(peerId, state, 'failed', `block ${entry.cursor.height} not sent: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** The peer did not take a block: the first one takes the peer down with one line, then one summary per interval */
    private notDelivered(peerId: string, state: PeerState, kind: keyof DeliveryCounts, detail: string): void {
        const now = Date.now();
        const before = { ...state.counts };
        state.counts[kind] += 1;

        if (!state.down) {
            state.down = { since: now, atDown: before, atReport: before, reportedAt: now };
            logger.warn(`[PeerMesh] Peer ${peerId} is not taking blocks: ${detail}`);
            return;
        }

        if (now - state.down.reportedAt >= DOWN_REPORT_INTERVAL_MS) {
            const c = countsSince(state.counts, state.down.atReport);
            logger.warn(`[PeerMesh] Peer ${peerId} still not taking blocks: ${c.skipped} skipped, ${c.failed} failed, ${c.rejected} rejected in the last ${Math.round((now - state.down.reportedAt) / 1000)} s`);
            state.down.atReport = { ...state.counts };
            state.down.reportedAt = now;
        }
    }

    /** The peer acknowledged a block; a peer that was down logs one line with the totals of the outage */
    private delivered(peerId: string, state: PeerState, cursor: BlockCursor): void {
        state.lastAck = cursor;
        if (!state.down) {
            return;
        }
        const c = countsSince(state.counts, state.down.atDown);
        logger.info(`[PeerMesh] Peer ${peerId} is taking blocks again after ${Math.round((Date.now() - state.down.since) / 1000)} s: ${c.skipped} skipped, ${c.failed} failed, ${c.rejected} rejected`);
        state.down = null;
    }

    /** The block's state diff as committed in its batch; null, with a warning, when the store has none. */
    private async readStateDiff(blockCount: number): Promise<StateDiff | null> {
        const raw = await get(NSkey.stateDiff(blockCount));
        if (!raw) {
            logger.warn(`[PeerMesh] No state diff for block ${blockCount}; the mirrors receive the block alone`);
            return null;
        }
        return decodeDeterministicJSON<StateDiff>(raw);
    }

    /** The block's batch entry as committed with it; null, with a warning, when the store has none. */
    private async readBatchEntry(blockCount: number): Promise<BlockBatchEntry | null> {
        const raw = await get(NSkey.blockBatch(blockCount));
        if (!raw) {
            logger.warn(`[PeerMesh] No batch entry for block ${blockCount}; the standby machines receive the block alone and cannot apply it`);
            return null;
        }
        return decodeDeterministicJSON<BlockBatchEntry>(raw);
    }

    private async getParentHash(blockCount: number): Promise<string> {
        const previousIndex = await getBlockIndexByCount(blockCount - 1);
        return previousIndex?.hash ?? '';
    }

    /** The cursor of a block this node holds: height, hash and the state hash its index records */
    private async cursorOf(height: number, hash: string): Promise<BlockCursor> {
        const index = await getBlockIndex(hash) as BlockIndex | null;
        return index?.stateHash ? { height, hash, stateHash: index.stateHash } : { height, hash };
    }

    private async sendPublish(peer: MeshPeer, cursor: BlockCursor, canonicalBody: string, headers: Record<string, string>): Promise<{ status: 'ack' | 'nak'; cursor: BlockCursor; reason?: string; code?: string; }> {
        const path = PUBLISH_PATH;
        const url = new URL(path, `${peer.baseUrl}/`).toString();
        const response = await fetch(url, {
            method: 'POST',
            headers,
            body: canonicalBody,
            signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS)
        });

        const text = await response.text();

        if (!response.ok) {
            let reason = `HTTP ${response.status}`;
            let code: string | undefined;
            try {
                const parsedError = JSON.parse(text);
                reason = parsedError?.reason ?? parsedError?.error ?? reason;
                // The nak of the publish route carries the code; an HTTP error from elsewhere (auth, body limit) has none
                code = parsedError?.status === 'nak' && typeof parsedError?.code === 'string' ? parsedError.code : undefined;
            } catch {
                // keep HTTP status as the reason
            }
            return { status: 'nak', cursor, reason, code };
        }

        await verifySignedResponse('POST', path, text, response.headers, peer.signerId);

        let parsed: any;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            logger.error('[PeerMesh] Failed to parse peer response', { peerId: peer.peerId, error: error instanceof Error ? error.message : String(error) });
            return { status: 'nak', cursor, reason: 'ERR_INVALID_RESPONSE' };
        }

        if (parsed?.status === 'ack' && parsed.cursor) {
            return { status: 'ack', cursor: parsed.cursor as BlockCursor };
        }

        return {
            status: 'nak',
            cursor,
            reason: parsed?.reason ?? 'ERR_UNKNOWN'
        };
    }

    /**
     * Hand a block that arrived from a peer, pushed or pulled, to the module that takes blocks, and wait for its
     * answer. The peer mesh does nothing with the block: it emits the node event BLOCK_RECEIVED and resolves with
     * the envelope's cursor when the block is written, or rejects with the reason it was not.
     */
    public deliverInboundBlock(envelope: InboundBlockEnvelope): Promise<BlockCursor> {
        return new Promise<BlockCursor>((resolve, reject) => {
            const taken = nodeEvents.emit(NODE_EVENTS.BLOCK_RECEIVED, envelope, (error) => {
                if (error) {
                    reject(error);
                } else {
                    resolve(envelope.cursor);
                }
            });
            if (!taken) {
                reject(new AppError(ErrorCode.ERR_NOT_INITIALIZED, 'No module takes incoming blocks: the engine service of this node is not initialised'));
            }
        });
    }

    public async requestRange(peerId: string, request: BlockRangeRequest): Promise<BlockRangeResponse> {
        await this.ensureIdentity();
        const peer = this.peerOf(peerId);

        const path = '/p2p/blocks';
        const canonicalBody = encodeDeterministicJSON(request, { asString: true });
        const headers = await createSignedRequestHeaders('POST', path, canonicalBody);
        const url = new URL(path, `${peer.baseUrl}/`).toString();

        const response = await fetch(url, {
            method: 'POST',
            headers,
            body: canonicalBody,
            signal: AbortSignal.timeout(RANGE_TIMEOUT_MS)
        });

        if (!response.ok) {
            throw new AppError(ErrorCode.ERR_SYNC_FAILED, 'Peer range request failed', {
                peerId,
                status: response.status
            });
        }

        const text = await response.text();
        await verifySignedResponse('POST', path, text, response.headers, peer.signerId);

        const parsed = JSON.parse(text) as BlockRangeResponse;
        return parsed;
    }

    /**
     * Query a peer's chain tip. Used for catch-up sync and liveness probing. A machine of this node's cluster
     * has CLUSTER_LATEST_TIMEOUT_MS to answer, any other peer LATEST_TIMEOUT_MS.
     */
    public async requestLatest(peerId: string): Promise<LatestResponse> {
        await this.ensureIdentity();
        const peer = this.peerOf(peerId);

        const path = '/p2p/latest';
        const canonicalBody = encodeDeterministicJSON({}, { asString: true });
        const headers = await createSignedRequestHeaders('POST', path, canonicalBody);
        const url = new URL(path, `${peer.baseUrl}/`).toString();

        const response = await fetch(url, {
            method: 'POST',
            headers,
            body: canonicalBody,
            signal: AbortSignal.timeout(isClusterMachine(peer.roles) ? CLUSTER_LATEST_TIMEOUT_MS : LATEST_TIMEOUT_MS)
        });

        if (!response.ok) {
            throw new AppError(ErrorCode.ERR_SYNC_FAILED, 'Peer latest request failed', {
                peerId,
                status: response.status
            });
        }

        const text = await response.text();
        await verifySignedResponse('POST', path, text, response.headers, peer.signerId);

        return JSON.parse(text) as LatestResponse;
    }

    public listPeers(): string[] {
        return this.currentPeers().map(peer => peer.peerId);
    }

    /** Peer ids whose configured roles include the given role, for example 'creator'. */
    public listPeersByRole(role: string): string[] {
        return this.currentPeers().filter(peer => peer.roles.includes(role)).map(peer => peer.peerId);
    }

    private async ensureIdentity(): Promise<void> {
        if (this.initializedIdentity) {
            return;
        }
        await getCurrentNodeIdentity();
        this.initializedIdentity = true;
    }
}

const mesh = new PeerMesh();

export function getPeerMesh(): PeerMesh {
    return mesh;
}
