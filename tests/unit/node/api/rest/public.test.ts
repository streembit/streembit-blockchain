// tests/unit/node/api/rest/public.test.ts
// Verifies the public API routes of the external server: status, no chain reads (the read mirror serves
// accounts, transactions, contracts and the address history), the CORS preflight for the configured origin, and the
// submission route's rejections before the mempool (bad signature, wrong signer, wrong sequence,
// insufficient balance, wrong chain, wrong type, non-canonical body, a detached part that is missing, incomplete
// or carries more than the transaction's envelopes name). No mempool or engine runs, so a
// transaction that passes every check waits for its response until the timeout and is answered 202 pending.
// The active route answers 200 on the active machine; on a machine of a cluster that is not active it answers 503,
// the write routes refuse with 503 before any work, and the status route still answers.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { buildExternalServer } from '../../../../../node/src/api/rest/external';
import { initCluster, joinCluster } from '../../../../../node/src/common/services/cluster';
import { PUBLIC_ROUTES } from '../../../../../node/src/api/rest/routes/public';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { computeBlockHash, createBlockIndex } from '../../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { initRegistry, getCurrentNodeIdentity } from '../../../../../node/src/common/services/registry';
import { createKeyPair, encodePublicKey, createUserAddress, createContractAddress, buildTransferTx, signTransaction, getTxSignatures, detachEnvelope, computeTxId, encodeDeterministic, encodeDeterministicJSON } from 'streembit-bc-sdk';
import { NSkey, AssetId, TxType, SBRIT_FEE_AMOUNT, GENESIS_PARENT_HASH, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Block, TransferTransaction, TransactionSignature, TransactionSubmission } from 'streembit-bc-types';
import type { FastifyInstance } from 'fastify';

const PORT = 19979;
const ALLOWED_ORIGIN = 'http://localhost:3000';
const baseUrl = `http://127.0.0.1:${PORT}`;

const alice = createKeyPair(SCHEME_ED25519_MLDSA65);
const bob = createKeyPair(SCHEME_ED25519_MLDSA65);
const ALICE = createUserAddress(alice);
const BOB = createUserAddress(bob);
/** A signature envelope without a key and without a signature, for a stored block that is only looked up */
const NO_SIGNATURE: TransactionSignature = { keysource: 'key', publickey: [], scheme: SCHEME_ED25519_MLDSA65, signature: [], signaturesource: 'signature' };

async function getJson(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Headers }> {
    const response = await fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json(), headers: response.headers };
}

async function postRaw(body: string): Promise<{ status: number; body: any }> {
    const response = await fetch(`${baseUrl}${PUBLIC_ROUTES.submit}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
}

function transfer(amount: string, sequence: number, chainId = ChainId()): TransferTransaction {
    return { ...buildTransferTx({ from: ALICE, to: BOB, amount, asset: AssetId.SBRIT, sequence }), chainId };
}

async function signedByAlice(amount: string, sequence: number, chainId = ChainId()): Promise<TransactionSubmission & { transaction: TransferTransaction }> {
    return signTransaction(transfer(amount, sequence, chainId), [alice]);
}

/** The body of the submit route: the transaction with its detached part, as canonical JSON */
function bodyOf(submission: unknown): string {
    return encodeDeterministicJSON(submission, { asString: true });
}

/** Persist a one-transaction block the way Engine.SubmitBlock does, index included */
async function persistBlock(tx: TransferTransaction, blockCount: number): Promise<string> {
    const block: Block = {
        header: { chainId: ChainId(), version: Version(), txRoot: 'ef'.repeat(32), timestamp: 1760700000000 + blockCount, parentHash: GENESIS_PARENT_HASH, attestation: { setNumber: 0, parentHash: GENESIS_PARENT_HASH, validatorId: 'validator1', verdicts: [], ...NO_SIGNATURE }, creatorApproval: { creatorId: 'test-node', ...NO_SIGNATURE } },
        transactions: [tx]
    };
    const hash = computeBlockHash(block);
    await Store.batch([
        StateBuilder.addBlockData(block, hash),
        StateBuilder.addBlockIndex(hash, createBlockIndex(block, blockCount, hash)),
        ...StateBuilder.addTransactionIndex(block, hash, [computeTxId(tx)]),
        ...StateBuilder.addChainMetadata(hash, blockCount)
    ]);
    return hash;
}

describe('Public API routes', () => {
    let server: FastifyInstance | null = null;
    let tipHash = '';
    const txids: string[] = [];

    beforeAll(async () => {
        setupTests('public-routes', { corsOrigins: [ALLOWED_ORIGIN] });
        // One machine, no cluster section: it starts standby and becomes the active machine when it joins
        await initCluster();
        await joinCluster();
        await initRegistry();

        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);

        // Alice holds 5 SBRIT at sequence 2 after two transfers to Bob in blocks 2 and 3
        await Store.put(NSkey.accountBalance(ALICE, AssetId.SBRIT), encodeDeterministic('5'));
        await Store.put(NSkey.accountSequence(ALICE), encodeDeterministic('2'));
        for (const [blockCount, sequence] of [[2, 1], [3, 2]] as const) {
            const { transaction: tx } = await signedByAlice('0.5', sequence);
            tipHash = await persistBlock(tx, blockCount);
            txids.push(computeTxId(tx));
        }

        server = buildExternalServer();
        await server.listen({ port: PORT, host: '127.0.0.1' });
    });

    afterAll(async () => {
        if (server) {
            await server.close();
            server = null;
        }
        await Store.closeStorage();
        cleanupTestEnvironment('public-routes');
    });

    it('GET /api/v1/active answers 200 on the active machine', async () => {
        const { status, body } = await getJson(PUBLIC_ROUTES.active);
        expect(status).toBe(200);
        expect(body).toEqual({ active: true });
    });

    it('answers the chain status with the height and the tip hash, unsigned', async () => {
        const { status, body, headers } = await getJson(PUBLIC_ROUTES.status);
        expect(status).toBe(200);
        expect(body).toEqual({ chainId: ChainId(), version: Version(), network: 'devnet', height: 3, tip: tipHash });
        expect(tipHash).toHaveLength(64);
        // Public responses are not peer-signed; only the /p2p/ and /multisig/ routes are
        expect(headers.get('x-sb-signature')).toBe(null);
    });

    it('serves no chain reads: the read mirror serves accounts, transactions, contracts and the address history', async () => {
        for (const path of [`/api/v1/accounts/${ALICE}`, `/api/v1/accounts/${BOB}/transactions`, `/api/v1/transactions/${txids[0]}`, `/api/v1/contracts/${createContractAddress('dist/node/smart-contracts/test.js', alice)}`]) {
            const read = await getJson(path);
            expect(read.status).toBe(404);
        }
    });

    it('answers the CORS preflight for the configured origin only', async () => {
        const allowed = await fetch(`${baseUrl}${PUBLIC_ROUTES.submit}`, { method: 'OPTIONS', headers: { Origin: ALLOWED_ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
        expect(allowed.status).toBe(204);
        expect(allowed.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
        expect(allowed.headers.get('access-control-allow-methods')).toBe('GET, POST');

        const other = await fetch(`${baseUrl}${PUBLIC_ROUTES.submit}`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
        expect(other.headers.get('access-control-allow-origin')).toBeNull();

        const read = await getJson(PUBLIC_ROUTES.status, { Origin: ALLOWED_ORIGIN });
        expect(read.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    });

    it('rejects a tampered transaction, a wrong signer and a wrong chain before attestation', async () => {
        const good = await signedByAlice('1', 3);
        const tamperedResult = await postRaw(bodyOf({ transaction: { ...good.transaction, amount: '2' }, detached: good.detached }));
        expect(tamperedResult.status).toBe(400);
        expect(tamperedResult.body.error).toBe('ERR_INVALID_SIGNATURE');

        // Alice's transfer signed by Bob: the compact envelope names Bob's address, his key and signature are beside it
        const wrongSigner = transfer('1', 3);
        const [bobEnvelope] = await getTxSignatures(wrongSigner, [bob]);
        const bobDetached = detachEnvelope(bobEnvelope);
        wrongSigner.signature = [bobDetached.envelope];
        const wrongSignerResult = await postRaw(bodyOf({ transaction: wrongSigner, detached: bobDetached.detached }));
        expect(wrongSignerResult.status).toBe(400);
        expect(wrongSignerResult.body.error).toBe('ERR_INVALID_TRANSACTION_ADDRESSOWNER');

        const wrongChain = await postRaw(bodyOf(await signedByAlice('1', 3, ChainId() + 1)));
        expect(wrongChain.status).toBe(400);
        expect(wrongChain.body.error).toBe('ERR_INVALID_TRANSACTION');
    });

    it('rejects a transaction without its detached part, with an incomplete one and with one that carries more than its envelope names', async () => {
        const good = await signedByAlice('1', 3);

        // The transaction alone, as it was submitted before the detached part existed
        const alone = await postRaw(bodyOf(good.transaction));
        expect(alone.status).toBe(400);
        expect(alone.body.error).toBe('ERR_INVALID_TRANSACTION');
        const noDetached = await postRaw(bodyOf({ transaction: good.transaction }));
        expect(noDetached.status).toBe(400);
        expect(noDetached.body.error).toBe('ERR_INVALID_TRANSACTION');

        const noKey = await postRaw(bodyOf({ transaction: good.transaction, detached: { publicKeys: {}, signatures: good.detached.signatures } }));
        expect(noKey.status).toBe(400);
        expect(noKey.body.error).toBe('ERR_INVALID_SIGNATURE');
        const noSignature = await postRaw(bodyOf({ transaction: good.transaction, detached: { publicKeys: good.detached.publicKeys, signatures: {} } }));
        expect(noSignature.status).toBe(400);
        expect(noSignature.body.error).toBe('ERR_INVALID_SIGNATURE');

        // A key no envelope of the transaction names rides along: the whole submission is refused
        const surplus = { publicKeys: { ...good.detached.publicKeys, [BOB]: { keysource: bob.keysource, publickey: bob.publickey, scheme: bob.scheme } }, signatures: good.detached.signatures };
        const surplusKey = await postRaw(bodyOf({ transaction: good.transaction, detached: surplus }));
        expect(surplusKey.status).toBe(400);
        expect(surplusKey.body.error).toBe('ERR_INVALID_SIGNATURE');
        expect(surplusKey.body.message).toContain('which no signature envelope names');

        // Another key under the sender's address
        const otherKey = { publicKeys: { [ALICE]: { keysource: bob.keysource, publickey: bob.publickey, scheme: bob.scheme } }, signatures: good.detached.signatures };
        const wrongKey = await postRaw(bodyOf({ transaction: good.transaction, detached: otherKey }));
        expect(wrongKey.status).toBe(400);
        expect(wrongKey.body.error).toBe('ERR_INVALID_SIGNATURE');
    });

    it('rejects a wrong sequence and an insufficient balance with the expected values in the answer', async () => {
        const wrongSequence = await postRaw(bodyOf(await signedByAlice('1', 7)));
        expect(wrongSequence.status).toBe(400);
        expect(wrongSequence.body.error).toBe('ERR_INVALID_SEQUENCE');
        expect(wrongSequence.body.details.expected).toBe(3);

        const tooMuch = await postRaw(bodyOf(await signedByAlice('5', 3)));
        expect(tooMuch.status).toBe(400);
        expect(tooMuch.body.error).toBe('ERR_INSUFFICIENT_BALANCE');
        expect(tooMuch.body.details.required).toBe(`5${SBRIT_FEE_AMOUNT.slice(1)}`);
    });

    it('rejects a wrong type, a body that is not an object and a non-canonical body', async () => {
        const good = await signedByAlice('1', 3);

        const wrongType = await postRaw(bodyOf({ transaction: { ...good.transaction, type: 'CONTRACT' }, detached: good.detached }));
        expect(wrongType.status).toBe(400);
        expect(wrongType.body.error).toBe('ERR_INVALID_TRANSACTION');

        // A mint is created by the Accountable Node only: one submitted by a wallet or the CLI is refused on the route
        const mint = await postRaw(bodyOf({ transaction: { ...good.transaction, type: TxType.SBRIT_MINT }, detached: good.detached }));
        expect(mint.status).toBe(400);
        expect(mint.body.error).toBe('ERR_INVALID_TRANSACTION');
        expect(mint.body.message).toContain('Transaction type mint cannot be submitted here');

        const notObject = await postRaw('[1,2]');
        expect(notObject.status).toBe(400);
        expect(notObject.body.error).toBe('ERR_INVALID_TRANSACTION');

        const notCanonical = await postRaw(JSON.stringify(good));
        expect(notCanonical.status).toBe(400);
        expect(notCanonical.body.error).toBe('ERR_NONCANONICAL_JSON');
    });

    it('submits a valid transaction to the mempool and answers 202 pending when no response arrives in time', async () => {
        const result = await postRaw(bodyOf(await signedByAlice('1', 3)));
        expect(result.status).toBe(202);
        expect(result.body.status).toBe('pending');
        expect(result.body.txid).toHaveLength(64);
    });
});

describe('Public API routes on a machine of the Accountable Node that is not active', () => {
    const PORT_STANDBY = 19973;
    const standbyUrl = `http://127.0.0.1:${PORT_STANDBY}`;
    const REFUSAL = 'The node is not accepting requests at the moment; send the request again';
    let server: FastifyInstance | null = null;

    async function post(path: string): Promise<{ status: number; body: any }> {
        const response = await fetch(`${standbyUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
        return { status: response.status, body: await response.json() };
    }

    beforeAll(async () => {
        // A machine whose config has a cluster section starts standby; the cluster's machines authenticate under the
        // node's own id, so the node is in its own peers list with the creator role
        setupTests('public-routes-standby');
        await initRegistry();
        const identity = await getCurrentNodeIdentity();
        initTestConfig('public-routes-standby', {
            peers: [{ nodeId: identity.nodeId, name: 'this Accountable Node', roles: ['creator'], baseUrl: standbyUrl, publicKey: encodePublicKey(identity.publicKey) }],
            cluster: [{ url: standbyUrl, self: true }, { url: 'http://127.0.0.1:1' }]
        });
        await initCluster();
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));

        server = buildExternalServer();
        await server.listen({ port: PORT_STANDBY, host: '127.0.0.1' });
    });

    afterAll(async () => {
        if (server) {
            await server.close();
            server = null;
        }
        cleanupTestEnvironment('public-routes-standby');
    });

    it('GET /api/v1/active answers 503', async () => {
        const response = await fetch(`${standbyUrl}${PUBLIC_ROUTES.active}`, { signal: AbortSignal.timeout(5000) });
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ active: false });
    });

    it('the write routes refuse with 503 before any work, and tell the client to send the request again', async () => {
        for (const path of [PUBLIC_ROUTES.submit, PUBLIC_ROUTES.faucet, '/api/v1/multisig']) {
            const { status, body } = await post(path);
            expect(status).toBe(503);
            expect(body.error).toBe('ERR_NOT_INITIALIZED');
            expect(body.message).toBe(REFUSAL);
        }
    });

    it('the status route still answers', async () => {
        const status = await fetch(`${standbyUrl}${PUBLIC_ROUTES.status}`, { signal: AbortSignal.timeout(5000) });
        expect(status.status).toBe(200);
    });
});
