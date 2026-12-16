// tests/unit/node/consensus/validators/Validator.test.ts
// Verifies the set attestation: signSet signs the set number, the parent hash and the ordered verdicts and gives the
// attestation in its compact form with the validator's key and signatures beside it, so that verifySetAttestation
// accepts it; a changed verdict, parent, set number, key or signature is refused; checkSet runs the pass on this
// node's state and returns one verdict per transaction in set order, signed.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { testSet } from '../../../../setup/blocks';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { computeSetAttestationHash, verifySetAttestation } from '../../../../../node/src/core/block/Block';
import { createKeyPair, createUserAddress, buildTransferTx, verify, signTransaction, signatureHash, encodeDeterministic } from 'streembit-bc-sdk';
import { AssetId, NSkey, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { SetVerdict, TransactionSubmission } from 'streembit-bc-types';

const PARENT = 'cd'.repeat(32);
const senderKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
const SENDER = createUserAddress(senderKeys);
const RECEIVER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

/** The Base32 text with its first character changed: still Base32, another value */
function changed(text: string): string {
    return (text[0] === 'A' ? 'B' : 'A') + text.slice(1);
}

async function tx(sequence: number, amount: string = '2'): Promise<TransactionSubmission> {
    const unsigned = buildTransferTx({ from: SENDER, to: RECEIVER, amount, asset: AssetId.SBRIT, sequence, timestamp: 1760700000000 + sequence });
    return signTransaction(unsigned, [senderKeys]);
}

describe('Validator - set attestation', () => {
    const keys = createKeyPair(SCHEME_ED25519_MLDSA65);
    const validator = new Validator('validator1', keys);
    const verdicts: SetVerdict[] = [{ txid: 'aa'.repeat(32), valid: true }, { txid: 'bb'.repeat(32), valid: false }];

    beforeAll(() => {
        setupTests('validator-attestation');
    });

    afterAll(() => {
        cleanupTestEnvironment('validator-attestation');
    });

    it('signSet names the validator and signs the set number, the parent hash and the verdicts', async () => {
        const { attestation, detached } = await validator.signSet(7, PARENT, verdicts);
        const address = createUserAddress(keys);

        expect(attestation.setNumber).toBe(7);
        expect(attestation.parentHash).toBe(PARENT);
        expect(attestation.validatorId).toBe('validator1');
        expect(attestation.verdicts).toEqual(verdicts);
        // The attestation names the validator's address and the hash of its signatures; the key and the signatures are beside it
        expect(attestation.keysource).toBe('location');
        expect(attestation.publickey).toEqual([address]);
        expect(attestation.signaturesource).toBe('hash');
        expect(detached.publicKeys).toEqual({ [address]: { keysource: keys.keysource, publickey: keys.publickey, scheme: keys.scheme } });
        expect(Object.keys(detached.signatures)).toEqual(attestation.signature);
        expect(signatureHash(detached.signatures[attestation.signature[0]])).toBe(attestation.signature[0]);
        expect(verify(computeSetAttestationHash(7, PARENT, verdicts), { ...{ keysource: keys.keysource, publickey: keys.publickey, scheme: keys.scheme }, signature: detached.signatures[attestation.signature[0]], signaturesource: 'signature' })).toBe(true);
        expect(verifySetAttestation(attestation, detached)).toBe(true);
    });

    it('verifySetAttestation refuses a changed verdict, parent, set number, signature or key', async () => {
        const { attestation, detached } = await validator.signSet(7, PARENT, verdicts);
        const other = createKeyPair(SCHEME_ED25519_MLDSA65);
        const address = createUserAddress(keys);
        const hash = attestation.signature[0];
        const entries = detached.signatures[hash];

        expect(verifySetAttestation({ ...attestation, verdicts: [{ ...verdicts[0], valid: false }, verdicts[1]] }, detached)).toBe(false);
        expect(verifySetAttestation({ ...attestation, verdicts: [verdicts[1], verdicts[0]] }, detached)).toBe(false);
        expect(verifySetAttestation({ ...attestation, parentHash: 'ef'.repeat(32) }, detached)).toBe(false);
        expect(verifySetAttestation({ ...attestation, setNumber: 8 }, detached)).toBe(false);
        expect(verifySetAttestation({ ...attestation, signature: ['ab'.repeat(32)] }, detached)).toBe(false);
        expect(verifySetAttestation({ ...attestation, publickey: [createUserAddress(other)] }, detached)).toBe(false);
        expect(verifySetAttestation({ ...attestation, publickey: ['AI'] }, detached)).toBe(false);
        expect(verifySetAttestation({ ...attestation, signature: [] }, detached)).toBe(false);

        // The detached part: changed signatures no longer give the hash the attestation names; another key does not give its address; nothing supplied
        expect(verifySetAttestation(attestation, { publicKeys: detached.publicKeys, signatures: { [hash]: [changed(entries[0]), ...entries.slice(1)] } })).toBe(false);
        expect(verifySetAttestation(attestation, { publicKeys: { [address]: { keysource: other.keysource, publickey: other.publickey, scheme: other.scheme } }, signatures: detached.signatures })).toBe(false);
        expect(verifySetAttestation(attestation, { publicKeys: {}, signatures: detached.signatures })).toBe(false);
        expect(verifySetAttestation(attestation, { publicKeys: detached.publicKeys, signatures: {} })).toBe(false);
    });

    it('checkSet runs the pass on this node\'s state: one verdict per transaction in set order, each seeing the earlier ones, signed', async () => {
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        // The creator is an admitted Accountable Node with a deposit covering the transfers (D >= 2 x TV)
        await Store.put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', deposit: { amount: '1000000', depositFrom: '' } })));
        await Store.put(NSkey.genesisTimestamp(), encodeDeterministic('1760000000000'));
        await Store.put(NSkey.accountBalance(SENDER, AssetId.SBRIT), encodeDeterministic('10'));

        // The second transfer exceeds the balance; the third carries the sequence the first one set, so it is
        // valid only because the pass applied the first one before checking it
        const set = testSet([await tx(1), await tx(2, '20'), await tx(2)]);

        const { attestation, detached, reasons } = await validator.checkSet(3, PARENT, set.transactions, set.resolved, set.detached, 'creator');

        expect(attestation.setNumber).toBe(3);
        expect(attestation.verdicts).toEqual([
            { txid: set.txids[0], valid: true },
            { txid: set.txids[1], valid: false },
            { txid: set.txids[2], valid: true }
        ]);
        expect(verifySetAttestation(attestation, detached)).toBe(true);
        expect(attestation.validatorId).toBe('validator1');
        // The reason of the invalid transaction travels unsigned next to the attestation, for the creator's alarm
        expect(Object.keys(reasons)).toEqual([set.txids[1]]);
        expect(reasons[set.txids[1]]).toContain('Insufficient balance');

        // The check is read-only: the node's state is untouched
        expect(Buffer.from((await Store.get(NSkey.accountBalance(SENDER, AssetId.SBRIT)))!).toString()).toBe('10');
        expect(await Store.get(NSkey.accountSequence(SENDER))).toBe(undefined);
    });

    it('refuses to sign without the secret of the key', async () => {
        const unsigned = new Validator('validator2', { ...keys, keysecret: '' });
        await expect(unsigned.signSet(1, PARENT, verdicts)).rejects.toThrow('no secret of the key');
    });
});
