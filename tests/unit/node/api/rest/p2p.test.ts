// tests/unit/node/api/rest/p2p.test.ts
// Verifies that every signed P2P reply carries a signature over the body actually transmitted.
// Regression test for the double-send fault: an async handler calling reply.send without returning
// made Fastify send a second empty body whose signature overwrote the real one.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { buildExternalServer } from '../../../../../node/src/api/rest/external';
import { createSignedRequestHeaders, verifySignedResponse } from '../../../../../node/src/api/rest/auth/peer-auth';
import { initRegistry, getCurrentNodeIdentity, getCurrentNodeKey } from '../../../../../node/src/common/services/registry';
import { encodeDeterministicJSON, createKeyPair, encodePublicKey, createUserAddress, buildTransferTx, sign, sha256, utf8ToBytes, bytesToHex, signatureHash } from 'streembit-bc-sdk';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { getPeerMesh } from '../../../../../node/src/api/rest/service/PeerMesh';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { computeBlockHash, createBlockIndex } from '../../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { NSkey, AssetId, GENESIS_PARENT_HASH, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Block, DetachedSignatures, SignerPublicKey, StateDiff, TransactionSignature, TxSignParam } from 'streembit-bc-types';
import type { FastifyInstance } from 'fastify';

/** The public key of a pair, alone */
function publicKeyOf(pair: TxSignParam): SignerPublicKey {
    return { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
}

// The signer of the header envelopes of a stored block that is only served: its address and the hash of its signature
// entries are in the compact envelope, its key record and signature record are in the store beside the block
const headerSigner = createKeyPair(SCHEME_ED25519_MLDSA65);
const HEADER_SIGNER = createUserAddress(headerSigner);
const HEADER_ENTRIES = ['c2ln'];
const HEADER_ENVELOPE: TransactionSignature = { keysource: 'location', publickey: [HEADER_SIGNER], scheme: SCHEME_ED25519_MLDSA65, signature: [signatureHash(HEADER_ENTRIES)], signaturesource: 'hash' };
const HEADER_DETACHED: DetachedSignatures = { publicKeys: { [HEADER_SIGNER]: publicKeyOf(headerSigner) }, signatures: { [signatureHash(HEADER_ENTRIES)]: HEADER_ENTRIES } };

const PORT = 19976;
const baseUrl = `http://127.0.0.1:${PORT}`;
const SELF = 'test-node';

async function signedPost(path: string, body: unknown): Promise<{ status: number; text: string; json: any }> {
    const canonical = encodeDeterministicJSON(body, { asString: true });
    const headers = await createSignedRequestHeaders('POST', path, canonical);
    const response = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: canonical, signal: AbortSignal.timeout(5000) });
    const text = await response.text();
    // Throws when the signature headers do not match the received body
    await verifySignedResponse('POST', path, text, response.headers, SELF);
    return { status: response.status, text, json: JSON.parse(text) };
}

describe('P2P routes sign the transmitted response body', () => {
    let server: FastifyInstance | null = null;

    beforeAll(async () => {
        setupTests('p2p-routes');
        await initRegistry();
        const identity = await getCurrentNodeIdentity();
        initTestConfig('p2p-routes', {
            peers: [{ nodeId: SELF, name: 'self as creator peer', roles: ['creator'], baseUrl, publicKey: encodePublicKey(identity.publicKey) }]
        });
        await initRegistry();

        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);

        server = buildExternalServer();
        await server.listen({ port: PORT, host: '127.0.0.1' });
    });

    afterAll(async () => {
        if (server) {
            await server.close();
            server = null;
        }
        cleanupTestEnvironment('p2p-routes');
    });

    it('/p2p/latest reply verifies and reports an empty chain', async () => {
        const { status, json } = await signedPost('/p2p/latest', {});
        expect(status).toBe(200);
        expect(json).toEqual({ height: 0, hash: GENESIS_PARENT_HASH });
    });

    it('/p2p/blocks reply verifies for a range beyond the chain', async () => {
        const { status, json } = await signedPost('/p2p/blocks', { start: 1, end: 5 });
        expect(status).toBe(200);
        expect(json).toEqual({ blocks: [] });
    });

    it('/p2p/blocks error reply verifies for an invalid range', async () => {
        const { status, json } = await signedPost('/p2p/blocks', { start: 5, end: 1 });
        expect(status).toBe(400);
        expect(json.error).toBe('ERR_INVALID_JSON');
    });

    it('the Accountable Node has no /p2p/set route: only a validator checks sets', async () => {
        const response = await fetch(`${baseUrl}/p2p/set`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
        expect(response.status).toBe(404);
    });

    // No engine service runs in this suite, so nothing takes the block: the route answers nak with the envelope's cursor
    it('/p2p/stream/publish nak reply verifies when the block is not taken', async () => {
        const { status, json } = await signedPost('/p2p/stream/publish', { cursor: { height: 1, hash: 'ff' } });
        expect(status).toBe(400);
        expect(json.status).toBe('nak');
        expect(json.cursor).toEqual({ height: 1, hash: 'ff' });
    });
});

// The server follows the node's role: a validator serves the tip query, the inbound block, the set check and
// the status route, and none of the routes only the Accountable Node serves.
describe('The routes of a validator', () => {
    const PORT3 = 19974;
    const baseUrl3 = `http://127.0.0.1:${PORT3}`;
    const CREATOR = 'creator-1';
    const creator = createKeyPair(SCHEME_ED25519_MLDSA65);
    const CREATOR_PEER = { nodeId: CREATOR, name: 'the Accountable Node', roles: ['creator'], baseUrl: 'http://127.0.0.1:1', publicKey: encodePublicKey(creator) };
    let server: FastifyInstance | null = null;

    /** A request signed by the Accountable Node, the validator's creator peer; the signing string is the one peer-auth builds */
    async function signedPostTo(path: string, body: unknown): Promise<{ status: number; text: string; headers: Headers }> {
        const canonical = encodeDeterministicJSON(body, { asString: true });
        const bodyHashHex = bytesToHex(sha256(utf8ToBytes(canonical)));
        const timestamp = Date.now().toString();
        const nonce = randomBytes(16).toString('base64');
        const signingHex = Buffer.from(`POST\n${path}\n${bodyHashHex}\n${CREATOR}\n${timestamp}\n${nonce}`, 'utf8').toString('hex');
        const signature = (await sign(signingHex, creator)).signature.join(',');
        const headers = { 'content-type': 'application/json', 'X-SB-NodeId': CREATOR, 'X-SB-Timestamp': timestamp, 'X-SB-Nonce': nonce, 'X-SB-Signature': signature };
        const response = await fetch(`${baseUrl3}${path}`, { method: 'POST', headers, body: canonical, signal: AbortSignal.timeout(5000) });
        return { status: response.status, text: await response.text(), headers: response.headers };
    }

    beforeAll(async () => {
        // A validator's config names another node as its Accountable Node; the validator's own entry lets the test
        // verify the signature of its replies
        setupTests('p2p-validator', { role: 'validator', peers: [CREATOR_PEER] });
        await initRegistry();
        const identity = await getCurrentNodeIdentity();
        initTestConfig('p2p-validator', {
            role: 'validator',
            peers: [CREATOR_PEER, { nodeId: SELF, name: 'this validator', roles: ['validator'], baseUrl: baseUrl3, publicKey: encodePublicKey(identity.publicKey) }]
        });
        await initRegistry();

        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));

        server = buildExternalServer();
        await server.listen({ port: PORT3, host: '127.0.0.1' });
    });

    afterAll(async () => {
        if (server) {
            await server.close();
            server = null;
        }
        cleanupTestEnvironment('p2p-validator');
    });

    it('/p2p/set reply verifies and reports missing fields in the payload', async () => {
        const { status, text, headers } = await signedPostTo('/p2p/set', {});
        expect(status).toBe(200);
        // Throws when the signature headers do not match the received body
        await verifySignedResponse('POST', '/p2p/set', text, headers, SELF);
        const json = JSON.parse(text);
        expect(json.success).toBe(false);
        expect(json.error).toContain('Missing set request fields');
    });

    it('serves the tip query and the status route', async () => {
        const latest = await signedPostTo('/p2p/latest', {});
        expect(latest.status).toBe(200);
        expect(JSON.parse(latest.text)).toEqual({ height: 0, hash: GENESIS_PARENT_HASH });

        const status = await fetch(`${baseUrl3}/api/v1/status`, { signal: AbortSignal.timeout(5000) });
        expect(status.status).toBe(200);
    });

    it('has none of the routes only the Accountable Node serves', async () => {
        expect((await signedPostTo('/p2p/blocks', { start: 1, end: 5 })).status).toBe(404);
        expect((await signedPostTo('/p2p/statediffs', { start: 1, end: 5 })).status).toBe(404);

        const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) };
        expect((await fetch(`${baseUrl3}/api/v1/transactions`, post)).status).toBe(404);
        expect((await fetch(`${baseUrl3}/api/v1/faucet`, { ...post, signal: AbortSignal.timeout(5000) })).status).toBe(404);
        expect((await fetch(`${baseUrl3}/api/v1/multisig`, { ...post, signal: AbortSignal.timeout(5000) })).status).toBe(404);
    });
});

describe('P2P state diffs and the mirror role', () => {
    // 19974 is the validator suite's above, 19977 and 19978 belong to multisig.test.ts, 19979 to public.test.ts; the suites run in parallel
    const PORT2 = 19975;
    const baseUrl2 = `http://127.0.0.1:${PORT2}`;
    const MIRROR = 'mirror-1';
    const mirror = createKeyPair(SCHEME_ED25519_MLDSA65);
    const ALICE = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
    const BOB = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
    let server: FastifyInstance | null = null;
    let creatorKey: TxSignParam;

    /** Signed request as any registered peer; the signing string is the one peer-auth builds */
    async function signedAs(nodeId: string, key: TxSignParam, path: string, body: unknown): Promise<{ status: number; json: any }> {
        const canonical = encodeDeterministicJSON(body, { asString: true });
        const bodyHashHex = bytesToHex(sha256(utf8ToBytes(canonical)));
        const timestamp = Date.now().toString();
        const nonce = randomBytes(16).toString('base64');
        const signingHex = Buffer.from(`POST\n${path}\n${bodyHashHex}\n${nodeId}\n${timestamp}\n${nonce}`, 'utf8').toString('hex');
        const signature = (await sign(signingHex, key)).signature.join(',');
        const headers = { 'content-type': 'application/json', 'X-SB-NodeId': nodeId, 'X-SB-Timestamp': timestamp, 'X-SB-Nonce': nonce, 'X-SB-Signature': signature };
        const response = await fetch(`${baseUrl2}${path}`, { method: 'POST', headers, body: canonical, signal: AbortSignal.timeout(5000) });
        const text = await response.text();
        await verifySignedResponse('POST', path, text, response.headers, SELF);
        return { status: response.status, json: JSON.parse(text) };
    }

    /** A one-transaction block at the given height; the timestamp makes the header-only hash unique per height */
    function blockAt(height: number): Block {
        const tx = buildTransferTx({ from: ALICE, to: BOB, amount: '1', asset: AssetId.SBRIT, sequence: height, timestamp: 1760700000000 + height });
        return {
            header: { chainId: ChainId(), version: Version(), txRoot: 'ef'.repeat(32), timestamp: 1760700000000 + height, parentHash: 'ab'.repeat(32), attestation: { setNumber: height, parentHash: 'ab'.repeat(32), validatorId: 'validator-1', verdicts: [], ...HEADER_ENVELOPE }, creatorApproval: { creatorId: SELF, ...HEADER_ENVELOPE } } as Block['header'],
            transactions: [tx]
        };
    }

    /** Persist a one-transaction block with its state diff, the key of its header signer and the signature record, the way Engine.SubmitBlock does */
    async function persistBlockWithDiff(height: number): Promise<void> {
        const block = blockAt(height);
        const hash = computeBlockHash(block);
        const diff: StateDiff = { height, hash, accounts: [], cells: [] };
        await Store.batch([
            StateBuilder.addBlockData(block, hash),
            StateBuilder.addBlockIndex(hash, createBlockIndex(block, height, hash)),
            ...StateBuilder.addChainMetadata(hash, height),
            { type: 'put', key: NSkey.accountPublicKey(HEADER_SIGNER), value: encodeDeterministicJSON(publicKeyOf(headerSigner)) },
            ...StateBuilder.addSignatures(HEADER_DETACHED),
            { type: 'put', key: NSkey.stateDiff(height), value: encodeDeterministicJSON(diff) }
        ]);
    }

    beforeAll(async () => {
        setupTests('p2p-mirror');
        await initRegistry();
        const identity = await getCurrentNodeIdentity();
        creatorKey = await getCurrentNodeKey();
        initTestConfig('p2p-mirror', {
            peers: [
                { nodeId: SELF, name: 'self as creator peer', roles: ['creator'], baseUrl: baseUrl2, publicKey: encodePublicKey(identity.publicKey) },
                { nodeId: MIRROR, name: 'read mirror', roles: ['mirror'], baseUrl: 'http://127.0.0.1:1', publicKey: encodePublicKey(mirror) }
            ]
        });
        await initRegistry();

        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        for (let height = 1; height <= 3; height++) {
            await persistBlockWithDiff(height);
        }

        server = buildExternalServer();
        await server.listen({ port: PORT2, host: '127.0.0.1' });
    });

    afterAll(async () => {
        if (server) {
            await server.close();
            server = null;
        }
        cleanupTestEnvironment('p2p-mirror');
    });

    it('/p2p/statediffs pages the same heights as /p2p/blocks, clamped to the tip', async () => {
        const blocks = await signedAs(SELF, creatorKey, '/p2p/blocks', { start: 2, end: 10 });
        const diffs = await signedAs(SELF, creatorKey, '/p2p/statediffs', { start: 2, end: 10 });
        expect(blocks.status).toBe(200);
        expect(diffs.status).toBe(200);
        expect(blocks.json.blocks.map((b: any) => b.cursor.height)).toEqual([2, 3]);
        expect(diffs.json.diffs.map((d: StateDiff) => d.height)).toEqual([2, 3]);
        expect(diffs.json.diffs.map((d: StateDiff) => d.hash)).toEqual(blocks.json.blocks.map((b: any) => b.cursor.hash));
        // Every served block carries the public keys and signatures its compact envelopes name, read from the store
        expect(blocks.json.blocks.map((b: any) => b.detached)).toEqual([HEADER_DETACHED, HEADER_DETACHED]);
    });

    it('/p2p/statediffs leaves out a height without a diff and refuses an invalid range like /p2p/blocks', async () => {
        await Store.del(NSkey.stateDiff(2));
        const diffs = await signedAs(SELF, creatorKey, '/p2p/statediffs', { start: 1, end: 3 });
        expect(diffs.json.diffs.map((d: StateDiff) => d.height)).toEqual([1, 3]);

        const invalid = await signedAs(SELF, creatorKey, '/p2p/statediffs', { start: 5, end: 1 });
        expect(invalid.status).toBe(400);
        expect(invalid.json.error).toBe('ERR_INVALID_JSON');
    });

    it('a mirror peer may call latest, blocks and statediffs', async () => {
        const latest = await signedAs(MIRROR, mirror, '/p2p/latest', {});
        expect(latest.status).toBe(200);
        expect(latest.json.height).toBe(3);

        const blocks = await signedAs(MIRROR, mirror, '/p2p/blocks', { start: 1, end: 3 });
        expect(blocks.status).toBe(200);
        expect(blocks.json.blocks.length).toBe(3);

        const diffs = await signedAs(MIRROR, mirror, '/p2p/statediffs', { start: 1, end: 3 });
        expect(diffs.status).toBe(200);
        expect(diffs.json.diffs.length).toBe(2);
    });

    it('a mirror peer is refused on publish', async () => {
        const publish = await signedAs(MIRROR, mirror, '/p2p/stream/publish', { cursor: { height: 4, hash: 'ff' } });
        expect(publish.status).toBe(403);
        expect(publish.json.error).toBe('ERR_FORBIDDEN');
    });

    it('the fan-out pushes the block with its state diff to a mirror peer and the block alone to a validator', async () => {
        /** A stub peer: records the published envelopes and answers an unsigned ack, which the creator counts as no ack */
        async function stubPeer(): Promise<{ server: Server; url: string; received: any[]; first: Promise<any> }> {
            const received: any[] = [];
            let resolveFirst: (body: any) => void = () => undefined;
            const first = new Promise<any>(resolve => { resolveFirst = resolve; });
            const server = createServer((request, response) => {
                let data = '';
                request.on('data', chunk => { data += chunk; });
                request.on('end', () => {
                    const body = JSON.parse(data);
                    received.push({ url: request.url, body });
                    resolveFirst(body);
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ status: 'ack', cursor: body.cursor }));
                });
            });
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            const address = server.address();
            if (!address || typeof address === 'string') throw new Error('stub has no port');
            return { server, url: `http://127.0.0.1:${address.port}`, received, first };
        }

        const validatorStub = await stubPeer();
        const mirrorStub = await stubPeer();
        try {
            // The peers of the config: the peer mesh asks the config service for them at every use
            const selfPeer = { nodeId: SELF, name: 'self as creator peer', roles: ['creator'], baseUrl: baseUrl2, publicKey: encodePublicKey((await getCurrentNodeIdentity()).publicKey) };
            const validatorPeer = { nodeId: 'validator-1', name: 'validator', roles: ['validator'], baseUrl: validatorStub.url, publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };
            const mirrorPeer = { nodeId: MIRROR, name: 'read mirror', roles: ['mirror'], baseUrl: mirrorStub.url, publicKey: encodePublicKey(mirror) };
            initTestConfig('p2p-mirror', { peers: [selfPeer, validatorPeer, mirrorPeer] });
            const mesh = getPeerMesh();

            const block = blockAt(3);
            const hash = computeBlockHash(block);
            await mesh.broadcastBlock(block, 3);
            await mesh.sendQueuesDrained();
            // Unsigned acks fail the response verification, so neither peer records an ack
            expect(mesh.peerSendStats().map(s => s.lastAck)).toEqual([undefined, undefined]);

            // The mirror push is not awaited by the fan-out; wait for the stub to receive it
            const pushed = await Promise.race([mirrorStub.first, new Promise(resolve => setTimeout(() => resolve(null), 3000))]);
            expect(pushed).not.toBeNull();
            expect(mirrorStub.received.length).toBe(1);
            expect(mirrorStub.received[0].url).toBe('/p2p/stream/publish');
            expect(pushed.cursor).toEqual({ height: 3, hash });
            expect(pushed.stateDiff).toEqual({ height: 3, hash, accounts: [], cells: [] });
            expect(pushed.detached).toEqual(HEADER_DETACHED);

            expect(validatorStub.received.length).toBe(1);
            expect(validatorStub.received[0].body.cursor).toEqual({ height: 3, hash });
            expect(validatorStub.received[0].body.stateDiff).toBeUndefined();
            expect(validatorStub.received[0].body.detached).toEqual(HEADER_DETACHED);

            // The validator's address changes in the config: the next block goes to the new address, and the
            // mesh's own state of the peer (here its failed count, one per unsigned ack) is kept
            const movedStub = await stubPeer();
            try {
                initTestConfig('p2p-mirror', { peers: [selfPeer, { ...validatorPeer, baseUrl: movedStub.url }, mirrorPeer] });
                await mesh.broadcastBlock(block, 3);
                await mesh.sendQueuesDrained();
                expect(movedStub.received.length).toBe(1);
                expect(validatorStub.received.length).toBe(1);
                expect(mesh.peerSendStats().find(s => s.peerId === 'validator-1')?.failed).toBe(2);

                // A peer removed from the config is no longer a peer of the mesh
                initTestConfig('p2p-mirror', { peers: [selfPeer, mirrorPeer] });
                expect(mesh.listPeers()).toEqual([MIRROR]);
                await mesh.broadcastBlock(block, 3);
                await mesh.sendQueuesDrained();
                expect(movedStub.received.length).toBe(1);
            } finally {
                await new Promise<void>(resolve => movedStub.server.close(() => resolve()));
            }
        } finally {
            await new Promise<void>(resolve => validatorStub.server.close(() => resolve()));
            await new Promise<void>(resolve => mirrorStub.server.close(() => resolve()));
        }
    });
});
