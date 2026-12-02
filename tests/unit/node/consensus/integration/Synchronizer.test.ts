// tests/unit/node/consensus/integration/Synchronizer.test.ts
// Per-peer send queues: publishBlock returns as soon as the block is queued, the block is signed once and
// the same bytes reach every peer, each peer receives in height order, a stalled peer delays only its own queue, and
// above SEND_QUEUE_MAX waiting blocks a block is skipped for that peer alone and left to catch-up sync. A peer not
// taking blocks logs one line when it goes down, one summary per interval while down, and one line on recovery.
// A validator reports its Accountable Node unreachable once after three missed tip polls, and reachable again once.

import { describe, it, expect, beforeAll, afterAll, mock } from '../../../../helper';
import { setupTests, cleanupTestEnvironment, initTestConfig } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as Store from '../../../../../node/src/storage/index';
import { initRegistry } from '../../../../../node/src/common/services/registry';
import { initCluster, joinCluster } from '../../../../../node/src/common/services/cluster';
import { logger } from '../../../../../node/src/common/util/logger';
import { getPeerMesh } from '../../../../../node/src/api/rest/service/PeerMesh';
import * as Synchronizer from '../../../../../node/src/consensus/integration/Synchronizer';
import { initBlockTransport, startBlockConsumer, stopBlockConsumer, creatorContact } from '../../../../../node/src/net/http/HttpBlockTransport';
import { computeBlockHash } from '../../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { encodeDeterministicJSON, generateKeyPair, sign, sha256, utf8ToBytes, bytesToHex } from 'streembit-bc-sdk';
import { NSkey, GENESIS_PARENT_HASH } from 'streembit-bc-types';
import type { Block } from 'streembit-bc-types';

const TIMESTAMP = 1760700000000;
const SEND_QUEUE_MAX = 16;
const DOWN_REPORT_INTERVAL_MS = 60_000;
const PUBLISH_PATH = '/p2p/stream/publish';
const HEALTHY = 'validator0001';
const STALLED = 'validator0002';
const stalledKeys = generateKeyPair();

// Polls until the condition holds, at most timeoutMs; the suite runs files in parallel, so timings vary
async function waitFor(condition: () => boolean, timeoutMs: number = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) {
        await sleep(5);
    }
}

function blockOf(height: number): Block {
    return {
        header: { chainId: ChainId(), version: Version(), txRoot: 'ef'.repeat(32), timestamp: TIMESTAMP + height, creatorApproval: { creatorId: 'test-node', creatorPubKey: '', signature: '' } } as Block['header'],
        transactions: []
    };
}

interface StubPeer {
    server: Server;
    url: string;
    // Heights received, in arrival order
    received: number[];
    // The request signature header of each received block, by height
    signatures: Map<number, string>;
    // When set, the first request is held open until the test releases it
    held: ServerResponse | null;
    // When set, every request is answered with a signed ack instead of a refusal
    ack: boolean;
}

/** A signed ack the creator accepts, the way signResponsePayload builds it on a validator */
function signedAck(nodeId: string, privateKey: string, cursor: unknown): { body: string; headers: Record<string, string> } {
    const body = encodeDeterministicJSON({ status: 'ack', cursor }, { asString: true });
    const bodyHashHex = bytesToHex(sha256(utf8ToBytes(body)));
    const timestamp = Date.now().toString();
    const nonce = randomBytes(16).toString('base64');
    const signingHex = Buffer.from(`POST\n${PUBLISH_PATH}\n${bodyHashHex}\n${nodeId}\n${timestamp}\n${nonce}`, 'utf8').toString('hex');
    const signature = Buffer.from(sign(signingHex, privateKey), 'hex').toString('base64');
    return { body, headers: { 'content-type': 'application/json', 'X-SB-NodeId': nodeId, 'X-SB-Timestamp': timestamp, 'X-SB-Nonce': nonce, 'X-SB-Signature': signature } };
}

// A stub peer refusing every request with 500; with holdFirst the first request stays open until released
async function stubPeer(nodeId: string, privateKey: string, holdFirst: boolean): Promise<StubPeer> {
    const peer: StubPeer = { server: null as unknown as Server, url: '', received: [], signatures: new Map(), held: null, ack: false };
    peer.server = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            const cursor = JSON.parse(body).cursor;
            peer.received.push(cursor.height);
            peer.signatures.set(cursor.height, String(req.headers['x-sb-signature']));
            if (holdFirst && peer.received.length === 1) {
                peer.held = res;
                return;
            }
            if (peer.ack) {
                const ack = signedAck(nodeId, privateKey, cursor);
                res.writeHead(200, ack.headers);
                res.end(ack.body);
                return;
            }
            res.statusCode = 500;
            res.end(JSON.stringify({ reason: 'test peer refuses' }));
        });
    });
    await new Promise<void>((resolve) => peer.server.listen(0, '127.0.0.1', resolve));
    const address = peer.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    peer.url = `http://127.0.0.1:${port}`;
    return peer;
}

function statsOf(peerId: string) {
    return getPeerMesh().peerSendStats().find(s => s.peerId === peerId)!;
}

function queueOf(peerId: string) {
    const stats = statsOf(peerId);
    return { waiting: stats.waiting, running: stats.running, skipped: stats.skipped };
}

describe('Synchronizer - per-peer send queues', () => {
    let healthy: StubPeer;
    let stalled: StubPeer;
    const warn = mock.method(logger, 'warn');
    const info = mock.method(logger, 'info');

    // Log lines about the given peer at the given level
    function linesAbout(calls: { arguments: unknown[] }[], peerId: string): string[] {
        return calls.map(c => String(c.arguments[0])).filter(m => m.startsWith(`[PeerMesh] Peer ${peerId}`));
    }

    beforeAll(async () => {
        setupTests('synchronizer-send-queue');
        await initRegistry();
        // The stalled peer's key is registered so its signed ack verifies
        initTestConfig('synchronizer-send-queue', {
            peers: [{ nodeId: STALLED, name: 'stalled validator', roles: ['validator'], baseUrl: 'http://127.0.0.1:1', publicKey: stalledKeys.publicKey }]
        });
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));

        healthy = await stubPeer(HEALTHY, '', false);
        stalled = await stubPeer(STALLED, stalledKeys.privateKey, true);

        getPeerMesh().initPeers([
            { nodeId: HEALTHY, publicKey: '', baseUrl: healthy.url, roles: ['validator'] },
            { nodeId: STALLED, publicKey: stalledKeys.publicKey, baseUrl: stalled.url, roles: ['validator'] }
        ], 'node001');
    });

    afterAll(async () => {
        mock.timers.reset();
        warn.mock.restore();
        info.mock.restore();
        for (const peer of [healthy, stalled]) {
            peer.server.closeAllConnections();
            await new Promise<void>((resolve) => peer.server.close(() => resolve()));
        }
        cleanupTestEnvironment('synchronizer-send-queue');
    });

    it('returns while one peer holds the send, and signs the block once', async () => {
        const block = blockOf(1);

        await Synchronizer.publishBlock(block, 1);

        // The published marker is written in the block's own batch by the engine, not here
        expect(await Store.has(NSkey.publishedMarker(computeBlockHash(block)))).toBe(false);
        await waitFor(() => healthy.received.length === 1 && stalled.received.length === 1);
        expect(healthy.received).toEqual([1]);
        expect(stalled.received).toEqual([1]);
        expect(stalled.held).not.toBeNull();
        expect(healthy.signatures.get(1)).toBe(stalled.signatures.get(1));

        await waitFor(() => queueOf(HEALTHY).running === 0);
        expect(queueOf(HEALTHY)).toEqual({ waiting: 0, running: 0, skipped: 0 });
        expect(queueOf(STALLED)).toEqual({ waiting: 0, running: 1, skipped: 0 });
    });

    it('the healthy peer keeps receiving every block while the stalled peer queues up to SEND_QUEUE_MAX and skips the rest', async () => {
        const last = 1 + SEND_QUEUE_MAX + 2;
        for (let height = 2; height <= last; height++) {
            await Synchronizer.publishBlock(blockOf(height), height);
            // A creator is slower than a local round trip: let the healthy peer's send finish before the next block
            await waitFor(() => healthy.received.length === height);
        }

        expect(healthy.received).toEqual(Array.from({ length: last }, (_, i) => i + 1));
        expect(queueOf(HEALTHY)).toEqual({ waiting: 0, running: 0, skipped: 0 });

        expect(stalled.received).toEqual([1]);
        expect(queueOf(STALLED)).toEqual({ waiting: SEND_QUEUE_MAX, running: 1, skipped: 2 });
    });

    it('a peer not taking blocks logs once when it goes down, whatever the number of refusals and skips', () => {
        // The healthy stub refuses every block with 500: one line for the first nak, nothing for the next 18
        expect(statsOf(HEALTHY).rejected).toBe(19);
        expect(statsOf(HEALTHY).down).toBe(true);
        expect(linesAbout(warn.mock.calls, HEALTHY)).toEqual([`[PeerMesh] Peer ${HEALTHY} is not taking blocks: block 1 rejected: test peer refuses`]);

        // The stalled peer went down on its first skip; the second skip only counted
        expect(linesAbout(warn.mock.calls, STALLED)).toEqual([`[PeerMesh] Peer ${STALLED} is not taking blocks: send queue full (${SEND_QUEUE_MAX} waiting), block 18 not queued; the peer catches up by sync`]);
    });

    it('the stalled peer gets its queued blocks one at a time in height order once it answers, and logs nothing more', async () => {
        stalled.held!.statusCode = 500;
        stalled.held!.end(JSON.stringify({ reason: 'test peer refuses' }));

        await getPeerMesh().sendQueuesDrained();

        expect(stalled.received).toEqual(Array.from({ length: 1 + SEND_QUEUE_MAX }, (_, i) => i + 1));
        expect(queueOf(STALLED)).toEqual({ waiting: 0, running: 0, skipped: 2 });
        expect(statsOf(STALLED).rejected).toBe(1 + SEND_QUEUE_MAX);
        expect(linesAbout(warn.mock.calls, STALLED).length).toBe(1);
    });

    it('logs one summary per interval while the peer stays down and one line when it takes a block again', async () => {
        // Move the clock past the report interval; the next refusal produces the summary
        mock.timers.enable({ apis: ['Date'], now: Date.now() });
        mock.timers.tick(DOWN_REPORT_INTERVAL_MS + 1000);

        await Synchronizer.publishBlock(blockOf(20), 20);
        await waitFor(() => stalled.received.length === 2 + SEND_QUEUE_MAX && queueOf(STALLED).running === 0);
        expect(linesAbout(warn.mock.calls, STALLED)).toEqual([
            `[PeerMesh] Peer ${STALLED} is not taking blocks: send queue full (${SEND_QUEUE_MAX} waiting), block 18 not queued; the peer catches up by sync`,
            `[PeerMesh] Peer ${STALLED} still not taking blocks: 2 skipped, 0 failed, 18 rejected in the last 61 s`
        ]);

        // The peer answers with a signed ack: one info line with the totals of the outage, and it is up again
        stalled.ack = true;
        await Synchronizer.publishBlock(blockOf(21), 21);
        await waitFor(() => statsOf(STALLED).down === false);
        expect(statsOf(STALLED).lastAck).toEqual({ height: 21, hash: computeBlockHash(blockOf(21)) });
        expect(linesAbout(info.mock.calls, STALLED)).toEqual([`[PeerMesh] Peer ${STALLED} is taking blocks again after 61 s: 2 skipped, 0 failed, 18 rejected`]);
        expect(linesAbout(warn.mock.calls, STALLED).length).toBe(2);

        // Refusing again takes it down again with one line
        stalled.ack = false;
        await Synchronizer.publishBlock(blockOf(22), 22);
        await waitFor(() => statsOf(STALLED).down === true);
        expect(linesAbout(warn.mock.calls, STALLED).length).toBe(3);
        expect(linesAbout(info.mock.calls, STALLED).length).toBe(1);
    });
});

describe('HttpBlockTransport - a validator reports its Accountable Node unreachable', () => {
    const SUITE = 'transport-creator-contact';
    const CREATOR = 'creator0001';
    const LATEST_PATH = '/p2p/latest';
    const SYNC_POLL_INTERVAL_MS = 5_000;
    const creatorKeys = generateKeyPair();
    let server: Server;
    let url = '';
    // When false the stub refuses the tip query with 500; when true it answers a signed tip at height 0 (nothing to catch up)
    let up = false;
    let errorMock: ReturnType<typeof mock.method>;
    let infoMock: ReturnType<typeof mock.method>;

    function transportLines(m: { mock: { calls: { arguments: unknown[] }[] } }): string[] {
        return m.mock.calls.map(c => String(c.arguments[0])).filter(l => l.startsWith('[HttpBlockTransport] Accountable Node'));
    }

    /** A signed tip reply the validator accepts, the way signResponsePayload builds it on the creator */
    function signedLatest(): { body: string; headers: Record<string, string> } {
        const body = encodeDeterministicJSON({ height: 0, hash: GENESIS_PARENT_HASH }, { asString: true });
        const bodyHashHex = bytesToHex(sha256(utf8ToBytes(body)));
        const timestamp = Date.now().toString();
        const nonce = randomBytes(16).toString('base64');
        const signingHex = Buffer.from(`POST\n${LATEST_PATH}\n${bodyHashHex}\n${CREATOR}\n${timestamp}\n${nonce}`, 'utf8').toString('hex');
        const signature = Buffer.from(sign(signingHex, creatorKeys.privateKey), 'hex').toString('base64');
        return { body, headers: { 'content-type': 'application/json', 'X-SB-NodeId': CREATOR, 'X-SB-Timestamp': timestamp, 'X-SB-Nonce': nonce, 'X-SB-Signature': signature } };
    }

    beforeAll(async () => {
        setupTests(SUITE);
        initTestConfig(SUITE, { peers: [{ nodeId: CREATOR, name: 'creator', roles: ['creator'], baseUrl: 'http://127.0.0.1:1', publicKey: creatorKeys.publicKey }] });
        await initCluster();
        await joinCluster();
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));

        server = createServer((req, res) => {
            req.on('data', () => undefined);
            req.on('end', () => {
                if (up) {
                    const reply = signedLatest();
                    res.writeHead(200, reply.headers);
                    res.end(reply.body);
                    return;
                }
                res.statusCode = 500;
                res.end(JSON.stringify({ reason: 'creator stub down' }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
        getPeerMesh().initPeers([{ nodeId: CREATOR, publicKey: creatorKeys.publicKey, baseUrl: url, roles: ['creator'] }], 'node001');

        errorMock = mock.method(logger, 'error');
        infoMock = mock.method(logger, 'info');
        // The poll interval is a mocked timer: each tick is one poll
        mock.timers.enable({ apis: ['setInterval'] });
        await initBlockTransport();
    });

    afterAll(async () => {
        await stopBlockConsumer();
        mock.timers.reset();
        errorMock.mock.restore();
        infoMock.mock.restore();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        cleanupTestEnvironment(SUITE);
    });

    it('reports the Accountable Node unreachable once after three missed polls, with the status carrying since when', async () => {
        // The first poll runs at start: miss 1; nothing is logged above debug for one or two misses
        await startBlockConsumer(0);
        mock.timers.tick(SYNC_POLL_INTERVAL_MS);
        await sleep(50);
        expect(transportLines(errorMock)).toEqual([]);
        expect(creatorContact()).toEqual({ lastContact: null, unreachableSince: null });

        mock.timers.tick(SYNC_POLL_INTERVAL_MS);
        await waitFor(() => creatorContact()?.unreachableSince !== null);
        const lines = transportLines(errorMock);
        expect(lines.length).toBe(1);
        expect(lines[0].startsWith(`[HttpBlockTransport] Accountable Node unreachable: ${CREATOR} failed 3 consecutive tip queries over `)).toBe(true);
        expect(lines[0].endsWith('s; this node receives no set and closes no gap until it answers')).toBe(true);

        // More misses log nothing more
        mock.timers.tick(SYNC_POLL_INTERVAL_MS);
        await sleep(50);
        expect(transportLines(errorMock).length).toBe(1);
    });

    it('reports it reachable again once, with the outage length, and the status carries the last contact', async () => {
        up = true;
        mock.timers.tick(SYNC_POLL_INTERVAL_MS);
        await waitFor(() => creatorContact()?.lastContact !== null);
        const contact = creatorContact()!;
        expect(contact.unreachableSince).toBeNull();
        const lines = transportLines(infoMock);
        expect(lines.length).toBe(1);
        expect(lines[0].startsWith('[HttpBlockTransport] Accountable Node reachable again after ')).toBe(true);

        // Answering again logs nothing more
        mock.timers.tick(SYNC_POLL_INTERVAL_MS);
        await sleep(50);
        expect(transportLines(infoMock).length).toBe(1);
        expect(transportLines(errorMock).length).toBe(1);
    });
});
