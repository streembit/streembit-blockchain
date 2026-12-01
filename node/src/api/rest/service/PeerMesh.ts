import { URL } from 'node:url';

import type { Block, BlockIndex, PeerInfo, StateDiff } from 'streembit-bc-types';
import { NSkey } from 'streembit-bc-types';

import { logger } from '../../../common/util/logger';
import { getCurrentNodeIdentity } from '../../../common/services/registry';
import { encodeDeterministicJSON, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { createSignedRequestHeaders, verifySignedResponse } from '../auth/peer-auth';
import { computeBlockHash } from '../../../core/block/Block';
import { get, getBlock, getBlockIndex, getBlockIndexByCount, getBlocksCount, getTipHash } from '../../../storage';
import { applyInboundBlock } from '../../../consensus/engine/engine-service';
import type { BlockBatchEntry, InboundBlockEnvelope } from '../../../consensus/engine/Engine';
import { blockBatchKey } from '../../../consensus/engine/StateBuilder';
import { ClusterMachines } from '../../../common/services/config';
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

interface PeerState {
    baseUrl: string;
    publicKey: string;
    roles: string[];
    // The node id the peer signs its replies under: its own, or this node's for a machine of this node's cluster
    signerId: string;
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

class PeerMesh {
    private peers = new Map<string, PeerState>();

    private initializedIdentity = false;

    private applyChain: Promise<unknown> = Promise.resolve();

    private gapHandler: (() => void) | null = null;

    private rejectHandler: ((peerId: string, height: number, reason: string, code: string | undefined) => void) | null = null;

    /**
     * Populate the peer table from configuration.
     * Must be called once during bootstrap, before the external server starts.
     * The current node is excluded so a producer never publishes to itself.
     */
    public initPeers(peers: PeerInfo[], selfNodeId: string): void {
        for (const state of this.peers.values()) {
            state.queue.kill();
        }
        this.peers.clear();
        for (const peer of peers) {
            if (peer.nodeId === selfNodeId) {
                continue;
            }
            if (!peer.baseUrl) {
                logger.warn('[PeerMesh] Skipping peer without baseUrl', { nodeId: peer.nodeId });
                continue;
            }
            const state: PeerState = {
                baseUrl: peer.baseUrl,
                publicKey: peer.publicKey,
                roles: peer.roles ?? [],
                signerId: peer.nodeId,
                queue: fastq.promise((entry: SendEntry) => this.sendQueued(peer.nodeId, state, entry), 1),
                counts: { skipped: 0, failed: 0, rejected: 0 },
                down: null
            };
            this.peers.set(peer.nodeId, state);
        }

        // The other machines of the Accountable Node's cluster: they run this node's identity, so each is in the
        // table under its URL with the role cluster, and signs its replies under this node's own id
        const selfKey = peers.find(peer => peer.nodeId === selfNodeId)?.publicKey ?? '';
        for (const machine of ClusterMachines()) {
            const state: PeerState = {
                baseUrl: machine.url,
                publicKey: selfKey,
                roles: [CLUSTER_ROLE],
                signerId: selfNodeId,
                queue: fastq.promise((entry: SendEntry) => this.sendQueued(machine.url, state, entry), 1),
                counts: { skipped: 0, failed: 0, rejected: 0 },
                down: null
            };
            this.peers.set(machine.url, state);
        }
        logger.info(`[PeerMesh] Peer table initialized with ${this.peers.size} peer(s): ${Array.from(this.peers.keys()).join(', ')}`);
    }

    /**
     * Register a callback invoked when an inbound block reveals a local gap.
     * The transport layer uses this to trigger an immediate catch-up sync.
     */
    public setGapHandler(handler: () => void): void {
        this.gapHandler = handler;
    }

    /**
     * Register a callback invoked when a peer rejects a block this node published (a nak), with the nak's
     * error code when the peer sent one. The creator's validator service takes a peer whose chain the block
     * did not apply on out of set selection until it is back on this chain.
     */
    public setRejectHandler(handler: (peerId: string, height: number, reason: string, code: string | undefined) => void): void {
        this.rejectHandler = handler;
    }

    /**
     * Run fn after every block application queued before it and before any queued after it. Inbound blocks
     * are applied through this chain, and a validator checks a set through it, so a set check and a block
     * application never run at the same time on one node: the tip cannot move under a pass.
     */
    public exclusive<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.applyChain.then(fn);
        this.applyChain = run.then(() => undefined, () => undefined);
        return run;
    }

    /**
     * Queue a block for every registered peer and return at once. The envelope is encoded and signed once and the
     * same bytes go into each peer's send queue; a peer with only the mirror role gets the envelope with the block's
     * state diff. Each queue sends one block at a time in height order, so a slow or dead peer delays only itself.
     * A peer whose queue holds SEND_QUEUE_MAX blocks does not get this one and recovers it by catch-up sync.
     */
    public async broadcastBlock(block: Block, blockCount: number): Promise<void> {
        await this.ensureIdentity();

        if (this.peers.size === 0) {
            return;
        }

        const blockHash = computeBlockHash(block);
        const parentHash = blockCount > 1
            ? await this.getParentHash(blockCount)
            : '';

        const envelope: BlockEnvelope = {
            cursor: await this.cursorOf(blockCount, blockHash),
            parentHash,
            block
        };

        const peers = Array.from(this.peers.entries());
        const mirrors = peers.filter(([, state]) => isMirrorOnly(state.roles));
        const machines = peers.filter(([, state]) => isClusterMachine(state.roles));
        const validators = peers.filter(([, state]) => !isMirrorOnly(state.roles) && !isClusterMachine(state.roles));

        // The standby machines of this Accountable Node get the envelope with the block's batch entry
        if (machines.length > 0) {
            const batch = await this.readBatchEntry(blockCount);
            const machineEntry = await this.signEntry(batch ? { ...envelope, batch } : envelope);
            for (const [peerId, state] of machines) {
                this.enqueue(peerId, state, machineEntry);
            }
        }

        if (validators.length > 0) {
            const entry = await this.signEntry(envelope);
            for (const [peerId, state] of validators) {
                this.enqueue(peerId, state, entry);
            }
        }

        if (mirrors.length > 0) {
            const stateDiff = await this.readStateDiff(blockCount);
            const mirrorEntry = await this.signEntry(stateDiff ? { ...envelope, stateDiff } : envelope);
            for (const [peerId, state] of mirrors) {
                this.enqueue(peerId, state, mirrorEntry);
            }
        }
    }

    /**
     * Make sure a peer holds this node's tip before a set is sent to it. Nothing to do when the peer's last
     * acknowledged block is the tip, or when its queue has a block waiting or running (the tip is on its way).
     * Otherwise the tip block is signed and queued for that peer alone, through its ordinary send queue. A peer
     * that is current but has not acknowledged anything yet (fresh start, or after a reload rebuilt the peer
     * table) gets one redundant push, which it acknowledges as a duplicate.
     */
    public async pushTipIfBehind(peerId: string): Promise<void> {
        await this.ensureIdentity();
        const state = this.peers.get(peerId);
        if (!state) {
            throw new AppError(ErrorCode.ERR_PEER_UNKNOWN, 'Peer not registered', { peerId });
        }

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
            block
        };
        logger.debug(`[PeerMesh] Pushing tip ${blockCount} to peer ${peerId} before a set`);
        this.enqueue(peerId, state, await this.signEntry(envelope));
    }

    /** Per-peer send queue state, for the status route and tests */
    public peerSendStats(): PeerSendStats[] {
        return Array.from(this.peers.entries()).map(([peerId, state]) => ({
            peerId,
            waiting: state.queue.length(),
            running: state.queue.running(),
            down: state.down !== null,
            skipped: state.counts.skipped,
            failed: state.counts.failed,
            rejected: state.counts.rejected,
            lastAck: state.lastAck
        }));
    }

    /** Resolves once every peer's send queue is empty. For shutdown and tests. */
    public async sendQueuesDrained(): Promise<void> {
        await Promise.all(Array.from(this.peers.values()).map(state => state.queue.drained()));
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

    /** The per-peer queue worker: sends one queued block and never rejects */
    private async sendQueued(peerId: string, state: PeerState, entry: SendEntry): Promise<void> {
        try {
            let headers = entry.headers;
            if (Date.now() - entry.signedAt > RESIGN_AFTER_MS) {
                logger.debug(`[PeerMesh] Signing block ${entry.cursor.height} again for peer ${peerId} after waiting in its queue`);
                headers = await createSignedRequestHeaders('POST', PUBLISH_PATH, entry.canonicalBody);
            }
            const result = await this.sendPublish(peerId, state, entry.cursor, entry.canonicalBody, headers);
            if (result.status === 'ack') {
                this.delivered(peerId, state, result.cursor);
                return;
            }
            this.notDelivered(peerId, state, 'rejected', `block ${entry.cursor.height} rejected: ${result.reason}`);
            // The reject handler is the validator service's; a machine of this node's cluster is not a validator
            if (this.rejectHandler && !isClusterMachine(state.roles)) {
                this.rejectHandler(peerId, entry.cursor.height, result.reason ?? 'unknown', result.code);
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
        const raw = await get(blockBatchKey(blockCount));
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

    private async sendPublish(peerId: string, state: PeerState, cursor: BlockCursor, canonicalBody: string, headers: Record<string, string>): Promise<{ status: 'ack' | 'nak'; cursor: BlockCursor; reason?: string; code?: string; }> {
        const path = PUBLISH_PATH;
        const url = new URL(path, `${state.baseUrl}/`).toString();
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

        await verifySignedResponse('POST', path, text, response.headers, state.signerId);

        let parsed: any;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            logger.error('[PeerMesh] Failed to parse peer response', { peerId, error: error instanceof Error ? error.message : String(error) });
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
     * Process a block pushed by a peer. Applications are serialized so that
     * concurrent pushes cannot interleave state mutations.
     */
    public processInboundPublish(envelope: InboundBlockEnvelope): Promise<BlockCursor> {
        return this.exclusive(() => this.applyInbound(envelope));
    }

    private async applyInbound(envelope: InboundBlockEnvelope): Promise<BlockCursor> {
        await this.ensureIdentity();

        if (!envelope?.cursor || !envelope.block) {
            throw new AppError(ErrorCode.ERR_INVALID_JSON, 'Missing block envelope payload');
        }

        const computedHash = computeBlockHash(envelope.block);
        if (computedHash !== envelope.cursor.hash) {
            throw new AppError(ErrorCode.ERR_INVALID_BLOCK, 'Block hash mismatch', {
                expected: envelope.cursor.hash,
                actual: computedHash
            });
        }

        const localCount = await getBlocksCount();
        const height = envelope.cursor.height;

        // Idempotent replay: the block is already applied at this height
        if (height <= localCount) {
            const existing = await getBlockIndexByCount(height);
            if (existing?.hash === envelope.cursor.hash) {
                logger.debug('[PeerMesh] Duplicate block push acknowledged', { height });
                return envelope.cursor;
            }
            throw new AppError(ErrorCode.ERR_INVALID_BLOCK, 'Conflicting block at existing height', {
                height,
                existingHash: existing?.hash ?? '',
                receivedHash: envelope.cursor.hash
            });
        }

        // Gap: this node is behind by more than one block, catch-up sync required
        if (height > localCount + 1) {
            logger.warn('[PeerMesh] Block height gap detected, catch-up sync required', { expectedHeight: localCount + 1, receivedHeight: height });
            if (this.gapHandler) {
                this.gapHandler();
            }
            throw new AppError(ErrorCode.ERR_SYNC_FAILED, 'Block height gap detected', {
                expectedHeight: localCount + 1,
                receivedHeight: height
            });
        }

        // The block's batch carries its published marker; the cursor's state hash is checked before it is written
        await applyInboundBlock(envelope);

        return envelope.cursor;
    }

    public async requestRange(peerId: string, request: BlockRangeRequest): Promise<BlockRangeResponse> {
        await this.ensureIdentity();
        const state = this.peers.get(peerId);
        if (!state) {
            throw new AppError(ErrorCode.ERR_PEER_UNKNOWN, 'Peer not registered', { peerId });
        }

        const path = '/p2p/blocks';
        const canonicalBody = encodeDeterministicJSON(request, { asString: true });
        const headers = await createSignedRequestHeaders('POST', path, canonicalBody);
        const url = new URL(path, `${state.baseUrl}/`).toString();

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
        await verifySignedResponse('POST', path, text, response.headers, state.signerId);

        const parsed = JSON.parse(text) as BlockRangeResponse;
        return parsed;
    }

    /**
     * Query a peer's chain tip. Used for catch-up sync and liveness probing.
     */
    public async requestLatest(peerId: string): Promise<LatestResponse> {
        await this.ensureIdentity();
        const state = this.peers.get(peerId);
        if (!state) {
            throw new AppError(ErrorCode.ERR_PEER_UNKNOWN, 'Peer not registered', { peerId });
        }

        const path = '/p2p/latest';
        const canonicalBody = encodeDeterministicJSON({}, { asString: true });
        const headers = await createSignedRequestHeaders('POST', path, canonicalBody);
        const url = new URL(path, `${state.baseUrl}/`).toString();

        const response = await fetch(url, {
            method: 'POST',
            headers,
            body: canonicalBody,
            signal: AbortSignal.timeout(LATEST_TIMEOUT_MS)
        });

        if (!response.ok) {
            throw new AppError(ErrorCode.ERR_SYNC_FAILED, 'Peer latest request failed', {
                peerId,
                status: response.status
            });
        }

        const text = await response.text();
        await verifySignedResponse('POST', path, text, response.headers, state.signerId);

        return JSON.parse(text) as LatestResponse;
    }

    public listPeers(): string[] {
        return Array.from(this.peers.keys());
    }

    /** Peer ids whose configured roles include the given role, for example 'creator'. */
    public listPeersByRole(role: string): string[] {
        return Array.from(this.peers.entries()).filter(([, peer]) => peer.roles.includes(role)).map(([id]) => id);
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
