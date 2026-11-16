// node/tests/unit/core/transaction/Transaction.test.ts
// Test setup: Uses runtime-generated keypairs and config file

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { computeTxId, txToString, encodeDeterministic, createContractAddress, generateKeyPair } from 'streembit-bc-sdk';
import { createTransaction, validateTransaction, validateTransactionOnState, cloneTX, equalsTX, txFromJSON, deserializeTransaction } from '../../../../../node/src/core/transaction/Transaction';
import { createUserAddress } from 'streembit-bc-sdk';
import { ChainId, GetBootstrapPolicy } from '../../../../../node/src/common/services/config';
import { initRegistry, getCurrentNodeIdentity } from '../../../../../node/src/common/services/registry';
import { AssetId, NSkey, ContractFiles, ContractLocation, type ContractMetadata, type BootstrapCompletion } from 'streembit-bc-types';
import { TxType, AccountableNodeStatus, type Transaction } from 'streembit-bc-types';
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
            const identity = await getCurrentNodeIdentity();
            const fromPubKey = Buffer.from(identity.publicKey, 'hex');
            const fromAddress = createUserAddress(fromPubKey);

            // Create a different address for "to"
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100.5',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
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
            expect(tx.signature[0].publickey).toBe(identity.publicKey);
            expect(tx.salt).toBeDefined();
            expect(tx.timestamp).toBeDefined();
            expect(tx.version).toBe(1);
        });

        it('should throw for invalid transaction type', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));

            await expect(createTransaction({
                type: 'invalid_type',
                from: fromAddress,
                to: fromAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            })).rejects.toThrow('Unknown transaction type');
        });

        it('should throw for zero amount', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));

            await expect(createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: fromAddress,
                amount: '0',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            })).rejects.toThrow();
        });

        it('should throw for negative amount', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));

            await expect(createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: fromAddress,
                amount: '-10',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            })).rejects.toThrow();
        });
    });

    describe('validateTransaction', () => {
        it('should validate a properly formed transfer transaction', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            // validateTransaction returns true on success or throws on failure
            const isValid = await validateTransaction(tx);
            expect(isValid).toBe(true);
        });

        describe('contract deployment - signed by the Accountable Node', () => {
            it('refuses a deployment by a signer that is not an Accountable Node', async () => {
                const key = generateKeyPair();
                const from = createUserAddress(Buffer.from(key.publicKey, 'hex'));
                const tx = await createTransaction({ type: TxType.CONTRACT, from, to: from, publickey: key.publicKey, privatekey: key.privateKey, contractCodePath: ContractFiles.EXTERNAL_PAYMENT });
                await expect(validateTransaction(tx)).rejects.toThrow('is not an Accountable Node');
            });

            it('accepts a deployment signed by the ACTIVE Accountable Node', async () => {
                const key = generateKeyPair();
                const from = createUserAddress(Buffer.from(key.publicKey, 'hex'));
                await put(NSkey.accountableNodeList(), Buffer.from(JSON.stringify(['deployer-node'])));
                await put(NSkey.accountableNodeData('deployer-node'), Buffer.from(JSON.stringify({ nodeId: 'deployer-node', status: AccountableNodeStatus.ACTIVE, publicKeys: [key.publicKey.toLowerCase()], deposit: { amount: '0', depositFrom: from } })));
                try {
                    const tx = await createTransaction({ type: TxType.CONTRACT, from, to: from, publickey: key.publicKey, privatekey: key.privateKey, contractCodePath: ContractFiles.EXTERNAL_PAYMENT });
                    expect(await validateTransaction(tx)).toBe(true);
                } finally {
                    await del(NSkey.accountableNodeList());
                    await del(NSkey.accountableNodeData('deployer-node'));
                }
            });
        });
    });

    describe('computeTxId', () => {
        it('should generate a valid 64-character hex txid', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            const txid = computeTxId(tx);

            expect(txid).toMatch(/^[0-9a-f]+$/);
            expect(txid.length).toBe(64);
        });

        it('should generate same txid for same transaction', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            const txid1 = computeTxId(tx);
            const txid2 = computeTxId(tx);

            expect(txid1).toBe(txid2);
        });

        it('should generate different txids for different amounts', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx1 = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            const tx2 = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '200',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            expect(computeTxId(tx1)).not.toBe(computeTxId(tx2));
        });
    });

    describe('cloneTX', () => {
        it('should create a deep copy of transaction', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            const clone = cloneTX(tx);

            expect(clone).toEqual(tx);
            expect(clone).not.toBe(tx);

            clone.amount = '999';
            expect(tx.amount).not.toBe('999');
        });
    });

    describe('equalsTX', () => {
        it('should return true for identical transactions', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            const tx2 = cloneTX(tx);

            expect(equalsTX(tx, tx2)).toBe(true);
        });

        it('should return false for different amounts', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx1 = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            const tx2 = cloneTX(tx1);
            tx2.amount = '999';

            expect(equalsTX(tx1, tx2)).toBe(false);
        });
    });

    describe('txToString and deserializeTransaction', () => {
        it('should serialize and deserialize transaction', async () => {
            const identity = await getCurrentNodeIdentity();
            const fromAddress = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

            const tx = await createTransaction({
                type: 'transfer',
                from: fromAddress,
                to: toAddress,
                amount: '100',
                publickey: identity.publicKey,
                privatekey: identity.privateKey,
                asset: 'SBRIT'
            });

            const str = txToString(tx);
            const deserialized = deserializeTransaction(str);

            expect(deserialized.from).toBe(tx.from);
            expect(deserialized.to).toBe(tx.to);
            expect(deserialized.amount).toBe(tx.amount);
        });

        it('should throw for invalid JSON string', () => {
            expect(() => deserializeTransaction('not valid json')).toThrow();
        });
    });

    describe('txFromJSON', () => {
        it('should parse valid transaction JSON', () => {
            const json = {
                version: 1,
                chainId: 1337,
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
        const toAddress = createUserAddress(Buffer.from('02828c8766783e7da65eed682c495b50ed2eb104e5a1fe6543186e45699336c27e', 'hex'));

        async function transferFromIdentity(amount: string): Promise<{ tx: Transaction; from: string }> {
            const identity = await getCurrentNodeIdentity();
            const from = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const tx = await createTransaction({ type: 'transfer', from, to: toAddress, amount, publickey: identity.publicKey, privatekey: identity.privateKey, asset: 'SBRIT' });
            return { tx, from };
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
        let validatorKey = { publicKey: '', privateKey: '' };
        let validatorAddress = '';

        beforeAll(async () => {
            const policy = GetBootstrapPolicy();
            await put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
            contract = createContractAddress(ContractFiles.VALIDATOR, policy.accountableNode.publicKey, ChainId());
            const meta: ContractMetadata = { type: 'contract', cid: contract, filePath: ContractFiles.VALIDATOR, deployer: 'test', location: ContractLocation.FS, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32), versions: [] };
            await put(NSkey.accountMeta(contract), Buffer.from(JSON.stringify(meta)));
            validatorKey = { publicKey: policy.validators[0].publicKey, privateKey: process.env.PRIVKEY_VALIDATOR_0001 as string };
            validatorAddress = createUserAddress(Buffer.from(validatorKey.publicKey, 'hex'));
        });

        async function bootstrapCall(method: string, key: { publicKey: string; privateKey: string }): Promise<Transaction> {
            const from = createUserAddress(Buffer.from(key.publicKey, 'hex'));
            return createTransaction({ type: TxType.BOOTSTRAP_CALL, from, to: contract, amount: '0', asset: 'SBRIT', method, data: { validatorId: 'validator-0001' }, publickey: key.publicKey, privatekey: key.privateKey });
        }

        it('a policy validator with no SBRIT registers: the call carries no fee and passes the verdict check', async () => {
            const tx = await bootstrapCall('register', validatorKey);
            expect(tx.type).toBe(TxType.BOOTSTRAP_CALL);
            expect(tx.fee).toBe(null);
            expect(await validateTransaction(tx)).toBe(true);
            await validateTransactionOnState(tx, 'creator');
        });

        it('an ordinary contract call by the same unfunded validator still needs the fee', async () => {
            const tx = await createTransaction({ type: TxType.CONTRACT_CALL, from: validatorAddress, to: contract, amount: '0', asset: 'SBRIT', method: 'register', data: { validatorId: 'validator-0001' }, publickey: validatorKey.publicKey, privatekey: validatorKey.privateKey });
            expect(tx.fee).toEqual({ amount: '0.01', asset: AssetId.SBRIT });
            await expect(validateTransactionOnState(tx, 'creator')).rejects.toThrow('Insufficient balance');
        });

        it('refuses a method that is not a bootstrap method', async () => {
            const tx = await bootstrapCall('deposit', validatorKey);
            await expect(validateTransaction(tx)).rejects.toThrow('is not a bootstrap method');
        });

        it('refuses a sender that is not in the bootstrap policy', async () => {
            const outsider = generateKeyPair();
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
            const identity = await getCurrentNodeIdentity();
            const from = createUserAddress(Buffer.from(identity.publicKey, 'hex'));
            const tx = await createTransaction({ type: TxType.BOOTSTRAP_DEPLOY, from, to: from, amount: '0', asset: 'SBRIT', publickey: identity.publicKey, privatekey: identity.privateKey, contractCodePath: ContractFiles.GOVERNANCE });
            expect(tx.type).toBe(TxType.BOOTSTRAP_DEPLOY);
            expect(tx.fee).toBe(null);
            expect(await validateTransaction(tx)).toBe(true);

            await expect(createTransaction({ type: TxType.BOOTSTRAP_DEPLOY, from: validatorAddress, to: validatorAddress, amount: '0', asset: 'SBRIT', publickey: validatorKey.publicKey, privatekey: validatorKey.privateKey, contractCodePath: ContractFiles.GOVERNANCE }))
                .rejects.toThrow('bootstrap policy Accountable Node key');
        });
    });

});
