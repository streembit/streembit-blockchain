// tests/unit/node/api/rest/public.test.ts
// Verifies the public API routes of the external server: status, account, lookup through the transaction
// index (no address history: the read mirror serves it), contract metadata, the CORS preflight for the configured wallet origin, and the
// submission route's rejections before the mempool (bad signature, wrong signer, wrong sequence,
// insufficient balance, wrong chain, wrong type, non-canonical body). No mempool or engine runs, so a
// transaction that passes every check waits for its response until the timeout and is answered 202 pending.
// The active route answers 200 on the active machine; on a machine of a cluster that is not active it answers 503,
// the write routes refuse with 503 before any work, and the reads still answer.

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
import { createKeyPair, encodePublicKey, createUserAddress, createContractAddress, buildTransferTx, signTransaction, getTxSignatures, computeTxId, txToString, encodeDeterministic } from 'streembit-bc-sdk';
import { NSkey, AssetId, ContractLocation, SBRIT_FEE_AMOUNT, GENESIS_PARENT_HASH, SCHEME_SECP256K1 } from 'streembit-bc-types';
import type { Block, TransferTransaction, TransactionSignature } from 'streembit-bc-types';
import type { FastifyInstance } from 'fastify';

const PORT = 19979;
const WALLET_ORIGIN = 'http://localhost:3000';
const baseUrl = `http://127.0.0.1:${PORT}`;
const CODE_HASH = 'ab'.repeat(32);
const SANDBOX_HASH = 'cd'.repeat(32);

const alice = createKeyPair(SCHEME_SECP256K1);
const bob = createKeyPair(SCHEME_SECP256K1);
const ALICE = createUserAddress(alice);
const BOB = createUserAddress(bob);
const NOBODY = createUserAddress(createKeyPair(SCHEME_SECP256K1));
/** A signature envelope without a key and without a signature, for a stored block that is only looked up */
const NO_SIGNATURE: TransactionSignature = { keysource: 'key', publickey: [], scheme: SCHEME_SECP256K1, signature: [], signaturesource: 'signature' };

async function getJson(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Headers }> {
    const response = await fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json(), headers: response.headers };
}

async function postRaw(body: string): Promise<{ status: number; body: any }> {
    const response = await fetch(`${baseUrl}${PUBLIC_ROUTES.submit}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
}

function transfer(amount: string, sequence: number, chainId = ChainId()): TransferTransaction {
    return buildTransferTx({ chainId, version: Version(), from: ALICE, to: BOB, amount, asset: AssetId.SBRIT, sequence });
}

async function signedByAlice(amount: string, sequence: number, chainId = ChainId()): Promise<TransferTransaction> {
    return signTransaction(transfer(amount, sequence, chainId), [alice]);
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
    let contract = '';
    let tipHash = '';
    const txids: string[] = [];

    beforeAll(async () => {
        setupTests('public-routes', { corsOrigins: [WALLET_ORIGIN] });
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
            const tx = await signedByAlice('0.5', sequence);
            tipHash = await persistBlock(tx, blockCount);
            txids.push(computeTxId(tx));
        }

        contract = createContractAddress('dist/node/smart-contracts/test.js', alice, ChainId());
        await Store.put(NSkey.accountMeta(contract), encodeDeterministic(JSON.stringify({
            type: 'contract', cid: contract, filePath: 'dist/node/smart-contracts/test.js', deployer: ALICE, location: ContractLocation.FS,
            codeHash: 'old', sandboxHash: 'old',
            versions: [
                { version: 1, codeHash: 'old', sandboxHash: 'old', deployedAt: 1, deployer: ALICE, active: false },
                { version: 2, codeHash: CODE_HASH, sandboxHash: SANDBOX_HASH, deployedAt: 2, deployer: ALICE, active: true }
            ]
        })));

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

    it('answers balance and sequence for any valid address, 0 and 0 for one the chain has not seen', async () => {
        const known = await getJson(`/api/v1/accounts/${ALICE}`);
        expect(known.status).toBe(200);
        expect(known.body).toEqual({ address: ALICE, balance: '5', sequence: 2 });

        const unseen = await getJson(`/api/v1/accounts/${NOBODY}`);
        expect(unseen.status).toBe(200);
        expect(unseen.body).toEqual({ address: NOBODY, balance: '0', sequence: 0 });

        const invalid = await getJson('/api/v1/accounts/notanaddress');
        expect(invalid.status).toBe(400);
        expect(invalid.body.error).toBe('ERR_INVALID_ADDRESS');
    });

    it('has no address history route: the read mirror serves it', async () => {
        const history = await getJson(`/api/v1/accounts/${BOB}/transactions`);
        expect(history.status).toBe(404);
    });

    it('finds a transaction by its id and reports unknown and malformed ids', async () => {
        const found = await getJson(`/api/v1/transactions/${txids[0]}`);
        expect(found.status).toBe(200);
        expect(found.body).toMatchObject({ txid: txids[0], from: ALICE, to: BOB, blockCount: 2 });

        const unknown = await getJson(`/api/v1/transactions/${'0'.repeat(64)}`);
        expect(unknown.status).toBe(404);
        expect(unknown.body.error).toBe('ERR_KEY_NOT_FOUND');

        const malformed = await getJson('/api/v1/transactions/xyz');
        expect(malformed.status).toBe(400);
        expect(malformed.body.error).toBe('ERR_INVALID_TRANSACTION');
    });

    it('answers the active version of a contract and rejects unknown and user addresses', async () => {
        const found = await getJson(`/api/v1/contracts/${contract}`);
        expect(found.status).toBe(200);
        expect(found.body).toEqual({ cid: contract, codeHash: CODE_HASH, sandboxHash: SANDBOX_HASH, location: ContractLocation.FS });

        const unknown = await getJson(`/api/v1/contracts/${createContractAddress('dist/node/smart-contracts/other.js', bob, ChainId())}`);
        expect(unknown.status).toBe(404);
        expect(unknown.body.error).toBe('ERR_CONTRACT_NOT_FOUND');

        const user = await getJson(`/api/v1/contracts/${ALICE}`);
        expect(user.status).toBe(400);
        expect(user.body.error).toBe('ERR_INVALID_ADDRESS');
    });

    it('answers the CORS preflight for the configured wallet origin only', async () => {
        const allowed = await fetch(`${baseUrl}${PUBLIC_ROUTES.submit}`, { method: 'OPTIONS', headers: { Origin: WALLET_ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
        expect(allowed.status).toBe(204);
        expect(allowed.headers.get('access-control-allow-origin')).toBe(WALLET_ORIGIN);
        expect(allowed.headers.get('access-control-allow-methods')).toBe('GET, POST');

        const other = await fetch(`${baseUrl}${PUBLIC_ROUTES.submit}`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
        expect(other.headers.get('access-control-allow-origin')).toBeNull();

        const read = await getJson(PUBLIC_ROUTES.status, { Origin: WALLET_ORIGIN });
        expect(read.headers.get('access-control-allow-origin')).toBe(WALLET_ORIGIN);
    });

    it('rejects a tampered transaction, a wrong signer and a wrong chain before attestation', async () => {
        const tampered = { ...(await signedByAlice('1', 3)), amount: '2' };
        const tamperedResult = await postRaw(txToString(tampered as TransferTransaction));
        expect(tamperedResult.status).toBe(400);
        expect(tamperedResult.body.error).toBe('ERR_INVALID_SIGNATURE');

        const wrongSigner = transfer('1', 3);
        wrongSigner.signature = await getTxSignatures(wrongSigner, [bob]);
        const wrongSignerResult = await postRaw(txToString(wrongSigner));
        expect(wrongSignerResult.status).toBe(400);
        expect(wrongSignerResult.body.error).toBe('ERR_INVALID_TRANSACTION_ADDRESSOWNER');

        const wrongChain = await postRaw(txToString(await signedByAlice('1', 3, ChainId() + 1)));
        expect(wrongChain.status).toBe(400);
        expect(wrongChain.body.error).toBe('ERR_INVALID_TRANSACTION');
    });

    it('rejects a wrong sequence and an insufficient balance with the expected values in the answer', async () => {
        const wrongSequence = await postRaw(txToString(await signedByAlice('1', 7)));
        expect(wrongSequence.status).toBe(400);
        expect(wrongSequence.body.error).toBe('ERR_INVALID_SEQUENCE');
        expect(wrongSequence.body.details.expected).toBe(3);

        const tooMuch = await postRaw(txToString(await signedByAlice('5', 3)));
        expect(tooMuch.status).toBe(400);
        expect(tooMuch.body.error).toBe('ERR_INSUFFICIENT_BALANCE');
        expect(tooMuch.body.details.required).toBe(`5${SBRIT_FEE_AMOUNT.slice(1)}`);
    });

    it('rejects a wrong type, a body that is not an object and a non-canonical body', async () => {
        const good = await signedByAlice('1', 3);

        const wrongType = await postRaw(txToString({ ...good, type: 'CONTRACT' } as any));
        expect(wrongType.status).toBe(400);
        expect(wrongType.body.error).toBe('ERR_INVALID_TRANSACTION');

        const notObject = await postRaw('[1,2]');
        expect(notObject.status).toBe(400);
        expect(notObject.body.error).toBe('ERR_INVALID_TRANSACTION');

        const notCanonical = await postRaw(JSON.stringify(good));
        expect(notCanonical.status).toBe(400);
        expect(notCanonical.body.error).toBe('ERR_NONCANONICAL_JSON');
    });

    it('submits a valid transaction to the mempool and answers 202 pending when no response arrives in time', async () => {
        const result = await postRaw(txToString(await signedByAlice('1', 3)));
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

    it('the reads still answer', async () => {
        const status = await fetch(`${standbyUrl}${PUBLIC_ROUTES.status}`, { signal: AbortSignal.timeout(5000) });
        expect(status.status).toBe(200);
        const account = await fetch(`${standbyUrl}/api/v1/accounts/${NOBODY}`, { signal: AbortSignal.timeout(5000) });
        expect(account.status).toBe(200);
    });
});
