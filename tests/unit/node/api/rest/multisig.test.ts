// tests/unit/node/api/rest/multisig.test.ts
// Verifies the node's multisig routes for a contract that records its own signer policy.
// Public routes: a request parked only with its sender's signature, the list by signer key, the fetch by id, the
// signature upload, the submission when the threshold is reached, a stale record and the submit retry.
// Peer routes: the list over the signed peer protocol, rejection of a tampered body, an unknown peer and a peer
// without the role, and the refusal of the peer routes once the bootstrap is complete.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { buildExternalServer } from '../../../../../node/src/api/rest/external';
import { initCluster, joinCluster } from '../../../../../node/src/common/services/cluster';
import { listPendingAt } from '../../../../../node/src/api/rest/service/MultisigClient';
import { MULTISIG_ROUTES } from '../../../../../node/src/api/rest/routes/multisig';
import { createSignedRequestHeaders } from '../../../../../node/src/api/rest/auth/peer-auth';
import { ContractCallTxCreator } from '../../../../../node/src/core/transaction/txcreators/ContractCallTxCreator';
import { ContractCallTxValidator } from '../../../../../node/src/core/transaction/validators/ContractCallTxValidator';
import { isThresholdReached, collectedSignatures } from '../../../../../node/src/coordinator/pendingstore';
import { initRegistry, getCurrentNodeIdentity, getCurrentNodeKey } from '../../../../../node/src/common/services/registry';
import { createKeyPair, encodePublicKey } from 'streembit-bc-sdk';
import { createUserAddress, createContractAddress, resolveTransaction } from 'streembit-bc-sdk';
import { encodeDeterministic, encodeDeterministicJSON } from 'streembit-bc-sdk';
import { NSkey, ContractLocation, SCHEME_ED25519_MLDSA65, TxType } from 'streembit-bc-types';
import type { ContractCallTransaction, TxSignParam, SignerPublicKey, NodeIdentity, PendingMultisigTx, TransactionSignature, MultisigCreateRequest, MultisigSignatureUpload, MultisigSubmission } from 'streembit-bc-types';
import type { FastifyInstance } from 'fastify';

const PORT = 19977;
const ROLE_TEST_PORT = 19978;
let baseUrl = `http://127.0.0.1:${PORT}`;
const SELF = 'test-node';
const CODE_HASH = 'ab'.repeat(32);
const SANDBOX_HASH = 'cd'.repeat(32);

/** The answer of a public route: the HTTP status, the parsed body fields a test reads and the raw text */
interface PublicAnswer {
    status: number;
    text: string;
    record?: PendingMultisigTx;
    records?: PendingMultisigTx[];
    submission?: MultisigSubmission;
}

function makeSigner(): TxSignParam {
    return createKeyPair(SCHEME_ED25519_MLDSA65);
}

/** The public key of a pair, alone */
function publicKeyOf(pair: TxSignParam): SignerPublicKey {
    return { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
}

/** A contract that records its own signer policy: the given signers, threshold two */
async function seedContract(contract: string, signers: SignerPublicKey[], from: string): Promise<void> {
    await Store.put(NSkey.genesisTimestamp(), encodeDeterministic((Date.now() - 60_000).toString()));
    await Store.put(NSkey.accountMeta(contract), encodeDeterministic(JSON.stringify({
        type: 'contract', cid: contract, codeHash: CODE_HASH, sandboxHash: SANDBOX_HASH, location: ContractLocation.FS, version: 1
    })));
    await Store.put(NSkey.contractState(contract, 'policy/authorizedSigners'), encodeDeterministic(JSON.stringify(signers)));
    await Store.put(NSkey.contractState(contract, 'policy/thresholdM'), encodeDeterministic('2'));
    await Store.put(NSkey.accountSequence(from), encodeDeterministic('0'));
}

async function rawPost(path: string, signedBody: object, sentBody?: string, nodeIdOverride?: string): Promise<Response> {
    const canonical = encodeDeterministicJSON(signedBody, { asString: true });
    const headers = await createSignedRequestHeaders('POST', path, canonical);
    if (nodeIdOverride) {
        headers['x-sb-nodeid'] = nodeIdOverride;
    }
    return fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: sentBody ?? canonical, signal: AbortSignal.timeout(5000) });
}

/** A request to a public route, without any peer header; the body is canonical JSON, as the node requires */
async function publicCall(method: 'GET' | 'POST', path: string, body?: MultisigCreateRequest | MultisigSignatureUpload | Record<string, never>): Promise<PublicAnswer> {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : encodeDeterministicJSON(body, { asString: true }),
        signal: AbortSignal.timeout(15000)
    });
    const text = await response.text();
    const parsed = JSON.parse(text) as { record?: PendingMultisigTx; records?: PendingMultisigTx[]; submission?: MultisigSubmission };
    return { status: response.status, text, record: parsed.record, records: parsed.records, submission: parsed.submission };
}

describe('Multisig routes', () => {
    let server: FastifyInstance | null = null;
    let contract = '';
    let senderAddress = '';
    let identity: NodeIdentity;
    // The sender is this node's identity key; two more signers of the contract's policy
    let sender: TxSignParam;
    const signer2 = makeSigner();
    const signer3 = makeSigner();
    const outsider = makeSigner();
    let unsignedTx: ContractCallTransaction;
    let recordId = '';
    const creator = new ContractCallTxCreator();

    /** The unsigned multisig call of a sender to the contract's transfer, built from state */
    function unsignedCall(from: string, data: unknown): Promise<ContractCallTransaction> {
        return creator.createUnsignedTx({ type: TxType.CONTRACT_CALL, from, to: contract, amount: '0', asset: 'SBRIT', method: 'transfer', data });
    }

    async function signatureOf(tx: ContractCallTransaction, signer: TxSignParam): Promise<TransactionSignature> {
        const [signature] = await creator.getRawTxSignatures(tx, [signer]);
        return signature;
    }

    beforeAll(async () => {
        // First pass: learn the generated identity key, then re-initialise the same suite config (keys are kept)
        // with this node configured as its own peer carrying the creator role
        setupTests('multisig-routes');
        await initRegistry();
        identity = await getCurrentNodeIdentity();
        initTestConfig('multisig-routes', {
            peers: [{ nodeId: SELF, name: 'Signer and Accountable Node', roles: ['creator'], baseUrl, publicKey: encodePublicKey(identity.publicKey) }]
        });
        await initRegistry();
        // The multisig write routes ask the cluster service whether this machine is the active one
        await initCluster();
        await joinCluster();
        identity = await getCurrentNodeIdentity();
        sender = await getCurrentNodeKey();

        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);

        senderAddress = createUserAddress(identity.publicKey);
        contract = createContractAddress('dist/node/smart-contracts/test/multisig_test_contract.js', identity.publicKey);
        await seedContract(contract, [publicKeyOf(sender), publicKeyOf(signer2), publicKeyOf(signer3)], senderAddress);

        server = buildExternalServer();
        await server.listen({ port: PORT, host: '127.0.0.1' });
    });

    afterAll(async () => {
        if (server) {
            await server.close();
            server = null;
        }
        cleanupTestEnvironment('multisig-routes');
    });

    it('refuses a request without the signature of its sender', async () => {
        unsignedTx = await unsignedCall(senderAddress, { to: senderAddress, amount: '1' });

        // Signed by another authorised signer, not the sender
        const notSender = await publicCall('POST', '/api/v1/multisig', { unsignedTx, signature: await signatureOf(unsignedTx, signer2) });
        expect(notSender.status).toBeGreaterThanOrEqual(400);
        expect(notSender.text).toContain('must carry the signature of its sender');

        // The sender's key, but a signature over another transaction
        const otherTx = await unsignedCall(senderAddress, { to: senderAddress, amount: '7' });
        const wrongBytes = await publicCall('POST', '/api/v1/multisig', { unsignedTx, signature: await signatureOf(otherTx, sender) });
        expect(wrongBytes.status).toBeGreaterThanOrEqual(400);
        expect(wrongBytes.text).toContain('does not verify');

        // Nothing was parked: the sender's slot is free
        const listed = await publicCall('GET', `/api/v1/multisig?signer=${encodePublicKey(sender)}`);
        expect(listed.records).toHaveLength(0);
    });

    it('parks a request that carries its sender signature', async () => {
        const created = await publicCall('POST', '/api/v1/multisig', { unsignedTx, signature: await signatureOf(unsignedTx, sender) });
        expect(created.status).toBe(200);
        const record = created.record!;
        recordId = record.id;

        expect(record.status).toBe('pending');
        expect(record.contract).toBe(contract);
        expect(record.thresholdM).toBe(2);
        expect(record.authorizedSigners).toEqual([publicKeyOf(sender), publicKeyOf(signer2), publicKeyOf(signer3)]);
        expect(record.signatures.map(s => s.publickey)).toEqual([sender.publickey]);
        expect(record.unsignedTx.from).toBe(senderAddress);
        expect(created.submission).toBeUndefined();

        // The sender has one open record
        const again = await unsignedCall(senderAddress, { to: senderAddress, amount: '8' });
        const second = await publicCall('POST', '/api/v1/multisig', { unsignedTx: again, signature: await signatureOf(again, sender) });
        expect(second.text).toContain('already has an open pending multisig transaction');
    });

    it('lists the records of a signer key and fetches one by id', async () => {
        const forSigner = await publicCall('GET', `/api/v1/multisig?signer=${encodePublicKey(signer2)}&status=pending`);
        expect(forSigner.status).toBe(200);
        expect(forSigner.records!.map(r => r.id)).toEqual([recordId]);

        const forOutsider = await publicCall('GET', `/api/v1/multisig?signer=${encodePublicKey(outsider)}`);
        expect(forOutsider.records).toHaveLength(0);

        expect((await publicCall('GET', '/api/v1/multisig')).text).toContain('signer must be a public key string');
        expect((await publicCall('GET', `/api/v1/multisig?signer=${encodePublicKey(signer2)}&status=open`)).text).toContain('Invalid status filter');

        const fetched = await publicCall('GET', `/api/v1/multisig/${recordId}`);
        expect(fetched.record!.id).toBe(recordId);
        expect(fetched.record!.method).toBe('transfer');

        expect((await publicCall('GET', `/api/v1/multisig/${'f'.repeat(64)}`)).status).toBe(404);
        expect((await publicCall('GET', '/api/v1/multisig/not-an-id')).text).toContain('Invalid pending multisig transaction id');
    });

    it('rejects a signature from a key that is not an authorised signer', async () => {
        const bad = await publicCall('POST', `/api/v1/multisig/${recordId}/signatures`, { signature: await signatureOf(unsignedTx, outsider) });
        expect(bad.status).toBeGreaterThanOrEqual(400);
        expect(bad.text).toContain('not an authorised signer');
    });

    it('the second signature reaches the threshold, is submitted, and the assembled transaction passes the validator', async () => {
        // The co-signer's signature reaches the threshold: the node submits to the mempool at once.
        // No mempool or engine runs in this test, so the wait for the response ends with the timeout: the
        // transaction is reported as still pending in the pool and the record is marked submitted.
        const result = await publicCall('POST', `/api/v1/multisig/${recordId}/signatures`, { signature: await signatureOf(unsignedTx, signer2) });
        const complete = result.record!;
        expect(complete.signatures).toHaveLength(2);
        expect(isThresholdReached(complete)).toBe(true);
        expect(complete.status).toBe('submitted');
        expect(result.submission?.status).toBe('submitted');
        expect(result.submission?.txId).toHaveLength(64);
        expect(result.submission?.response).toBe('pending');

        // The assembled transaction carries both signatures, the sender's among them, so ownership holds
        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(complete.unsignedTx, collectedSignatures(complete));
        expect(signedTx.signature.map(s => s.publickey[0])).toEqual([senderAddress, createUserAddress(signer2)].sort());
        expect(await new ContractCallTxValidator().validateTx(resolveTransaction(signedTx, detached))).toBe(true);

        // A submitted record takes no more signatures and is not submitted again
        const late = await publicCall('POST', `/api/v1/multisig/${recordId}/signatures`, { signature: await signatureOf(unsignedTx, signer3) });
        expect(late.text).toContain('signatures are no longer accepted');
    });

    it('refuses to submit below the threshold and marks a record stale when the sender sequence moved', async () => {
        // A second record for another sender, with the sender's signature only
        const secondSender = createUserAddress(signer3);
        await Store.put(NSkey.accountSequence(secondSender), encodeDeterministic('0'));
        const secondTx = await unsignedCall(secondSender, { to: senderAddress, amount: '2' });
        const second = await publicCall('POST', '/api/v1/multisig', { unsignedTx: secondTx, signature: await signatureOf(secondTx, signer3) });
        const belowThreshold = await publicCall('POST', `/api/v1/multisig/${second.record!.id}/submit`, {});
        expect(belowThreshold.text).toContain('1 of 2 required signatures');

        // Automatic submission on the last signature detects a moved sequence
        const thirdTx = await unsignedCall(senderAddress, { to: senderAddress, amount: '3' });
        const third = await publicCall('POST', '/api/v1/multisig', { unsignedTx: thirdTx, signature: await signatureOf(thirdTx, sender) });
        await Store.put(NSkey.accountSequence(senderAddress), encodeDeterministic('9'));
        const auto = await publicCall('POST', `/api/v1/multisig/${third.record!.id}/signatures`, { signature: await signatureOf(thirdTx, signer2) });
        expect(auto.record!.status).toBe('stale');
        expect(auto.submission?.status).toBe('stale');
        expect(auto.submission?.reason).toContain('sequence moved');

        // The stale record is out of the pending list and cannot be submitted
        const pending = await publicCall('GET', `/api/v1/multisig?signer=${encodePublicKey(signer2)}&status=pending`);
        expect(pending.records!.map(r => r.id)).not.toContain(third.record!.id);
        expect((await publicCall('POST', `/api/v1/multisig/${third.record!.id}/submit`, {})).text).toContain('is stale');
    });

    it('lists the records over the signed peer route while the bootstrap is open', async () => {
        const pending = await listPendingAt(SELF, 'pending');
        expect(pending.length).toBeGreaterThan(0);
        expect((await listPendingAt(SELF, 'submitted')).map(r => r.id)).toContain(recordId);
    });

    it('rejects a peer request whose body differs from the signed body', async () => {
        const sentBody = encodeDeterministicJSON({ status: 'submitted' }, { asString: true });
        const response = await rawPost(MULTISIG_ROUTES.list, { status: 'pending' }, sentBody);
        expect(response.status).toBe(401);
    });

    it('rejects a peer request from a node that is not a configured peer', async () => {
        const response = await rawPost(MULTISIG_ROUTES.list, {}, undefined, 'ghost-node');
        expect(response.status).toBe(401);
    });

    it('refuses the peer routes once the bootstrap is complete, while the public routes stay open', async () => {
        await Store.put(NSkey.bootstrapCompletion(), Buffer.from(JSON.stringify({ completedAt: Date.now() })));
        try {
            await expect(listPendingAt(SELF, 'pending')).rejects.toThrow('The bootstrap is complete');
            const response = await rawPost(MULTISIG_ROUTES.signature, { id: recordId, signature: await signatureOf(unsignedTx, signer3) });
            expect(response.status).toBe(403);

            expect((await publicCall('GET', `/api/v1/multisig/${recordId}`)).status).toBe(200);
        } finally {
            await Store.del(NSkey.bootstrapCompletion());
        }
    });

    it('rejects a configured peer without the creator or validator role', async () => {
        // Reconfigure this node's peer entry with the public role only (same keys) and start a second server on another port
        await server!.close();
        baseUrl = `http://127.0.0.1:${ROLE_TEST_PORT}`;
        initTestConfig('multisig-routes', {
            peers: [{ nodeId: SELF, name: 'Public only', roles: ['public'], baseUrl, publicKey: encodePublicKey(identity.publicKey) }]
        });
        await initRegistry();
        server = buildExternalServer();
        await server.listen({ port: ROLE_TEST_PORT, host: '127.0.0.1' });

        const response = await rawPost(MULTISIG_ROUTES.list, {});
        expect(response.status).toBe(403);
    });
});
