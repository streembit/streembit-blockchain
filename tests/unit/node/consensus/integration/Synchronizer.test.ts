// tests/unit/node/consensus/integration/Synchronizer.test.ts
// A validator reports its Accountable Node unreachable once after three missed tip polls, and reachable again once.
// Before a machine of the Accountable Node becomes active the transport answers the cluster service's catch-up
// request: every machine is asked at the same time, a machine that does not answer is left out, a request made
// while a round runs gets a round of its own, and the request fails when the consumer is not started, when the
// machine cannot reach the highest height another machine reported, or when a machine holds a different block at
// a height this machine has. A gap the engine announces starts a round at once.

import { describe, it, expect, beforeAll, afterAll, mock } from '../../../../helper';
import { setupTests, cleanupTestEnvironment, initTestConfig } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as Store from '../../../../../node/src/storage/index';
import { initRegistry, getCurrentNodeIdentity, getCurrentNodeKey } from '../../../../../node/src/common/services/registry';
import { initCluster, joinCluster, makeActive, makeStandby, getNodeStatus, NodeStatus } from '../../../../../node/src/common/services/cluster';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import { logger } from '../../../../../node/src/common/util/logger';
import { getPeerMesh } from '../../../../../node/src/api/rest/service/PeerMesh';
import { initBlockTransport, startBlockConsumer, stopBlockConsumer, creatorContact } from '../../../../../node/src/net/http/HttpBlockTransport';
import { encodeDeterministicJSON, createKeyPair, encodePublicKey, sign, sha256, utf8ToBytes, bytesToHex } from 'streembit-bc-sdk';
import { NSkey, GENESIS_PARENT_HASH, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { SignerPublicKey, TxSignParam } from 'streembit-bc-types';

const publicKeyOf = (pair: TxSignParam): SignerPublicKey => ({ keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme });

// Polls until the condition holds, at most timeoutMs; the suite runs files in parallel, so timings vary
async function waitFor(condition: () => boolean, timeoutMs: number = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition() && Date.now() < deadline) {
        await sleep(5);
    }
}

describe('HttpBlockTransport - a validator reports its Accountable Node unreachable', () => {
    const SUITE = 'transport-creator-contact';
    const CREATOR = 'creator0001';
    const LATEST_PATH = '/p2p/latest';
    const SYNC_POLL_INTERVAL_MS = 5_000;
    const creatorKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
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
    async function signedLatest(): Promise<{ body: string; headers: Record<string, string> }> {
        const body = encodeDeterministicJSON({ height: 0, hash: GENESIS_PARENT_HASH }, { asString: true });
        const bodyHashHex = bytesToHex(sha256(utf8ToBytes(body)));
        const timestamp = Date.now().toString();
        const nonce = randomBytes(16).toString('base64');
        const signingHex = Buffer.from(`POST\n${LATEST_PATH}\n${bodyHashHex}\n${CREATOR}\n${timestamp}\n${nonce}`, 'utf8').toString('hex');
        const signature = (await sign(signingHex, creatorKeys)).signature.join(',');
        return { body, headers: { 'content-type': 'application/json', 'X-SB-NodeId': CREATOR, 'X-SB-Timestamp': timestamp, 'X-SB-Nonce': nonce, 'X-SB-Signature': signature } };
    }

    beforeAll(async () => {
        setupTests(SUITE);
        initTestConfig(SUITE, { peers: [{ nodeId: CREATOR, name: 'creator', roles: ['creator'], baseUrl: 'http://127.0.0.1:1', publicKey: encodePublicKey(creatorKeys) }] });
        await initCluster();
        await joinCluster();
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));

        server = createServer((req, res) => {
            req.on('data', () => undefined);
            req.on('end', async () => {
                if (up) {
                    const reply = await signedLatest();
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
        // The Accountable Node peer at the stub's address: the peer mesh asks the config service for it at every use
        initTestConfig(SUITE, { peers: [{ nodeId: CREATOR, name: 'creator', roles: ['creator'], baseUrl: url, publicKey: encodePublicKey(creatorKeys) }] });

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

describe('HttpBlockTransport - the catch-up before a machine of the Accountable Node becomes active', () => {
    const SUITE = 'transport-catchup';
    const LATEST_PATH = '/p2p/latest';
    const BLOCKS_PATH = '/p2p/blocks';
    const HASH_A = 'aa'.repeat(32);
    const HASH_B = 'bb'.repeat(32);
    let nodeId = '';
    let nodeKey: TxSignParam;
    let warnMock: ReturnType<typeof mock.method>;
    let errorMock: ReturnType<typeof mock.method>;

    // The two other machines of the cluster, as stubs. Each: whether it answers the tip question, the height and
    // hash it reports, how it answers the block request ('refuse': HTTP 500, 'empty': a signed answer without
    // blocks), how long it holds its tip answer, and how many tip questions it got
    interface Machine { server: Server; url: string; up: boolean; height: number; hash: string; blocks: 'refuse' | 'empty'; holdMs: number; tipQuestions: number; }
    const machines: Machine[] = [];
    // While set, machine 0 answers its tip question only once machine 1 has received its own: that can only happen
    // when both questions are sent before either is answered. gateHeld records that machine 1's question was there.
    let gate = false;
    let gateHeld: boolean | null = null;

    /** A signed reply the way a machine of the cluster sends it: under the node's own id, with the node's own key */
    async function signedReply(path: string, payload: unknown): Promise<{ body: string; headers: Record<string, string> }> {
        const body = encodeDeterministicJSON(payload, { asString: true });
        const bodyHashHex = bytesToHex(sha256(utf8ToBytes(body)));
        const timestamp = Date.now().toString();
        const nonce = randomBytes(16).toString('base64');
        const signingHex = Buffer.from(`POST\n${path}\n${bodyHashHex}\n${nodeId}\n${timestamp}\n${nonce}`, 'utf8').toString('hex');
        const signature = (await sign(signingHex, nodeKey)).signature.join(',');
        return { body, headers: { 'content-type': 'application/json', 'X-SB-NodeId': nodeId, 'X-SB-Timestamp': timestamp, 'X-SB-Nonce': nonce, 'X-SB-Signature': signature } };
    }

    async function startMachine(index: number): Promise<Machine> {
        const machine: Machine = { server: null as unknown as Server, url: '', up: false, height: 0, hash: GENESIS_PARENT_HASH, blocks: 'refuse', holdMs: 0, tipQuestions: 0 };
        machine.server = createServer((req, res) => {
            req.on('data', () => undefined);
            req.on('end', async () => {
                const path = String(req.url ?? '');
                const send = (reply: { body: string; headers: Record<string, string> }): void => {
                    res.writeHead(200, reply.headers);
                    res.end(reply.body);
                };
                if (path === LATEST_PATH && machine.up) {
                    machine.tipQuestions += 1;
                    if (gate && index === 0) {
                        const before = machines[1].tipQuestions;
                        const deadline = Date.now() + 2000;
                        while (machines[1].tipQuestions === before && Date.now() < deadline) {
                            await sleep(5);
                        }
                        gateHeld = machines[1].tipQuestions > before;
                    }
                    if (machine.holdMs > 0) {
                        await sleep(machine.holdMs);
                    }
                    send(await signedReply(LATEST_PATH, { height: machine.height, hash: machine.hash }));
                    return;
                }
                if (path === BLOCKS_PATH && machine.up && machine.blocks === 'empty') {
                    send(await signedReply(BLOCKS_PATH, { blocks: [] }));
                    return;
                }
                res.statusCode = 500;
                res.end(JSON.stringify({ reason: 'machine stub refuses' }));
            });
        });
        await new Promise<void>((resolve) => machine.server.listen(0, '127.0.0.1', resolve));
        const address = machine.server.address();
        machine.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
        return machine;
    }

    function setMachines(values: Array<Partial<Pick<Machine, 'up' | 'height' | 'hash' | 'blocks' | 'holdMs'>>>): void {
        values.forEach((value, i) => Object.assign(machines[i], { up: false, height: 0, hash: GENESIS_PARENT_HASH, blocks: 'refuse', holdMs: 0 }, value));
    }

    async function refusal(): Promise<{ code: string; message: string }> {
        try {
            await makeActive();
        } catch (error) {
            return { code: (error as { code?: string }).code ?? '', message: error instanceof Error ? error.message : String(error) };
        }
        return { code: '', message: '' };
    }

    beforeAll(async () => {
        setupTests(SUITE);
        await initRegistry();
        const identity = await getCurrentNodeIdentity();
        nodeId = identity.nodeId;
        nodeKey = await getCurrentNodeKey();

        machines.push(await startMachine(0), await startMachine(1));

        // A machine with a cluster section: this machine and the two stubs. The cluster's machines authenticate
        // under the node's own id, so the node is in its own peers list with the creator role
        const selfUrl = 'http://127.0.0.1:19940';
        initTestConfig(SUITE, {
            peers: [{ nodeId, name: 'this Accountable Node', roles: ['creator'], baseUrl: selfUrl, publicKey: encodePublicKey(identity.publicKey) }],
            cluster: [{ url: selfUrl, self: true }, { url: machines[0].url }, { url: machines[1].url }]
        });
        await initCluster();
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await initBlockTransport();

        warnMock = mock.method(logger, 'warn', () => undefined);
        errorMock = mock.method(logger, 'error', () => undefined);
    });

    afterAll(async () => {
        await stopBlockConsumer();
        warnMock.mock.restore();
        errorMock.mock.restore();
        for (const machine of machines) {
            machine.server.closeAllConnections();
            await new Promise<void>((resolve) => machine.server.close(() => resolve()));
        }
        await Store.closeStorage();
        cleanupTestEnvironment(SUITE);
    });

    it('is refused while the block consumer is not started, and the machine stays standby', async () => {
        const refused = await refusal();
        expect(refused.code).toBe('ERR_SYNC_FAILED');
        expect(refused.message).toContain('the block consumer of this node is not started');
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
    });

    it('machines that do not answer are left out: the machine becomes active at its own height', async () => {
        await startBlockConsumer(0);
        setMachines([{ up: false }, { up: false }]);
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        await makeStandby();
    });

    it('asks every machine at the same time: both tip questions are sent before either is answered', async () => {
        setMachines([{ up: true }, { up: true }]);
        gate = true;
        gateHeld = null;
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        gate = false;
        expect(gateHeld).toBe(true);
        await makeStandby();
    });

    it('is refused when a machine reports a higher height and refuses the blocks', async () => {
        setMachines([{ up: true, height: 5, blocks: 'refuse' }, { up: true }]);
        const refused = await refusal();
        expect(refused.code).toBe('ERR_SYNC_FAILED');
        expect(refused.message).toContain('stays standby: Peer range request failed');
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
    });

    it('is refused when the blocks up to the reported height do not arrive, naming both heights and the machine', async () => {
        setMachines([{ up: true }, { up: true, height: 5, blocks: 'empty' }]);
        const refused = await refusal();
        expect(refused.code).toBe('ERR_SYNC_FAILED');
        expect(refused.message).toContain(`stays standby: at height 0, below height 5 reported by ${machines[1].url}`);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
    });

    it('a gap announced by the engine starts a round at once, without waiting for the timer', async () => {
        setMachines([{ up: true }, { up: true }]);
        const before = machines[0].tipQuestions;
        nodeEvents.emit(NODE_EVENTS.BLOCK_GAP);
        await waitFor(() => machines[0].tipQuestions > before, 2000);
        expect(machines[0].tipQuestions).toBeGreaterThan(before);
    });

    it('a request made while a round runs is answered after a round of its own', async () => {
        setMachines([{ up: true, holdMs: 150 }, { up: true }]);
        const before = machines[0].tipQuestions;
        const [first, second] = await Promise.all([makeActive(), makeActive()]);
        expect(first).toBe(NodeStatus.ACTIVE);
        expect(second).toBe(NodeStatus.ACTIVE);
        // each of the two requests ran its own round; a poll of the timer may have added one more
        expect(machines[0].tipQuestions - before).toBeGreaterThanOrEqual(2);
        await makeStandby();
    });

    it('a machine that does not answer its tip question within one second is left out, and the catch-up does not wait for it longer', async () => {
        // Machine 0 would report a higher block that it refuses to serve, which fails a catch-up; its answer comes
        // after 1.5 s, so it does not count and the machine becomes active
        setMachines([{ up: true, holdMs: 1500, height: 5, blocks: 'refuse' }, { up: true }]);
        const started = Date.now();
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(900);
        // well below the 3 s another peer has; a round of the poll timer may run before this one
        expect(elapsed).toBeLessThan(2500);
        await makeStandby();
        // the stub's held answer ends before the next test
        await sleep(700);
    });

    it('is refused when a machine holds a different block at a height this machine has, naming the machine and the height', async () => {
        // This machine holds one block
        await Store.put(NSkey.metaBlockCount(), Buffer.from('1'));
        await Store.put(NSkey.blockCountIndex(1), Buffer.from(HASH_A));
        await Store.put(NSkey.blockIndex(HASH_A), Buffer.from(JSON.stringify({ hash: HASH_A, blockCount: 1 })));

        setMachines([{ up: true }, { up: true, height: 1, hash: HASH_B }]);
        const refused = await refusal();
        expect(refused.code).toBe('ERR_SYNC_FAILED');
        expect(refused.message).toContain(`the block of this machine at height 1 is not the block ${machines[1].url} holds at that height`);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
    });

    it('a machine that holds the same block at this machine\'s height answers and the machine becomes active', async () => {
        setMachines([{ up: true, height: 1, hash: HASH_A }, { up: true }]);
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        await makeStandby();
    });

    // Last in the suite: the pause it starts lasts longer than the suite
    it('after a round that failed no round is started during the pause, neither by a gap nor by the timer', async () => {
        // A machine reports blocks this machine lacks and refuses the block request: the round fails
        setMachines([{ up: true, height: 5, blocks: 'refuse' }, { up: true }]);
        const before = machines[0].tipQuestions;
        nodeEvents.emit(NODE_EVENTS.BLOCK_GAP);
        await waitFor(() => errorMock.mock.calls.some(call => String(call.arguments[0]).includes('Catch-up sync failed, next round in 30 s')), 2000);
        const afterFailure = machines[0].tipQuestions;
        expect(afterFailure).toBeGreaterThan(before);

        // A gap announced during the pause starts nothing
        nodeEvents.emit(NODE_EVENTS.BLOCK_GAP);
        nodeEvents.emit(NODE_EVENTS.BLOCK_GAP);
        await sleep(300);
        expect(machines[0].tipQuestions).toBe(afterFailure);
    });
});
