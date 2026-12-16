// node/tests/unit/core/transaction/Transaction.test.ts
// Test setup: Uses runtime-generated keypairs and config file
// createTransaction gives the transaction in its compact form with the public keys and signatures of its signers
// beside it; the validators take the resolved copy (resolveTransaction), as the pass hands it to them.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { computeTxId, encodeDeterministic, createContractAddress, createKeyPair, decodeSecret, resolveTransaction, signatureHash } from 'streembit-bc-sdk';
import { createTransaction, validateTransaction, validateTransactionOnState, txFromJSON, resolveTransactions } from '../../../../../node/src/core/transaction/Transaction';
import { createUserAddress } from 'streembit-bc-sdk';
import { ChainId, GetBootstrapPolicy } from '../../../../../node/src/common/services/config';
import { initRegistry, getCurrentNodeKey } from '../../../../../node/src/common/services/registry';
import { AssetId, NSkey, ContractFiles, ContractLocation, type ContractMetadata, type BootstrapCompletion } from 'streembit-bc-types';
import { TxType, AccountableNodeStatus, SCHEME_ED25519_MLDSA65, CHAIN_ID, type Transaction, type TxSignParam } from 'streembit-bc-types';
import { configureStorage, makeStorage, put, del } from '../../../../../node/src/storage/index';

describe('Transaction module', () => {
    beforeAll(async () => {
        // Initialize config
        setupTests('transaction');

        // Initialize registry
        await initRegistry();

        // Create in-memory storage for tests
        const db = await makeStorage('memory', {
            type: 'memory'
        });
        configureStorage(db);
        // The creator is an admitted Accountable Node with a deposit covering the transfers (D >= 2 x TV)
        await put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', deposit: { amount: '1000000', depositFrom: '' } })));
        // Transaction validation reads the genesis timestamp from chain state; seed it for the tests
        await put(NSkey.genesisTimestamp(), Buffer.from((Date.now() - 60000).toString()));
    });

    afterAll(() => {
        cleanupTestEnvironment('transaction');
    });
    describe('createTransaction', () => {
        it('should create a valid SBRIT transfer transaction', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);

            // Create a different address for "to"
            const toAddress = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

            const { transaction: tx, detached } = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100.5',
                signer: identity,
                asset: 'SBRIT'
            });

            expect(tx.type).toBe(TxType.TRANSFER);
            expect(tx.from).toBe(fromAddress);
            expect(tx.to).toBe(toAddress);
            expect(tx.amount).toBe('100.5');
            expect(tx.asset).toBe(AssetId.SBRIT);
            expect(tx.chainId).toBe(ChainId());
            expect(tx.signature).toBeDefined();
            expect(Array.isArray(tx.signature)).toBe(true);
            expect(tx.signature.length).toBe(1);
            // The envelope is compact: it names the signer's address and the hash of the signatures, which are beside the transaction
            expect(tx.signature[0].keysource).toBe('location');
            expect(tx.signature[0].publickey).toEqual([fromAddress]);
            expect(tx.signature[0].signaturesource).toBe('hash');
            expect(detached.publicKeys[fromAddress].publickey).toEqual(identity.publickey);
            expect(signatureHash(detached.signatures[tx.signature[0].signature[0]])).toBe(tx.signature[0].signature[0]);
            expect(resolveTransaction(tx, detached).signature[0].publickey).toEqual(identity.publickey);
            expect(tx.salt).toBeDefined();
            expect(tx.timestamp).toBeDefined();
            expect(tx.version).toBe(1);
        });

        it('should throw for invalid transaction type', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);

            await expect(createTransaction({
                type: 'invalid_type',
                from: fromAddress,
                to: fromAddress,
                amount: '100',
                signer: identity,
                asset: 'SBRIT'
            })).rejects.toThrow('Unknown transaction type');
        });

        it('should throw for zero amount', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);

            await expect(createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: fromAddress,
                amount: '0',
                signer: identity,
                asset: 'SBRIT'
            })).rejects.toThrow();
        });

        it('should throw for negative amount', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);

            await expect(createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: fromAddress,
                amount: '-10',
                signer: identity,
                asset: 'SBRIT'
            })).rejects.toThrow();
        });
    });

    describe('validateTransaction', () => {
        it('should validate a properly formed transfer transaction', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);
            const toAddress = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

            const { transaction: tx, detached } = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                signer: identity,
                asset: 'SBRIT'
            });

            // validateTransaction returns true on success or throws on failure
            const isValid = await validateTransaction(resolveTransaction(tx, detached));
            expect(isValid).toBe(true);

            // The compact transaction itself carries no key and no signature: it is not what the validators check
            await expect(validateTransaction(tx)).rejects.toThrow();
        });

        it('resolveTransactions refuses detached material that is not exactly what the envelopes name', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);
            const other = createKeyPair(SCHEME_ED25519_MLDSA65);
            const otherAddress = createUserAddress(other);
            const { transaction: tx, detached } = await createTransaction({ type: 'transfer', from: fromAddress, to: otherAddress, amount: '1', signer: identity, asset: 'SBRIT' });

            expect(resolveTransactions([tx], detached)[0].signature[0].publickey).toEqual(identity.publickey);
            // A key no envelope names, a missing key, a key that does not give the address, and missing signatures
            const otherKey = { keysource: other.keysource, publickey: other.publickey, scheme: other.scheme };
            expect(() => resolveTransactions([tx], { publicKeys: { ...detached.publicKeys, [otherAddress]: otherKey }, signatures: detached.signatures })).toThrow('which no signature envelope names');
            expect(() => resolveTransactions([tx], { publicKeys: {}, signatures: detached.signatures })).toThrow(`The public key of ${fromAddress} is not supplied`);
            expect(() => resolveTransactions([tx], { publicKeys: { [fromAddress]: otherKey }, signatures: detached.signatures })).toThrow('does not give that address');
            expect(() => resolveTransactions([tx], { publicKeys: detached.publicKeys, signatures: {} })).toThrow('are not supplied');
            expect(() => resolveTransactions([tx], { publicKeys: detached.publicKeys, signatures: { ...detached.signatures, ['ab'.repeat(32)]: ['AAAA'] } })).toThrow('which no signature envelope names');
        });

        describe('contract deployment - signed by the Accountable Node', () => {
            it('refuses a deployment by a signer that is not an Accountable Node', async () => {
                const key = createKeyPair(SCHEME_ED25519_MLDSA65);
                const from = createUserAddress(key);
                const { transaction: tx, detached } = await createTransaction({ type: TxType.CONTRACT, from, to: from, signer: key, contractCodePath: ContractFiles.EXTERNAL_PAYMENT });
                await expect(validateTransaction(resolveTransaction(tx, detached))).rejects.toThrow('is not an Accountable Node');
            });

            it('accepts a deployment signed by the ACTIVE Accountable Node', async () => {
                const key = createKeyPair(SCHEME_ED25519_MLDSA65);
                const from = createUserAddress(key);
                await put(NSkey.accountableNodeList(), Buffer.from(JSON.stringify(['deployer-node'])));
                await put(NSkey.accountableNodeData('deployer-node'), Buffer.from(JSON.stringify({ nodeId: 'deployer-node', status: AccountableNodeStatus.ACTIVE, publicKeys: [{ keysource: key.keysource, publickey: key.publickey, scheme: key.scheme }], deposit: { amount: '0', depositFrom: from } })));
                try {
                    const { transaction: tx, detached } = await createTransaction({ type: TxType.CONTRACT, from, to: from, signer: key, contractCodePath: ContractFiles.EXTERNAL_PAYMENT });
                    expect(await validateTransaction(resolveTransaction(tx, detached))).toBe(true);
                } finally {
                    await del(NSkey.accountableNodeList());
                    await del(NSkey.accountableNodeData('deployer-node'));
                }
            });
        });
    });

    describe('computeTxId', () => {
        it('should generate a valid 64-character hex txid', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);
            const toAddress = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

            const { transaction: tx } = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                signer: identity,
                asset: 'SBRIT'
            });

            const txid = computeTxId(tx);

            expect(txid).toMatch(/^[0-9a-f]+$/);
            expect(txid.length).toBe(64);
        });

        it('should generate same txid for same transaction', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);
            const toAddress = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

            const { transaction: tx } = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                signer: identity,
                asset: 'SBRIT'
            });

            const txid1 = computeTxId(tx);
            const txid2 = computeTxId(tx);

            expect(txid1).toBe(txid2);
        });

        it('should generate different txids for different amounts', async () => {
            const identity = await getCurrentNodeKey();
            const fromAddress = createUserAddress(identity);
            const toAddress = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

            const { transaction: tx1 } = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                signer: identity,
                asset: 'SBRIT'
            });

            const { transaction: tx2 } = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '200',
                signer: identity,
                asset: 'SBRIT'
            });

            expect(computeTxId(tx1)).not.toBe(computeTxId(tx2));
        });
    });

    describe('txFromJSON', () => {
        it('should parse valid transaction JSON', () => {
            const json = {
                version: 1,
                chainId: CHAIN_ID.DEVNET_1,
                type: TxType.TRANSFER,
                from: 'addr1',
                to: 'addr2',
                amount: '100',
                asset: AssetId.SBRIT,
                timestamp: Date.now(),
                salt: 'a'.repeat(32),
                signature: [],
                sequence: 1
            };

            const tx = txFromJSON(json);

            expect(tx.from).toBe(json.from);
            expect(tx.to).toBe(json.to);
            expect(tx.amount).toBe(json.amount);
        });

        it('should throw for unknown transaction type', () => {
            const json = { type: 999 };
            expect(() => txFromJSON(json)).toThrow('Unknown transaction type');
        });
    });

    describe('validateTransactionOnState - the verdict check of a set', () => {
        const toAddress = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

        async function transferFromIdentity(amount: string): Promise<{ tx: Transaction; from: string }> {
            const identity = await getCurrentNodeKey();
            const from = createUserAddress(identity);
            const { transaction, detached } = await createTransaction({ type: 'transfer', from, to: toAddress, amount, signer: identity, asset: 'SBRIT' });
            return { tx: resolveTransaction(transaction, detached), from };
        }

        it('passes a signed transfer whose sequence follows the stored one and whose balance covers amount plus fee', async () => {
            const { tx, from } = await transferFromIdentity('100');
            await put(NSkey.accountBalance(from, AssetId.SBRIT), encodeDeterministic('100.01'));
            await validateTransactionOnState(tx, 'creator');
        });

        it('refuses a balance below amount plus fee', async () => {
            const { tx, from } = await transferFromIdentity('100');
            await put(NSkey.accountBalance(from, AssetId.SBRIT), encodeDeterministic('100'));
            await expect(validateTransactionOnState(tx, 'creator')).rejects.toThrow('Insufficient balance');
        });

        it('refuses a sequence that does not follow the stored one', async () => {
            const { tx, from } = await transferFromIdentity('1');
            await put(NSkey.accountBalance(from, AssetId.SBRIT), encodeDeterministic('100'));
            await put(NSkey.accountSequence(from), encodeDeterministic('5'));
            await expect(validateTransactionOnState(tx, 'creator')).rejects.toThrow('Invalid sequence number');
            await put(NSkey.accountSequence(from), encodeDeterministic('0'));
        });

    });

    describe('bootstrap transactions - fee-free by type, while the bootstrap is open, for the policy senders', () => {
        // The validator contract the bootstrap calls; its metadata is what the call creator reads
        let contract = '';
        let validatorKey: TxSignParam;
        let validatorAddress = '';

        beforeAll(async () => {
            const policy = GetBootstrapPolicy();
            await put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
            contract = createContractAddress(ContractFiles.VALIDATOR, policy.accountableNode.publicKey);
            const meta: ContractMetadata = { type: 'contract', cid: contract, filePath: ContractFiles.VALIDATOR, deployer: 'test', location: ContractLocation.FS, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32), versions: [] };
            await put(NSkey.accountMeta(contract), Buffer.from(JSON.stringify(meta)));
            validatorKey = { ...policy.validators[0].publicKey, keysecret: decodeSecret(process.env.PRIVKEY_VALIDATOR_0001 as string).keysecret };
            validatorAddress = createUserAddress(validatorKey);
        });

        /** The resolved copy of a signed bootstrap call */
        async function bootstrapCall(method: string, key: TxSignParam): Promise<Transaction> {
            const from = createUserAddress(key);
            const { transaction, detached } = await createTransaction({ type: TxType.BOOTSTRAP_CALL, from, to: contract, amount: '0', asset: 'SBRIT', method, data: { validatorId: 'validator-0001' }, signer: key });
            return resolveTransaction(transaction, detached);
        }

        it('a policy validator with no SBRIT registers: the call carries no fee and passes the verdict check', async () => {
            const tx = await bootstrapCall('register', validatorKey);
            expect(tx.type).toBe(TxType.BOOTSTRAP_CALL);
            expect(tx.fee).toBe(null);
            expect(await validateTransaction(tx)).toBe(true);
            await validateTransactionOnState(tx, 'creator');
        });

        it('an ordinary contract call by the same unfunded validator still needs the fee', async () => {
            const { transaction: tx, detached } = await createTransaction({ type: TxType.CONTRACT_CALL, from: validatorAddress, to: contract, amount: '0', asset: 'SBRIT', method: 'register', data: { validatorId: 'validator-0001' }, signer: validatorKey });
            expect(tx.fee).toEqual({ amount: '0.01', asset: AssetId.SBRIT });
            await expect(validateTransactionOnState(resolveTransaction(tx, detached), 'creator')).rejects.toThrow('Insufficient balance');
        });

        it('refuses a method that is not a bootstrap method', async () => {
            const tx = await bootstrapCall('deposit', validatorKey);
            await expect(validateTransaction(tx)).rejects.toThrow('is not a bootstrap method');
        });

        it('refuses a sender that is not in the bootstrap policy', async () => {
            const outsider = createKeyPair(SCHEME_ED25519_MLDSA65);
            const tx = await bootstrapCall('register', outsider);
            await expect(validateTransaction(tx)).rejects.toThrow('sent by the bootstrap policy Accountable Node or a bootstrap policy validator');
        });

        it('refuses every bootstrap call once the completion record exists', async () => {
            const tx = await bootstrapCall('register', validatorKey);
            const completion: BootstrapCompletion = { completedAt: Date.now() };
            await put(NSkey.bootstrapCompletion(), Buffer.from(JSON.stringify(completion)));
            try {
                await expect(validateTransaction(tx)).rejects.toThrow('The bootstrap is complete');
            } finally {
                await del(NSkey.bootstrapCompletion());
            }
        });

        it('the policy Accountable Node deploys a system contract fee-free; another key cannot build one', async () => {
            const identity = await getCurrentNodeKey();
            const from = createUserAddress(identity);
            const { transaction: tx, detached } = await createTransaction({ type: TxType.BOOTSTRAP_DEPLOY, from, to: from, amount: '0', asset: 'SBRIT', signer: identity, contractCodePath: ContractFiles.GOVERNANCE });
            expect(tx.type).toBe(TxType.BOOTSTRAP_DEPLOY);
            expect(tx.fee).toBe(null);
            expect(await validateTransaction(resolveTransaction(tx, detached))).toBe(true);

            await expect(createTransaction({ type: TxType.BOOTSTRAP_DEPLOY, from: validatorAddress, to: validatorAddress, amount: '0', asset: 'SBRIT', signer: validatorKey, contractCodePath: ContractFiles.GOVERNANCE }))
                .rejects.toThrow('bootstrap policy Accountable Node key');
        });
    });

});
