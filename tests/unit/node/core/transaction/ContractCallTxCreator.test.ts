// tests/unit/node/core/transaction/ContractCallTxCreator.test.ts
// Verifies partial signing and assembly of multisig contract call transactions:
// getRawTxSignatures produces signatures that combineTxWithSigs assembles into a transaction in the compact
// form with the signers' keys and signatures beside it; the node's signature validator accepts its resolved
// copy, and the signed bytes are identical before and after assembly.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator/validator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import { ContractCallTxCreator } from '../../../../../node/src/core/transaction/txcreators/ContractCallTxCreator';
import { ContractCallTxValidator } from '../../../../../node/src/core/transaction/validators/ContractCallTxValidator';
import { validateTransactionAddressOwnership } from '../../../../../node/src/core/transaction/common/addressValidator';
import { serializeForSigning, resolveTransaction } from 'streembit-bc-sdk';
import { createKeyPair } from 'streembit-bc-sdk';
import { createUserAddress, createContractAddress } from 'streembit-bc-sdk';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { TxType, AssetId, ContractLocation, SBRIT_FEE_AMOUNT, SCHEME_ED25519_MLDSA65, CHAIN_ID } from 'streembit-bc-types';
import type { ContractCallTransaction, TransactionSignature, TxSignParam } from 'streembit-bc-types';

const CONTRACT_ADDRESS = createContractAddress('dist/node/smart-contracts/test/multisig_test_contract.js', createKeyPair(SCHEME_ED25519_MLDSA65));

interface Signer {
    pair: TxSignParam;
    address: string;
}

function makeSigner(): Signer {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    return {
        pair,
        address: createUserAddress(pair)
    };
}

function signParam(signer: Signer): TxSignParam {
    return signer.pair;
}

/**
 * Unsigned contract call transaction with the same field set createUnsignedTx produces:
 * fee placeholder, empty signature array, empty attestations.
 */
function makeUnsignedTx(from: string, data: object = { to: 'SRecipient', amount: '1' }): ContractCallTransaction {
    return {
        version: 1,
        chainId: CHAIN_ID.DEVNET_1,
        type: TxType.CONTRACT_CALL,
        from,
        to: CONTRACT_ADDRESS,
        amount: '0',
        asset: AssetId.SBRIT,
        sequence: 1,
        timestamp: 1700000000000,
        salt: 'a1b2c3d4e5f60718a1b2c3d4e5f60718',
        fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT },
        signature: [],
        data: encodeDeterministicJSON(data, { asHex: true }),
        method: 'transfer',
        codeHash: 'ab'.repeat(32),
        sandboxHash: 'cd'.repeat(32),
        cid: CONTRACT_ADDRESS,
        location: ContractLocation.FS
    } as ContractCallTransaction;
}

describe('ContractCallTxCreator multisig signing and assembly', () => {
    const creator = new ContractCallTxCreator();
    const validator = new ContractCallTxValidator();
    const officer1 = makeSigner();
    const officer2 = makeSigner();
    const officer3 = makeSigner();

    beforeAll(() => {
        setupTests('contract-call-creator');
    });

    afterAll(() => {
        cleanupTestEnvironment('contract-call-creator');
    });

    it('assembles two separately produced signatures into a transaction the validator accepts', async () => {
        const unsignedTx = makeUnsignedTx(officer1.address);

        const [sig1] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer1)]);
        const [sig2] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer2)]);
        expect(sig1.publickey).toEqual(officer1.pair.publickey);
        expect(sig2.publickey).toEqual(officer2.pair.publickey);

        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(unsignedTx, [sig1, sig2]);
        expect(signedTx.signature).toHaveLength(2);
        expect(signedTx.from).toBe(officer1.address);
        // The assembled envelopes are compact; the keys and signatures of the two signers are beside the transaction
        expect(signedTx.signature.every(s => s.keysource === 'location' && s.signaturesource === 'hash')).toBe(true);
        expect(Object.keys(detached.publicKeys).sort()).toEqual([officer1.address, officer2.address].sort());

        const resolved = resolveTransaction(signedTx, detached);
        expect(validator.validateSignatures(resolved)).toBe(true);
        expect(validateTransactionAddressOwnership(resolved)).toBe(true);
    });

    it('accepts three signatures in any order and ownership by a non-first signer', async () => {
        const unsignedTx = makeUnsignedTx(officer3.address);

        const [sig1] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer1)]);
        const [sig2] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer2)]);
        const [sig3] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer3)]);

        const { transaction: signedTx, detached } = await creator.combineTxWithSigs({ ...unsignedTx }, [sig2, sig1, sig3]);
        // The assembled transaction holds the three signers in the one order of the envelopes, by address, whatever order they arrived in
        expect(signedTx.signature.map(s => s.publickey[0])).toEqual([officer1.address, officer2.address, officer3.address].sort());
        const otherOrder = await creator.combineTxWithSigs({ ...unsignedTx }, [sig3, sig1, sig2]);
        expect(otherOrder.transaction.signature).toEqual(signedTx.signature);
        expect(otherOrder.detached).toEqual(detached);

        const resolved = resolveTransaction(signedTx, detached);
        expect(validator.validateSignatures(resolved)).toBe(true);
        expect(validateTransactionAddressOwnership(resolved)).toBe(true);
    });

    it('keeps the signed bytes identical before and after assembly', async () => {
        const unsignedTx = makeUnsignedTx(officer1.address);
        const bytesBefore = serializeForSigning(unsignedTx);

        const signatures = await creator.getRawTxSignatures(unsignedTx, [signParam(officer1), signParam(officer2)]);
        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(unsignedTx, signatures);

        // Fee assignment by the engine must not change the signed bytes either
        signedTx.fee = { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT };

        expect(serializeForSigning(signedTx)).toBe(bytesBefore);
        expect(validator.validateSignatures(resolveTransaction(signedTx, detached))).toBe(true);
    });

    it('rejects a signature made over different call data', async () => {
        const unsignedTx = makeUnsignedTx(officer1.address, { to: 'SRecipient', amount: '1' });
        const tamperedTx = makeUnsignedTx(officer1.address, { to: 'SRecipient', amount: '1000' });

        const [sig1] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer1)]);
        const [sig2] = await creator.getRawTxSignatures(tamperedTx, [signParam(officer2)]);

        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(unsignedTx, [sig1, sig2]);
        expect(() => validator.validateSignatures(resolveTransaction(signedTx, detached))).toThrow('Invalid signature');
    });

    it('rejects assembly without signatures', async () => {
        const unsignedTx = makeUnsignedTx(officer1.address);
        await expect(creator.combineTxWithSigs(unsignedTx, [])).rejects.toThrow('At least one signature');
    });

    it('rejects a signature entry without a public key', async () => {
        const unsignedTx = makeUnsignedTx(officer1.address);
        const bad: TransactionSignature = { keysource: 'key', publickey: [], scheme: SCHEME_ED25519_MLDSA65, signature: ['FF'], signaturesource: 'signature' };
        await expect(creator.combineTxWithSigs(unsignedTx, [bad])).rejects.toThrow('missing or invalid publickey');
    });

    it('refuses a contract call with a non-zero amount: value moves only through the contract parameters', async () => {
        const unsignedTx = makeUnsignedTx(officer1.address);
        const [sig1] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer1)]);
        const { transaction: signedTx, detached } = await creator.combineTxWithSigs(unsignedTx, [sig1]);
        const paying = { ...resolveTransaction(signedTx, detached), amount: '1' } as ContractCallTransaction;
        await expect(validator.validateTx(paying)).rejects.toThrow("Contract call amount must be '0'");
    });

    it('rejects a transaction that is not a contract call', async () => {
        const unsignedTx = makeUnsignedTx(officer1.address);
        const [sig1] = await creator.getRawTxSignatures(unsignedTx, [signParam(officer1)]);
        const transfer = { ...unsignedTx, type: TxType.TRANSFER } as unknown as ContractCallTransaction;
        await expect(creator.combineTxWithSigs(transfer, [sig1])).rejects.toThrow('not a contract call');
        await expect(creator.getRawTxSignatures(transfer, [signParam(officer1)])).rejects.toThrow('not a contract call');
    });
});
