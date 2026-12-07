// tests/unit/node/core/transaction/MultisigSubmission.test.ts
// Verifies the multisig path of a contract that records its own signer policy: CreateUnsignedMultisigTx
// builds the unsigned transaction from state, and signatures collected signer by signer through the pending
// store assemble into a transaction the contract call validator accepts.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { CreateUnsignedMultisigTx } from '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { ContractCallTxCreator } from '../../../../../node/src/core/transaction/txcreators/ContractCallTxCreator';
import { ContractCallTxValidator } from '../../../../../node/src/core/transaction/validators/ContractCallTxValidator';
import { serializeForSigning } from 'streembit-bc-sdk';
import { pendingTxId } from 'streembit-bc-sdk';
import { createPending, addSignature, isThresholdReached, collectedSignatures } from '../../../../../node/src/coordinator/pendingstore';
import { createKeyPair } from 'streembit-bc-sdk';
import { createUserAddress, createContractAddress } from 'streembit-bc-sdk';
import { encodeDeterministic, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { NSkey, TxType, AssetId, ContractLocation, SBRIT_FEE_AMOUNT, SCHEME_SECP256K1 } from 'streembit-bc-types';
import type { TxSignParam, SignerPublicKey } from 'streembit-bc-types';

interface Signer {
    pair: TxSignParam;
    publickey: SignerPublicKey;
    address: string;
}

function makeSigner(): Signer {
    const pair = createKeyPair(SCHEME_SECP256K1);
    return { pair, publickey: { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme }, address: createUserAddress(pair) };
}

function signParam(s: Signer): TxSignParam {
    return s.pair;
}

const signer1 = makeSigner();
const signer2 = makeSigner();
const signer3 = makeSigner();
const CONTRACT = createContractAddress('dist/node/smart-contracts/test/multisig_test_contract.js', signer1.publickey, 1337);
const CODE_HASH = 'ab'.repeat(32);
const SANDBOX_HASH = 'cd'.repeat(32);
const RULES = { rules: { notes: 'test rules' } };

describe('Multisig submission path', () => {
    const creator = new ContractCallTxCreator();
    const validator = new ContractCallTxValidator();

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
        const unsignedTx = await CreateUnsignedMultisigTx(signer1.address, CONTRACT, 'SBRIT', 'publishRules', RULES);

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

    it('rejects missing parameters before touching state', async () => {
        await expect(CreateUnsignedMultisigTx('', CONTRACT, 'SBRIT', 'publishRules', RULES)).rejects.toThrow('Missing required parameters');
        await expect(CreateUnsignedMultisigTx(signer1.address, CONTRACT, 'SBRIT', '', RULES)).rejects.toThrow('Missing required parameters');
    });

    it('assembles signer signatures collected through the pending store into a transaction the validator accepts', async () => {
        const unsignedTx = await CreateUnsignedMultisigTx(signer1.address, CONTRACT, 'SBRIT', 'publishRules', RULES);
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
        const signedTx = await creator.combineTxWithSigs(complete.unsignedTx, collectedSignatures(complete));
        expect(serializeForSigning(signedTx)).toBe(signedBytes);
        expect(signedTx.signature.map(s => s.publickey[0]).sort()).toEqual([signer2.pair.publickey[0], signer1.pair.publickey[0]].sort());

        // The transaction carries the fixed protocol fee; the recipient is the attester named in the block header
        signedTx.fee = { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT };

        expect(await validator.ValidateTx(signedTx)).toBe(true);
    });

    it('rejects a transaction signed by signers who do not own the sender address', async () => {
        const unsignedTx = await CreateUnsignedMultisigTx(signer1.address, CONTRACT, 'SBRIT', 'publishRules', { rules: { notes: 'other' } });
        const signatures = await creator.getRawTxSignatures(unsignedTx, [signParam(signer2), signParam(signer3)]);
        const signedTx = await creator.combineTxWithSigs(unsignedTx, signatures);
        signedTx.fee = { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT };

        await expect(validator.ValidateTx(signedTx)).rejects.toThrow();
    });
});
