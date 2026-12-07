// tests/unit/node/consensus/validators/Validator.test.ts
// Verifies the set attestation: signSet signs the set number, the parent hash and the ordered verdicts so that
// verifySetAttestation accepts it; a changed verdict, parent, set number or key is refused; validateSet runs
// the pass on this node's state and returns one verdict per transaction in set order, signed.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { computeSetAttestationHash, verifySetAttestation } from '../../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { createKeyPair, createUserAddress, buildTransferTx, computeTxId, verify, signTransaction, samePublicKey, encodeDeterministic } from 'streembit-bc-sdk';
import { AssetId, NSkey, SCHEME_SECP256K1 } from 'streembit-bc-types';
import type { SetVerdict, Transaction } from 'streembit-bc-types';

const PARENT = 'cd'.repeat(32);
const senderKeys = createKeyPair(SCHEME_SECP256K1);
const SENDER = createUserAddress(senderKeys);
const RECEIVER = createUserAddress(createKeyPair(SCHEME_SECP256K1));

/** The Base32 text with its first character changed: still Base32, another value */
function changed(text: string): string {
    return (text[0] === 'A' ? 'B' : 'A') + text.slice(1);
}

async function tx(sequence: number, amount: string = '2'): Promise<Transaction> {
    const unsigned = buildTransferTx({ chainId: ChainId(), version: Version(), from: SENDER, to: RECEIVER, amount, asset: AssetId.SBRIT, sequence, timestamp: 1760700000000 + sequence });
    return signTransaction(unsigned, [senderKeys]);
}

describe('Validator - set attestation', () => {
    const keys = createKeyPair(SCHEME_SECP256K1);
    const validator = new Validator('validator1', keys);
    const verdicts: SetVerdict[] = [{ txid: 'aa'.repeat(32), valid: true }, { txid: 'bb'.repeat(32), valid: false }];

    beforeAll(() => {
        setupTests('validator-attestation');
    });

    afterAll(() => {
        cleanupTestEnvironment('validator-attestation');
    });

    it('signSet names the validator and signs the set number, the parent hash and the verdicts', async () => {
        const attestation = await validator.signSet(7, PARENT, verdicts);

        expect(attestation.setNumber).toBe(7);
        expect(attestation.parentHash).toBe(PARENT);
        expect(attestation.validatorId).toBe('validator1');
        expect(samePublicKey(attestation, keys)).toBe(true);
        expect(attestation.verdicts).toEqual(verdicts);
        expect(verify(computeSetAttestationHash(7, PARENT, verdicts), { ...{ keysource: keys.keysource, publickey: keys.publickey, scheme: keys.scheme }, signature: attestation.signature, signaturesource: attestation.signaturesource })).toBe(true);
        expect(verifySetAttestation(attestation)).toBe(true);
    });

    it('verifySetAttestation refuses a changed verdict, parent, set number, signature or key', async () => {
        const attestation = await validator.signSet(7, PARENT, verdicts);
        const other = createKeyPair(SCHEME_SECP256K1);

        expect(verifySetAttestation({ ...attestation, verdicts: [{ ...verdicts[0], valid: false }, verdicts[1]] })).toBe(false);
        expect(verifySetAttestation({ ...attestation, verdicts: [verdicts[1], verdicts[0]] })).toBe(false);
        expect(verifySetAttestation({ ...attestation, parentHash: 'ef'.repeat(32) })).toBe(false);
        expect(verifySetAttestation({ ...attestation, setNumber: 8 })).toBe(false);
        expect(verifySetAttestation({ ...attestation, signature: [changed(attestation.signature[0])] })).toBe(false);
        expect(verifySetAttestation({ ...attestation, publickey: other.publickey })).toBe(false);
        expect(verifySetAttestation({ ...attestation, publickey: ['AI'] })).toBe(false);
        expect(verifySetAttestation({ ...attestation, signature: [] })).toBe(false);
    });

    it('validateSet runs the pass on this node\'s state: one verdict per transaction in set order, each seeing the earlier ones, signed', async () => {
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        // The creator is an admitted Accountable Node with a deposit covering the transfers (D >= 2 x TV)
        await Store.put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', deposit: { amount: '1000000', depositFrom: '' } })));
        await Store.put(NSkey.genesisTimestamp(), encodeDeterministic('1760000000000'));
        await Store.put(NSkey.accountBalance(SENDER, AssetId.SBRIT), encodeDeterministic('10'));

        // The second transfer exceeds the balance; the third carries the sequence the first one set, so it is
        // valid only because the pass applied the first one before checking it
        const set = [await tx(1), await tx(2, '20'), await tx(2)];

        const { attestation, reasons } = await validator.checkSet(3, PARENT, set, 'creator');

        expect(attestation.setNumber).toBe(3);
        expect(attestation.verdicts).toEqual([
            { txid: computeTxId(set[0]), valid: true },
            { txid: computeTxId(set[1]), valid: false },
            { txid: computeTxId(set[2]), valid: true }
        ]);
        expect(verifySetAttestation(attestation)).toBe(true);
        // The reason of the invalid transaction travels unsigned next to the attestation, for the creator's alarm
        expect(Object.keys(reasons)).toEqual([computeTxId(set[1])]);
        expect(reasons[computeTxId(set[1])]).toContain('Insufficient balance');
        expect(await validator.validateSet(3, PARENT, set, 'creator')).toMatchObject({ setNumber: 3, validatorId: 'validator1' });

        // The check is read-only: the node's state is untouched
        expect(Buffer.from((await Store.get(NSkey.accountBalance(SENDER, AssetId.SBRIT)))!).toString()).toBe('10');
        expect(await Store.get(NSkey.accountSequence(SENDER))).toBe(undefined);
    });

    it('refuses to sign without the secret of the key', async () => {
        const unsigned = new Validator('validator2', { ...keys, keysecret: '' });
        await expect(unsigned.signSet(1, PARENT, verdicts)).rejects.toThrow('no secret of the key');
    });
});
