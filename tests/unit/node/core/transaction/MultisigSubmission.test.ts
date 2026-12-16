// tests/unit/node/core/transaction/MultisigSubmission.test.ts
// Verifies the multisig path of a contract that records its own signer policy: the contract call creator
// builds the unsigned multisig transaction from state, and signatures collected signer by signer through the
// pending store assemble into a transaction in the compact form, with the signers' keys and signatures beside it,
// whose resolved copy the contract call validator accepts.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { ContractCallTxCreator } from '../../../../../node/src/core/transaction/txcreators/ContractCallTxCreator';
import { ContractCallTxValidator } from '../../../../../node/src/core/transaction/validators/ContractCallTxValidator';
import { serializeForSigning, resolveTransaction } from 'streembit-bc-sdk';
import { pendingTxId } from 'streembit-bc-sdk';
import { createPending, addSignature, isThresholdReached, collectedSignatures } from '../../../../../node/src/coordinator/pendingstore';
import { createKeyPair } from 'streembit-bc-sdk';
import { createUserAddress, createContractAddress } from 'streembit-bc-sdk';
import { encodeDeterministic, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { NSkey, TxType, AssetId, ContractLocation, SBRIT_FEE_AMOUNT, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { TxSignParam, SignerPublicKey } from 'streembit-bc-types';

interface Signer {
    pair: TxSignParam;
    publickey: SignerPublicKey;
    address: string;
}

function makeSigner(): Signer {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    return { pair, publickey: { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme }, address: createUserAddress(pair) };
}

function signParam(s: Signer): TxSignParam {
    return s.pair;
}

const signer1 = makeSigner();
const signer2 = makeSigner();
const signer3 = makeSigner();
const CONTRACT = createContractAddress('dist/node/smart-contracts/test/multisig_test_contract.js', signer1.publickey);
const CODE_HASH = 'ab'.repeat(32);
const SANDBOX_HASH = 'cd'.repeat(32);
const RULES = { rules: { notes: 'test rules' } };

describe('Multisig submission path', () => {
    const creator = new ContractCallTxCreator();
    const validator = new ContractCallTxValidator();

    // The unsigned multisig call of signer 1 to the contract's publishRules, built from state
    const unsignedCall = (data: unknown) => creator.createUnsignedTx({ type: TxType.CONTRACT_CALL, from: signer1.address, to: CONTRACT, amount: '0', asset: 'SBRIT', method: 'publishRules', data });

    beforeAll(async () => {
        setupTests('multisig-submission');
        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);

        // Chain origin for the timestamp rule of the base validator
        await Store.put(NSkey.genesisTimestamp(), encodeDeterministic((Date.now() - 60_000).toString()));

        // The contract's metadata and its own multisig policy: three signers, threshold two
        await Store.put(NSkey.accountMeta(CONTRACT), encodeDeterministic(JSON.stringify({
            type: 'contract',
            cid: CONTRACT,
            codeHash: CODE_HASH,
            sandboxHash: SANDBOX_HASH,
            location: ContractLocation.FS,
            version: 1
        })));
        await Store.put(NSkey.contractState(CONTRACT, 'policy/authorizedSigners'), encodeDeterministic(JSON.stringify([signer1.publickey, signer2.publickey, signer3.publickey])));
        await Store.put(NSkey.contractState(CONTRACT, 'policy/thresholdM'), encodeDeterministic('2'));

        // Signer 1 has sent four transactions before
        await Store.put(NSkey.accountSequence(signer1.address), encodeDeterministic('4'));
    });

    afterAll(() => {
        cleanupTestEnvironment('multisig-submission');
    });

    it('builds the unsigned transaction from state with the protocol fee and no signatures', async () => {
        const unsignedTx = await unsignedCall(RULES);

        expect(unsignedTx.type).toBe(TxType.CONTRACT_CALL);
        expect(unsignedTx.from).toBe(signer1.address);
        expect(unsignedTx.to).toBe(CONTRACT);
        expect(unsignedTx.cid).toBe(CONTRACT);
        expect(unsignedTx.method).toBe('publishRules');
        expect(unsignedTx.asset).toBe(AssetId.SBRIT);
        expect(unsignedTx.amount).toBe('0');
        expect(unsignedTx.sequence).toBe(5);
        expect(unsignedTx.chainId).toBe(ChainId());
        expect(unsignedTx.version).toBe(Version());
        expect(unsignedTx.codeHash).toBe(CODE_HASH);
        expect(unsignedTx.sandboxHash).toBe(SANDBOX_HASH);
        expect(unsignedTx.location).toBe(ContractLocation.FS);
        expect(unsignedTx.signature).toHaveLength(0);
        expect(unsignedTx.fee).toEqual({ amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT });
        expect(Math.abs(Date.now() - unsignedTx.timestamp) < 10_000).toBe(true);

        const decoded = decodeDeterministicJSON(Buffer.from(unsignedTx.data, 'hex'));
        expect(decoded).toEqual(RULES);
    });

    it('assembles signer signatures collected through the pending store into a transaction the validator accepts', async () => {
        const unsignedTx = await unsignedCall(RULES);
        const signedBytes = serializeForSigning(unsignedTx);

        // Park, then two signers sign on their own and upload
        const record = await createPending(unsignedTx);
        expect(record.id).toBe(pendingTxId(unsignedTx));

        const [sig2] = await creator.getRawTxSignatures(unsignedTx, [signParam(signer2)]);
        await addSignature(record.id, sig2);
        const [sig1] = await creator.getRawTxSignatures(unsignedTx, [signParam(signer1)]);
        const complete = await addSignature(record.id, sig1);
        expect(isThresholdReached(complete)).toBe(true);

        // Assemble exactly as the coordinator's submitRecord does, stopping before the submission
        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(complete.unsignedTx, collectedSignatures(complete));
        expect(serializeForSigning(signedTx)).toBe(signedBytes);
        // The compact envelopes name the two signers' addresses; their keys and signatures are beside the transaction
        expect(signedTx.signature.map(s => s.publickey[0]).sort()).toEqual([signer2.address, signer1.address].sort());
        expect(Object.keys(detached.publicKeys).sort()).toEqual([signer2.address, signer1.address].sort());
        expect(Object.keys(detached.signatures).sort()).toEqual(signedTx.signature.map(s => s.signature[0]).sort());

        // The transaction carries the fixed protocol fee; the recipient is the attester named in the block header
        signedTx.fee = { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT };

        expect(await validator.validateTx(resolveTransaction(signedTx, detached))).toBe(true);
    });

    it('rejects a transaction signed by signers who do not own the sender address', async () => {
        const unsignedTx = await unsignedCall({ rules: { notes: 'other' } });
        const signatures = await creator.getRawTxSignatures(unsignedTx, [signParam(signer2), signParam(signer3)]);
        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(unsignedTx, signatures);
        signedTx.fee = { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT };

        await expect(validator.validateTx(resolveTransaction(signedTx, detached))).rejects.toThrow();
    });
});
