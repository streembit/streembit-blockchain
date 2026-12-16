// tests/unit/node/coordinator/pendingstore.test.ts
// Verifies the pending store of the genesis approval: id derivation, the bootstrap policy snapshot (signers and
// threshold), a contract call refused without the target contract's signer policy, the genesis approval only while the bootstrap is open, one open record per sender, signature
// verification against the stored bytes, the threshold with the approval sender's signature among them, the last
// place reserved for the sender, no signature after the threshold, concurrent uploads, expiry and status transitions.

import { describe, it, expect, beforeAll, afterAll } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../node/src/storage/index';
import { ContractCallTxCreator } from '../../../../node/src/core/transaction/txcreators/ContractCallTxCreator';
import { serializeForSigning, createKeyPair, encodePublicKey, samePublicKey, createUserAddress, createContractAddress, encodeDeterministicJSON, blake2b256, bytesToHex, hexToBytes, pendingTxId } from 'streembit-bc-sdk';
import { createPending, createPendingSigned, getPending, listPending, addSignature, isThresholdReached, isPendingExpired, collectedSignatures, markSubmitted, markStale, expireOverduePending, PENDING_MULTISIG_TTL_MS } from '../../../../node/src/coordinator/pendingstore';
import { NSkey, TxType, AssetId, ContractLocation, ContractFiles, SBRIT_FEE_AMOUNT, SCHEME_ED25519_MLDSA65, CHAIN_ID } from 'streembit-bc-types';
import type { BootstrapCallTx, BootstrapPolicy, ContractCallTransaction, TxSignParam, SignerPublicKey } from 'streembit-bc-types';

interface Signer {
    key: SignerPublicKey;
    pair: TxSignParam;
    address: string;
}

function makeSigner(): Signer {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    const key: SignerPublicKey = { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
    return { key, pair, address: createUserAddress(key) };
}

function signParam(s: Signer): TxSignParam {
    return s.pair;
}

const NOW = 1700000000000;
const an = makeSigner();
// v1 is the approval sender; four validators, threshold three
const v1 = makeSigner();
const v2 = makeSigner();
const v3 = makeSigner();
const v4 = makeSigner();
const outsider = makeSigner();
const AN_CONTRACT = createContractAddress(ContractFiles.ACCOUNTABLE_NODE, an.key);

const POLICY: BootstrapPolicy = {
    accountableNode: { nodeId: 'test-node', publicKey: an.key },
    validators: [
        { validatorId: 'v1', publicKey: v1.key },
        { validatorId: 'v2', publicKey: v2.key },
        { validatorId: 'v3', publicKey: v3.key },
        { validatorId: 'v4', publicKey: v4.key }
    ],
    approvalThreshold: 3,
    approvalSender: 'v1'
};

function approvalTx(from: string, sequence: number, timestamp: number = NOW, data: object = { nodeId: 'test-node' }): BootstrapCallTx {
    return {
        version: 1,
        chainId: CHAIN_ID.DEVNET_1,
        type: TxType.BOOTSTRAP_CALL,
        from,
        to: AN_CONTRACT,
        amount: '0',
        asset: AssetId.SBRIT,
        sequence,
        timestamp,
        salt: 'a1b2c3d4e5f60718a1b2c3d4e5f60718',
        fee: null,
        signature: [],
        data: encodeDeterministicJSON(data, { asHex: true }),
        method: 'approveApplication',
        codeHash: 'ab'.repeat(32),
        sandboxHash: 'cd'.repeat(32),
        cid: AN_CONTRACT,
        location: ContractLocation.FS
    } as BootstrapCallTx;
}

async function putPolicy(): Promise<void> {
    await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(POLICY)));
}

describe('Pending store of the genesis approval', () => {
    const creator = new ContractCallTxCreator();

    beforeAll(async () => {
        setupTests('pending-store');
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await putPolicy();
    });

    afterAll(() => {
        cleanupTestEnvironment('pending-store');
    });

    it('derives the id from the exact signing bytes', () => {
        const tx = approvalTx(v1.address, 1);
        const expected = bytesToHex(blake2b256(hexToBytes(serializeForSigning(tx))));
        expect(pendingTxId(tx)).toBe(expected);
        expect(pendingTxId(tx)).toHaveLength(64);
        expect(pendingTxId(approvalTx(v1.address, 1, NOW, { nodeId: 'other-node' }))).not.toBe(expected);
    });

    it('creates a record with the bootstrap policy snapshot and blocks a second open record for the same sender', async () => {
        const tx = approvalTx(v1.address, 1);
        const record = await createPending(tx, NOW);

        expect(record.id).toBe(pendingTxId(tx));
        expect(record.status).toBe('pending');
        expect(record.contract).toBe(AN_CONTRACT);
        expect(record.method).toBe('approveApplication');
        expect(record.thresholdM).toBe(3);
        expect(record.authorizedSigners).toEqual([v1.key, v2.key, v3.key, v4.key]);
        expect(record.signatures).toHaveLength(0);
        expect(record.expiresAt).toBe(NOW + PENDING_MULTISIG_TTL_MS);
        expect(isPendingExpired(record, NOW)).toBe(false);
        expect(await getPending(record.id)).toEqual(record);

        await expect(createPending(approvalTx(v1.address, 2), NOW)).rejects.toThrow('already has an open pending multisig transaction');
    });

    it('allows a different sender to open a record at the same time', async () => {
        const record = await createPending(approvalTx(v2.address, 1), NOW);
        expect(record.unsignedTx.from).toBe(v2.address);
        const pending = await listPending('pending');
        expect(pending.map(r => r.unsignedTx.from).sort()).toEqual([v1.address, v2.address].sort());
    });

    it('refuses a contract call to a contract without a signer policy, and collects the genesis approval only while the bootstrap is open and only inside the validity window', async () => {
        const call = { ...approvalTx(v3.address, 1), type: TxType.CONTRACT_CALL, fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT } } as ContractCallTransaction;
        await expect(createPending(call, NOW)).rejects.toThrow('has no multisig policy');
        await expect(createPending(approvalTx(v3.address, 1, NOW - PENDING_MULTISIG_TTL_MS), NOW)).rejects.toThrow('outside the validity window');

        await Store.del(NSkey.bootstrapPolicy());
        await expect(createPending(approvalTx(v3.address, 1), NOW)).rejects.toThrow('No bootstrap policy is recorded');
        await putPolicy();

        await Store.put(NSkey.bootstrapCompletion(), Buffer.from(JSON.stringify({ completedAt: NOW })));
        await expect(createPending(approvalTx(v3.address, 1), NOW)).rejects.toThrow('The bootstrap is complete');
        await Store.del(NSkey.bootstrapCompletion());
    });

    it('accepts valid signatures, refuses unauthorised, duplicate and tampered ones, keeps the last place for the sender and reaches the threshold with it', async () => {
        const tx = approvalTx(v1.address, 1);
        const id = pendingTxId(tx);

        const [sig2] = await creator.getRawTxSignatures(tx, [signParam(v2)]);
        let record = await addSignature(id, sig2, NOW + 1000);
        expect(record.signatures).toHaveLength(1);
        expect(samePublicKey(record.signatures[0], v2.key)).toBe(true);
        expect(record.signatures[0].receivedAt).toBe(NOW + 1000);

        const [sigOutsider] = await creator.getRawTxSignatures(tx, [signParam(outsider)]);
        await expect(addSignature(id, sigOutsider, NOW + 2000)).rejects.toThrow('not an authorised signer');
        await expect(addSignature(id, sig2, NOW + 2000)).rejects.toThrow('already signed');
        const [sigTampered] = await creator.getRawTxSignatures(approvalTx(v1.address, 1, NOW, { nodeId: 'other-node' }), [signParam(v3)]);
        await expect(addSignature(id, sigTampered, NOW + 2000)).rejects.toThrow('does not verify');

        // Two of three without the sender: the third place is the sender's
        const [sig3] = await creator.getRawTxSignatures(tx, [signParam(v3)]);
        record = await addSignature(id, sig3, NOW + 3000);
        expect(isThresholdReached(record)).toBe(false);
        const [sig4] = await creator.getRawTxSignatures(tx, [signParam(v4)]);
        await expect(addSignature(id, sig4, NOW + 3000)).rejects.toThrow('reserved for the approval sender');

        const [sig1] = await creator.getRawTxSignatures(tx, [signParam(v1)]);
        record = await addSignature(id, sig1, NOW + 4000);
        expect(record.signatures).toHaveLength(3);
        expect(isThresholdReached(record)).toBe(true);

        // No signature after the threshold: a submission carries exactly thresholdM signatures
        await expect(addSignature(id, sig4, NOW + 5000)).rejects.toThrow('already holds its 3 required signatures');

        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(record.unsignedTx, collectedSignatures(record));
        expect(serializeForSigning(signedTx)).toBe(serializeForSigning(tx));
        // The compact envelopes of a transaction are in ascending order of their signer's address, whatever the order of collection
        expect(signedTx.signature.map(s => s.publickey[0])).toEqual([v2.address, v3.address, v1.address].sort());
        expect(Object.keys(detached.publicKeys).sort()).toEqual([v2.address, v3.address, v1.address].sort());
    });

    it('the threshold requires the sender\'s signature, not only the count', async () => {
        const record = (await getPending(pendingTxId(approvalTx(v1.address, 1))))!;
        const withoutSender = { ...record, signatures: record.signatures.filter(s => !samePublicKey(s, v1.key)).concat([{ ...v4.key, signature: ['FF'], signaturesource: 'signature', receivedAt: NOW }]) };
        expect(withoutSender.signatures).toHaveLength(3);
        expect(isThresholdReached(withoutSender)).toBe(false);
    });

    it('marks a record submitted and releases the sender slot', async () => {
        const id = pendingTxId(approvalTx(v1.address, 1));
        const record = await markSubmitted(id, 'f'.repeat(64));
        expect(record.status).toBe('submitted');
        expect(record.submittedTxId).toBe('f'.repeat(64));

        await expect(addSignature(id, { ...v4.key, signature: ['FF'], signaturesource: 'signature' }, NOW + 6000)).rejects.toThrow('is submitted');
        await expect(markStale(id)).rejects.toThrow('already submitted');

        const next = await createPending(approvalTx(v1.address, 2), NOW + 6000);
        expect(next.status).toBe('pending');
    });

    it('concurrent uploads keep every signature', async () => {
        const tx = approvalTx(v1.address, 2);
        const id = pendingTxId(tx);
        const sigs = await Promise.all([v2, v3, v1].map(async s => (await creator.getRawTxSignatures(tx, [signParam(s)]))[0]));

        const results = await Promise.all(sigs.map(sig => addSignature(id, sig, NOW + 7000)));
        expect(results.map(r => r.signatures.length).sort()).toEqual([1, 2, 3]);
        const record = (await getPending(id))!;
        expect(record.signatures.map(s => s.publickey.join(',')).sort()).toEqual([v1.key, v2.key, v3.key].map(k => k.publickey.join(',')).sort());
        expect(isThresholdReached(record)).toBe(true);
        await markSubmitted(id, 'e'.repeat(64));
    });

    it('rejects a late signature, marks the record expired and frees the sender', async () => {
        const tx = approvalTx(v1.address, 3, NOW + 8000);
        await createPending(tx, NOW + 8000);
        const id = pendingTxId(tx);
        const late = NOW + 8000 + PENDING_MULTISIG_TTL_MS;

        const [sig2] = await creator.getRawTxSignatures(tx, [signParam(v2)]);
        await expect(addSignature(id, sig2, late)).rejects.toThrow('expired');
        expect((await getPending(id))?.status).toBe('expired');

        const replacement = await createPending(approvalTx(v1.address, 3, late), late);
        expect(replacement.status).toBe('pending');
        expect(replacement.id).not.toBe(id);
    });

    it('lists records by status and marks a record stale', async () => {
        const statuses = (await listPending()).map(r => r.status);
        expect(statuses).toContain('submitted');
        expect(statuses).toContain('expired');
        expect(statuses).toContain('pending');

        const v2Record = (await listPending('pending')).find(r => r.unsignedTx.from === v2.address);
        expect(v2Record).toBeDefined();
        const stale = await markStale(v2Record!.id);
        expect(stale.status).toBe('stale');
        expect(await Store.get(NSkey.multisigSender(v2.address))).toBeUndefined();
    });

    it('expires overdue pending records in bulk and leaves current ones alone', async () => {
        const now = NOW + 8000 + PENDING_MULTISIG_TTL_MS;
        const current = await createPending(approvalTx(v3.address, 1, now), now);
        const replacementId = pendingTxId(approvalTx(v1.address, 3, now));
        expect((await getPending(replacementId))?.status).toBe('pending');

        expect(await expireOverduePending(now + PENDING_MULTISIG_TTL_MS - 1)).toEqual([]);
        const expiredLater = await expireOverduePending(now + PENDING_MULTISIG_TTL_MS);
        expect(expiredLater.sort()).toEqual([current.id, replacementId].sort());
        expect(await listPending('pending')).toHaveLength(0);
    });

    it('parks a key change of an Accountable Node with the node sending key and the ACTIVE validators as signers, and refuses it when it needs more signatures than a transaction may carry', async () => {
        const now = NOW + 10 * PENDING_MULTISIG_TTL_MS;
        const keyChange = (from: string, method: string, data: object): ContractCallTransaction => ({ ...approvalTx(from, 1, now, data), type: TxType.CONTRACT_CALL, method, fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT } }) as ContractCallTransaction;
        const params = { nodeId: 'test-node', publicKey: encodePublicKey(outsider.key) };

        // The Accountable Node contract by its registry name, the node with one registered key, two ACTIVE validators and one that is not
        await Store.put(NSkey.contractByName('accountable_node_v1'), Buffer.from(AN_CONTRACT));
        await Store.put(NSkey.accountableNodeData('test-node'), Buffer.from(JSON.stringify({ nodeId: 'test-node', status: 'active', publicKeys: [an.key], deposit: { amount: '0', depositFrom: an.address } })));
        await Store.put(NSkey.validatorList(), Buffer.from(JSON.stringify(['v1', 'v2', 'v3'])));
        await Store.put(NSkey.validatorData('v1'), Buffer.from(JSON.stringify({ vid: 'v1', publicKeys: [v1.key], status: 'ACTIVE' })));
        await Store.put(NSkey.validatorData('v2'), Buffer.from(JSON.stringify({ vid: 'v2', publicKeys: [v2.key], status: 'ACTIVE' })));
        await Store.put(NSkey.validatorData('v3'), Buffer.from(JSON.stringify({ vid: 'v3', publicKeys: [v3.key], status: 'APPROVAL_REQUESTED' })));

        // The policy of this file asks for three validator signatures: with the sender's that is four, above the limit
        await expect(createPending(keyChange(an.address, 'addKey', params), now)).rejects.toThrow('above the 3 a transaction may carry');

        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify({ ...POLICY, approvalThreshold: 2 })));
        try {
            // A sender that is no registered key of the node, and a call that is not a key change
            await expect(createPending(keyChange(outsider.address, 'addKey', params), now)).rejects.toThrow('is not the address of a registered key of Accountable Node test-node');
            await expect(createPending(keyChange(an.address, 'deposit', params), now)).rejects.toThrow('has no multisig policy');

            const tx = keyChange(an.address, 'removeKey', params);
            const record = await createPending(tx, now);
            expect(record.method).toBe('removeKey');
            expect(record.thresholdM).toBe(3);
            expect(record.authorizedSigners).toEqual([an.key, v1.key, v2.key]);

            // Two validators sign, then the node: the threshold is reached with the sender's signature
            const [sig1] = await creator.getRawTxSignatures(tx, [signParam(v1)]);
            const [sig2] = await creator.getRawTxSignatures(tx, [signParam(v2)]);
            const [sigNode] = await creator.getRawTxSignatures(tx, [signParam(an)]);
            await addSignature(record.id, sig1, now + 1000);
            expect(isThresholdReached(await addSignature(record.id, sig2, now + 2000))).toBe(false);
            expect(isThresholdReached(await addSignature(record.id, sigNode, now + 3000))).toBe(true);
            await markSubmitted(record.id, 'd'.repeat(64));

            // The public form: the request arrives with its sender's signature and is parked with it
            const later = now + 5000;
            const signedTx = { ...keyChange(an.address, 'addKey', params), timestamp: later };
            const [senderSig] = await creator.getRawTxSignatures(signedTx, [signParam(an)]);
            const [validatorSig] = await creator.getRawTxSignatures(signedTx, [signParam(v1)]);
            const [otherBytes] = await creator.getRawTxSignatures(keyChange(an.address, 'removeKey', params), [signParam(an)]);
            await expect(createPendingSigned(signedTx, validatorSig, later)).rejects.toThrow('must carry the signature of its sender');
            await expect(createPendingSigned(signedTx, otherBytes, later)).rejects.toThrow('does not verify');
            expect(await getPending(pendingTxId(signedTx))).toBeNull();

            const parked = await createPendingSigned(signedTx, senderSig, later);
            expect(parked.signatures).toEqual([{ ...an.key, signature: senderSig.signature, signaturesource: senderSig.signaturesource, receivedAt: later }]);
            expect(isThresholdReached(parked)).toBe(false);
            await expect(addSignature(parked.id, senderSig, later + 1000)).rejects.toThrow('already signed');

            // The list by signer key: a validator of the record finds it, a key that is no signer does not
            expect((await listPending('pending', v2.key)).map(r => r.id)).toEqual([parked.id]);
            expect(await listPending('pending', outsider.key)).toHaveLength(0);

            // With the sender's signature in place, two validators complete the threshold
            await addSignature(parked.id, validatorSig, later + 2000);
            const [validatorSig2] = await creator.getRawTxSignatures(signedTx, [signParam(v2)]);
            expect(isThresholdReached(await addSignature(parked.id, validatorSig2, later + 3000))).toBe(true);
        } finally {
            await putPolicy();
        }
    });
});
