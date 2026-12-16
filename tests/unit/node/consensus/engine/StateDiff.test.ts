// tests/unit/node/consensus/engine/StateDiff.test.ts
// Verifies statediff/<height>: built from the pass's per-transaction log and equal to the change in stored state
// for a transfer, the validator fee, a mint and a contract call; written in the block's own batch so block and
// diff are both present or both absent; block 1 on an empty chain is an ordinary block under the bootstrap policy.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { inboundEnvelope, testSet, approvedBlock } from '../../../../setup/blocks';
import type { SignedBlock } from '../../../../setup/blocks';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import type { KVDatabase, RangeOptions } from '../../../../../node/src/storage/database';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { processTransfer } from '../../../../../node/src/consensus/engine/TransferStateBuilder';
import { handleBalanceChanges, applyFees } from '../../../../../node/src/consensus/engine/BatchOpHelper';
import { EngineValidator } from '../../../../../node/src/consensus/engine/EngineValidator';
import { checkAndApply } from '../../../../../node/src/consensus/engine/BlockPass';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { writeBootstrapPolicy } from '../../../../../node/src/core/utils/genesis_helper';
import { computeBlockHash } from '../../../../../node/src/core/block/Block';
import { attesterFeeAddress } from '../../../../../node/src/consensus/validators/ValidatorService';
import { ChainId, Version, GetBootstrapPolicy } from '../../../../../node/src/common/services/config';
import { dec } from '../../../../../node/src/common/services/decimal';
import { createKeyPair, decodeSecret, createUserAddress, createContractAddress, buildTransferTx, computeTxId, encodeDeterministic, decodeDeterministic, decodeDeterministicJSON, signTransaction } from 'streembit-bc-sdk';
import { NSkey, AssetId, TxType, AccountableNodeStatus, SBRIT_FEE_AMOUNT, SYSTEM_MINT_ADDRESS, MintReward, ContractLocation, ContractFiles, GENESIS_PARENT_HASH, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Block, BatchOp, StateDiff, StateDiffAccount, Transaction, TransactionSubmission, TransferTransaction, MintTx, ContractCallTransaction, BalanceChange, SetAttestation, SignerPublicKey, TxSignParam } from 'streembit-bc-types';

const TIMESTAMP = 1760700000000;
const creator = createKeyPair(SCHEME_ED25519_MLDSA65);
const CREATOR = createUserAddress(creator);
const attestor = createKeyPair(SCHEME_ED25519_MLDSA65);
const ATTESTOR = createUserAddress(attestor);
const publicKeyOf = (pair: TxSignParam): SignerPublicKey => ({ keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme });
const CONTRACT = createContractAddress(ContractFiles.VALIDATOR, publicKeyOf(creator));

function newAddress(): string {
    return createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
}

/** The attestation a block header names its attester with, compact: the attester's address and a signature hash; the signature is not checked by SubmitBlock */
function attestationOf(attesterPubKey: SignerPublicKey, txs: Transaction[]): SetAttestation {
    return { setNumber: 1, parentHash: 'ef'.repeat(32), validatorId: 'validator1', keysource: 'location', publickey: [createUserAddress(attesterPubKey)], scheme: attesterPubKey.scheme, verdicts: txs.map(t => ({ txid: computeTxId(t), valid: true })), signature: ['ab'.repeat(32)], signaturesource: 'hash' };
}

async function setBalance(address: string, amount: string): Promise<void> {
    await Store.put(NSkey.accountBalance(address, AssetId.SBRIT), encodeDeterministic(amount));
}

/** The chain's Foundation keys: the treasury contract's signer policy */
async function writeFoundationKeys(publicKeys: SignerPublicKey[]): Promise<void> {
    await Store.put(NSkey.treasuryCID(), encodeDeterministic(CONTRACT));
    await Store.put(NSkey.contractState(CONTRACT, 'policy/authorizedSigners'), encodeDeterministic(JSON.stringify(publicKeys)));
    await Store.put(NSkey.contractState(CONTRACT, 'policy/thresholdM'), encodeDeterministic('1'));
}

async function balance(address: string): Promise<string> {
    const raw = await Store.get(NSkey.accountBalance(address, AssetId.SBRIT));
    return raw ? decodeDeterministic(raw) : '0';
}

async function readDiff(height: number): Promise<StateDiff | null> {
    const raw = await Store.get(NSkey.stateDiff(height));
    return raw ? decodeDeterministicJSON<StateDiff>(raw) : null;
}

/** The block hash covers the header only, so each block gets its own timestamp; the header names the attester the fees go to */
function blockOf(tx: Transaction, height: number, attesterPubKey: SignerPublicKey = publicKeyOf(attestor)): Block {
    return {
        header: { chainId: ChainId(), version: Version(), txRoot: 'ef'.repeat(32), timestamp: TIMESTAMP + height, parentHash: 'ef'.repeat(32), attestation: attestationOf(attesterPubKey, [tx]), creatorApproval: { creatorId: 'test-node', keysource: 'key', publickey: [], scheme: SCHEME_ED25519_MLDSA65, signature: [], signaturesource: 'signature' } } as Block['header'],
        transactions: [tx]
    };
}

function transferTx(from: string, to: string, amount: string, sequence: number): TransferTransaction {
    return buildTransferTx({ from, to, amount, asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP });
}

function entryOf(diff: StateDiff, address: string): StateDiffAccount {
    const account = diff.accounts.find(a => a.address === address && a.asset === AssetId.SBRIT);
    if (!account) {
        throw new Error(`No diff entry for ${address}`);
    }
    return account;
}

/** Every listed balance equals the stored balance after the batch, and the entries' changes sum to after minus before */
async function expectMatchesState(diff: StateDiff, before: Map<string, string>): Promise<void> {
    for (const account of diff.accounts) {
        const after = await balance(account.address);
        expect(account.balance).toBe(after);
        const net = account.transactions.reduce((sum, t) => sum.plus(t.change), dec('0'));
        expect(net.toString()).toBe(dec(after).minus(before.get(account.address) ?? '0').toString());
    }
}

/**
 * Run one transaction's state build in a savepoint of a fresh block view, credit the fees to the attester the
 * header names, build the diff from the log, commit the view in one batch; return the diff and the balances before
 */
async function commitWithDiff(height: number, tx: Transaction, build: () => Promise<void>, addresses: string[], attesterPubKey: SignerPublicKey = publicKeyOf(attestor)): Promise<{ diff: StateDiff; before: Map<string, string> }> {
    const before = new Map<string, string>();
    for (const address of addresses) {
        before.set(address, await balance(address));
    }
    const block = blockOf(tx, height, attesterPubKey);
    const hash = computeBlockHash(block);
    const feeTo = await attesterFeeAddress(block.header.attestation);
    const txid = computeTxId(tx);

    const view = Store.newBlockView();
    await Store.runPass(view, async () => {
        const savepoint = view.child();
        await Store.runPass(savepoint, build);
        const merged = view.merge(savepoint);
        await StateBuilder.creditFees(feeTo);
        const fees = merged.fees.map(fee => ({ txid, asset: fee.asset, amount: fee.amount }));
        await view.applyOps([await StateBuilder.addStateDiff(height, hash, block, [merged.entries], [txid], fees, feeTo)]);
    });
    await Store.batch(view.toBatchOps());

    const diff = await readDiff(height);
    if (!diff) {
        throw new Error(`No diff stored for height ${height}`);
    }
    return { diff, before };
}

/** A store whose batch always fails, over a real in-memory store, to show a failed commit leaves neither block nor diff */
function failingBatchStore(db: KVDatabase): KVDatabase {
    return {
        get: (key: string) => db.get(key),
        has: (key: string) => db.has(key),
        iterate: (options?: RangeOptions) => db.iterate(options),
        put: (key: string, value: Uint8Array) => db.put(key, value),
        del: (key: string) => db.del(key),
        batch: async () => {
            throw new Error('batch write failed');
        },
        close: () => db.close()
    };
}

describe('StateBuilder.addStateDiff - built from the pass, equal to the change in state', () => {
    beforeAll(async () => {
        setupTests('state-diff');
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await writeFoundationKeys([publicKeyOf(createKeyPair(SCHEME_ED25519_MLDSA65))]);
    });

    afterAll(() => {
        cleanupTestEnvironment('state-diff');
    });

    it('transfer: sender sent, recipient received, attesting validator fee, sender sequence', async () => {
        const alice = newAddress();
        const bob = newAddress();
        await setBalance(alice, '100');
        const tx = transferTx(alice, bob, '5', 1);

        const { diff, before } = await commitWithDiff(2, tx, () => processTransfer(tx), [alice, bob, ATTESTOR]);
        const txid = computeTxId(tx);

        expect(diff.accounts.length).toBe(3);
        expect(entryOf(diff, alice)).toEqual({ address: alice, asset: AssetId.SBRIT, balance: '94.99', sequence: 1, transactions: [{ txid, role: 'sent', change: '-5.01' }] });
        expect(entryOf(diff, bob)).toEqual({ address: bob, asset: AssetId.SBRIT, balance: '5', transactions: [{ txid, role: 'received', change: '5' }] });
        expect(entryOf(diff, ATTESTOR).transactions).toEqual([{ txid, role: 'fee', change: '0.01' }]);
        await expectMatchesState(diff, before);
    });

    it('validator fee: a recipient who is also the attestor gets two entries, the transfer it received and the fee (the mirror keys history by address, asset, transaction and role)', async () => {
        const alice = newAddress();
        const bobKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const bob = createUserAddress(bobKeys);
        await setBalance(alice, '20');
        const tx = transferTx(alice, bob, '5', 1);

        const { diff, before } = await commitWithDiff(3, tx, () => processTransfer(tx), [alice, bob], publicKeyOf(bobKeys));
        const txid = computeTxId(tx);

        expect(diff.accounts.length).toBe(2);
        expect(entryOf(diff, bob)).toEqual({ address: bob, asset: AssetId.SBRIT, balance: '5.01', transactions: [{ txid, role: 'received', change: '5' }, { txid, role: 'fee', change: '0.01' }] });
        await expectMatchesState(diff, before);
    });

    it('validator fee: a sender who is also the attestor gets two entries, the amount and fee it paid and the fee it earned', async () => {
        const aliceKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const alice = createUserAddress(aliceKeys);
        const bob = newAddress();
        await setBalance(alice, '100');
        const tx = transferTx(alice, bob, '5', 1);

        const { diff, before } = await commitWithDiff(8, tx, () => processTransfer(tx), [alice, bob], publicKeyOf(aliceKeys));
        const txid = computeTxId(tx);

        expect(diff.accounts.length).toBe(2);
        expect(entryOf(diff, alice)).toEqual({ address: alice, asset: AssetId.SBRIT, balance: '95', sequence: 1, transactions: [{ txid, role: 'sent', change: '-5.01' }, { txid, role: 'fee', change: '0.01' }] });
        expect(entryOf(diff, bob)).toEqual({ address: bob, asset: AssetId.SBRIT, balance: '5', transactions: [{ txid, role: 'received', change: '5' }] });
        await expectMatchesState(diff, before);
    });

    it('contract call by the attester: a sent entry with the amount and the fee it paid, and a fee entry for the fee it earned', async () => {
        const callerKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const caller = createUserAddress(callerKeys);
        await setBalance(caller, '100');
        const contractBefore = await balance(CONTRACT);
        const callTx: ContractCallTransaction = {
            version: Version(), chainId: ChainId(), type: TxType.CONTRACT_CALL, from: caller, to: CONTRACT, amount: '10', asset: AssetId.SBRIT, sequence: 1,
            timestamp: TIMESTAMP, salt: '12'.repeat(16), signature: [], fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT },
            data: '', method: 'deposit', codeHash: '', sandboxHash: '', cid: CONTRACT, location: ContractLocation.FS
        };
        const changes: BalanceChange[] = [
            { address: caller, asset: AssetId.SBRIT, oldBalance: '100', change: 'debit', amount: '10', newBalance: '90' },
            { address: CONTRACT, asset: AssetId.SBRIT, oldBalance: contractBefore, change: 'credit', amount: '10', newBalance: dec(contractBefore).plus('10').toString() }
        ];
        const build = async (): Promise<void> => {
            const view = Store.requireView();
            await handleBalanceChanges(changes);
            await applyFees(caller, AssetId.SBRIT);
            await view.applyOps([StateBuilder.updateSequence(caller, 1)]);
            view.addFee(AssetId.SBRIT, SBRIT_FEE_AMOUNT);
        };

        const { diff, before } = await commitWithDiff(9, callTx, build, [caller, CONTRACT], publicKeyOf(callerKeys));
        const txid = computeTxId(callTx);

        expect(entryOf(diff, caller)).toEqual({ address: caller, asset: AssetId.SBRIT, balance: '90', sequence: 1, transactions: [{ txid, role: 'sent', change: '-10.01' }, { txid, role: 'fee', change: '0.01' }] });
        expect(entryOf(diff, CONTRACT).transactions).toEqual([{ txid, role: 'contract', change: '10' }]);
        await expectMatchesState(diff, before);
    });

    it('contract call crediting the attester: a contract entry for what the contract paid and a fee entry for the fee, never a fee role from the call\'s own writes', async () => {
        const attesterKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const attester = createUserAddress(attesterKeys);
        const caller = newAddress();
        await setBalance(caller, '100');
        const callTx: ContractCallTransaction = {
            version: Version(), chainId: ChainId(), type: TxType.CONTRACT_CALL, from: caller, to: CONTRACT, amount: '10', asset: AssetId.SBRIT, sequence: 1,
            timestamp: TIMESTAMP, salt: 'ef'.repeat(16), signature: [], fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT },
            data: '', method: 'payout', codeHash: '', sandboxHash: '', cid: CONTRACT, location: ContractLocation.FS
        };
        // The contract pays 10 of the caller's amount to the attester's address
        const changes: BalanceChange[] = [
            { address: caller, asset: AssetId.SBRIT, oldBalance: '100', change: 'debit', amount: '10', newBalance: '90' },
            { address: attester, asset: AssetId.SBRIT, oldBalance: '0', change: 'credit', amount: '10', newBalance: '10' }
        ];
        const build = async (): Promise<void> => {
            const view = Store.requireView();
            await handleBalanceChanges(changes);
            await applyFees(caller, AssetId.SBRIT);
            await view.applyOps([StateBuilder.updateSequence(caller, 1)]);
            view.addFee(AssetId.SBRIT, SBRIT_FEE_AMOUNT);
        };

        const { diff, before } = await commitWithDiff(7, callTx, build, [caller, attester], publicKeyOf(attesterKeys));
        const txid = computeTxId(callTx);

        expect(entryOf(diff, attester)).toEqual({ address: attester, asset: AssetId.SBRIT, balance: '10.01', transactions: [{ txid, role: 'contract', change: '10' }, { txid, role: 'fee', change: '0.01' }] });
        expect(entryOf(diff, caller).transactions).toEqual([{ txid, role: 'sent', change: '-10.01' }]);
        await expectMatchesState(diff, before);
    });

    it('mint attested by a validator it pays: its allocation is one entry, and no fee is paid', async () => {
        const attesterKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const attester = createUserAddress(attesterKeys);
        await setBalance(CREATOR, '50');
        const mintTx: MintTx = {
            version: Version(), chainId: ChainId(), type: TxType.SBRIT_MINT, from: SYSTEM_MINT_ADDRESS, to: SYSTEM_MINT_ADDRESS, amount: '0', asset: AssetId.SBRIT,
            sequence: 0, timestamp: TIMESTAMP, salt: 'ab'.repeat(16), signature: [{ ...publicKeyOf(creator), signature: [], signaturesource: 'signature' }],
            fee: null,
            policyVersion: 1, epochId: 2, issuedTotal: '250', allocations: [{ address: attester, amount: '250', reason: MintReward.VALIDATOR }]
        };
        // The writes processMint makes: the allocation only; a scheduled mint is fee-free
        const build = async (): Promise<void> => {
            const view = Store.requireView();
            await view.put(NSkey.accountBalance(attester, AssetId.SBRIT), encodeDeterministic('250'));
        };

        const { diff, before } = await commitWithDiff(6, mintTx, build, [attester, CREATOR], publicKeyOf(attesterKeys));
        const txid = computeTxId(mintTx);

        expect(entryOf(diff, attester)).toEqual({ address: attester, asset: AssetId.SBRIT, balance: '250', transactions: [{ txid, role: 'received', change: '250' }] });
        expect(diff.accounts.some(a => a.address === CREATOR)).toBe(false);
        expect(await balance(CREATOR)).toBe('50');
        await expectMatchesState(diff, before);
    });

    it('mint paying its own signer: the signer\'s reward address is received with the payout, never sent', async () => {
        const signerKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const signer = createUserAddress(signerKeys);
        const contractBefore = await balance(CONTRACT);
        const mintTx: MintTx = {
            version: Version(), chainId: ChainId(), type: TxType.SBRIT_MINT, from: SYSTEM_MINT_ADDRESS, to: SYSTEM_MINT_ADDRESS, amount: '0', asset: AssetId.SBRIT,
            sequence: 0, timestamp: TIMESTAMP, salt: '34'.repeat(16), signature: [{ ...publicKeyOf(signerKeys), signature: [], signaturesource: 'signature' }],
            fee: null,
            policyVersion: 1, epochId: 3, issuedTotal: '10', allocations: [{ address: signer, amount: '10', reason: MintReward.CREATOR }]
        };
        // The writes processMint makes: the contract's locked credit and the payout to the signer's own address
        const locked: BalanceChange = { address: CONTRACT, asset: AssetId.SBRIT, oldBalance: contractBefore, change: 'credit', amount: '6', newBalance: dec(contractBefore).plus('6').toString() };
        const build = async (): Promise<void> => {
            const view = Store.requireView();
            await handleBalanceChanges([locked]);
            await view.put(NSkey.accountBalance(signer, AssetId.SBRIT), encodeDeterministic('4'));
        };

        const { diff, before } = await commitWithDiff(10, mintTx, build, [signer, CONTRACT, ATTESTOR]);
        const txid = computeTxId(mintTx);

        expect(diff.accounts.length).toBe(2);
        expect(entryOf(diff, signer)).toEqual({ address: signer, asset: AssetId.SBRIT, balance: '4', transactions: [{ txid, role: 'received', change: '4' }] });
        expect(entryOf(diff, CONTRACT).transactions).toEqual([{ txid, role: 'contract', change: '6' }]);
        expect(diff.accounts.some(a => a.address === ATTESTOR)).toBe(false);
        await expectMatchesState(diff, before);
    });

    it('mint: payout received, locked reward on the contract, no fee from the creator and none to the attestor', async () => {
        const validator = newAddress();
        await setBalance(CONTRACT, '10');
        await setBalance(CREATOR, '50');
        const mintTx: MintTx = {
            version: Version(), chainId: ChainId(), type: TxType.SBRIT_MINT, from: SYSTEM_MINT_ADDRESS, to: SYSTEM_MINT_ADDRESS, amount: '0', asset: AssetId.SBRIT,
            sequence: 0, timestamp: TIMESTAMP, salt: 'ab'.repeat(16), signature: [{ ...publicKeyOf(creator), signature: [], signaturesource: 'signature' }],
            fee: null,
            policyVersion: 1, epochId: 1, issuedTotal: '5', allocations: [{ address: validator, amount: '5', reason: MintReward.VALIDATOR }]
        };
        // The writes processMint makes: the contract's locked credit and the payout; a scheduled mint is fee-free
        const locked: BalanceChange = { address: CONTRACT, asset: AssetId.SBRIT, oldBalance: '10', change: 'credit', amount: '3', newBalance: '13' };
        const build = async (): Promise<void> => {
            const view = Store.requireView();
            await handleBalanceChanges([locked]);
            await view.put(NSkey.accountBalance(validator, AssetId.SBRIT), encodeDeterministic('2'));
        };

        const { diff, before } = await commitWithDiff(4, mintTx, build, [validator, CONTRACT, CREATOR, ATTESTOR]);
        const txid = computeTxId(mintTx);

        expect(diff.accounts.length).toBe(2);
        expect(entryOf(diff, validator).transactions).toEqual([{ txid, role: 'received', change: '2' }]);
        expect(entryOf(diff, CONTRACT).transactions).toEqual([{ txid, role: 'contract', change: '3' }]);
        expect(diff.accounts.some(a => a.address === CREATOR || a.address === ATTESTOR)).toBe(false);
        await expectMatchesState(diff, before);
    });

    it('contract call: caller sent, the contract and a third account it pays are contract, attestor fee', async () => {
        const caller = newAddress();
        const other = newAddress();
        await setBalance(caller, '100');
        const contractBefore = await balance(CONTRACT);
        const callTx: ContractCallTransaction = {
            version: Version(), chainId: ChainId(), type: TxType.CONTRACT_CALL, from: caller, to: CONTRACT, amount: '10', asset: AssetId.SBRIT, sequence: 1,
            timestamp: TIMESTAMP, salt: 'cd'.repeat(16), signature: [], fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT },
            data: '', method: 'deposit', codeHash: '', sandboxHash: '', cid: CONTRACT, location: ContractLocation.FS
        };
        // The writes processContractCall makes: the contract's balance changes, the fee debit, the sequence, the fee for the attester
        const changes: BalanceChange[] = [
            { address: caller, asset: AssetId.SBRIT, oldBalance: '100', change: 'debit', amount: '10', newBalance: '90' },
            { address: CONTRACT, asset: AssetId.SBRIT, oldBalance: contractBefore, change: 'credit', amount: '9', newBalance: dec(contractBefore).plus('9').toString() },
            { address: other, asset: AssetId.SBRIT, oldBalance: '0', change: 'credit', amount: '1', newBalance: '1' }
        ];
        const build = async (): Promise<void> => {
            const view = Store.requireView();
            await handleBalanceChanges(changes);
            await applyFees(caller, AssetId.SBRIT);
            await view.applyOps([StateBuilder.updateSequence(caller, 1)]);
            view.addFee(AssetId.SBRIT, SBRIT_FEE_AMOUNT);
        };

        const { diff, before } = await commitWithDiff(5, callTx, build, [caller, CONTRACT, other, ATTESTOR]);
        const txid = computeTxId(callTx);

        expect(diff.accounts.length).toBe(4);
        expect(entryOf(diff, caller)).toEqual({ address: caller, asset: AssetId.SBRIT, balance: '89.99', sequence: 1, transactions: [{ txid, role: 'sent', change: '-10.01' }] });
        expect(entryOf(diff, CONTRACT).transactions).toEqual([{ txid, role: 'contract', change: '9' }]);
        expect(entryOf(diff, other).transactions).toEqual([{ txid, role: 'contract', change: '1' }]);
        expect(entryOf(diff, ATTESTOR).transactions).toEqual([{ txid, role: 'fee', change: '0.01' }]);
        await expectMatchesState(diff, before);
    });
});

describe('StateBuilder.addStateDiff - two transactions of one block writing the same balance', () => {
    beforeAll(async () => {
        setupTests('state-diff-chain');
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
    });

    afterAll(() => {
        cleanupTestEnvironment('state-diff-chain');
    });

    it('the second change is measured from the first transaction\'s balance, not from storage', async () => {
        // Writes that set the balance: a repeated address ends at the second amount. The builder must report
        // +A then B - A, summing to the state.
        const target = newAddress();
        const first = transferTx(newAddress(), target, '30', 1);
        const second = transferTx(newAddress(), target, '20', 1);
        const block: Block = { ...blockOf(first, 1), transactions: [first, second] };
        const balanceKey = NSkey.accountBalance(target, AssetId.SBRIT);
        const txOps: BatchOp[][] = [
            [{ type: 'put', key: balanceKey, value: encodeDeterministic('30') }],
            [{ type: 'put', key: balanceKey, value: encodeDeterministic('20') }]
        ];

        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            const txLogs = [];
            for (const ops of txOps) {
                const savepoint = view.child();
                await savepoint.applyOps(ops);
                txLogs.push(view.merge(savepoint).entries);
            }
            await view.applyOps([await StateBuilder.addStateDiff(1, computeBlockHash(block), block, txLogs, [computeTxId(first), computeTxId(second)], [], ATTESTOR)]);
        });
        await Store.batch(view.toBatchOps());

        const diff = await readDiff(1);
        const entry = entryOf(diff!, target);
        expect(entry.balance).toBe('20');
        expect(await balance(target)).toBe('20');
        expect(entry.transactions).toEqual([
            { txid: computeTxId(first), role: 'received', change: '30' },
            { txid: computeTxId(second), role: 'received', change: '-10' }
        ]);
    });

    it('carries the contract, identity and lookup cells the block wrote: the last value per key, null when deleted, sorted, nothing else', async () => {
        const first = transferTx(newAddress(), newAddress(), '1', 1);
        const second = transferTx(newAddress(), newAddress(), '1', 1);
        const block: Block = { ...blockOf(first, 2), transactions: [first, second] };
        const saleKey = NSkey.contractState(CONTRACT, 'external-payments/sale/s1');
        const openKey = NSkey.contractState(CONTRACT, 'external-payments/open/Sseller/s1');
        const identityKey = NSkey.identity('Sseller');
        const lookupKey = NSkey.lookupRequest(CONTRACT, 's1:payment');
        const transientKey = NSkey.contractState(CONTRACT, 'transient');
        const txOps: BatchOp[][] = [
            [
                { type: 'put', key: saleKey, value: encodeDeterministic('{"state":"OPEN"}') },
                { type: 'put', key: openKey, value: encodeDeterministic('1') },
                { type: 'put', key: lookupKey, value: encodeDeterministic('{"id":"s1:payment"}') },
                { type: 'put', key: transientKey, value: encodeDeterministic('x') },
                { type: 'put', key: NSkey.accountBalance(CONTRACT, AssetId.SBRIT), value: encodeDeterministic('5') }
            ],
            [
                { type: 'put', key: saleKey, value: encodeDeterministic('{"state":"ACCEPTED"}') },
                { type: 'put', key: identityKey, value: encodeDeterministic('{"status":"active"}') },
                { type: 'del', key: lookupKey },
                { type: 'del', key: transientKey },
                { type: 'put', key: NSkey.contractCodeBytes('ab'.repeat(32), '1'), value: encodeDeterministic('code') }
            ]
        ];

        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            const txLogs = [];
            for (const ops of txOps) {
                const savepoint = view.child();
                await savepoint.applyOps(ops);
                txLogs.push(view.merge(savepoint).entries);
            }
            await view.applyOps([await StateBuilder.addStateDiff(2, computeBlockHash(block), block, txLogs, [computeTxId(first), computeTxId(second)], [], ATTESTOR)]);
        });
        await Store.batch(view.toBatchOps());

        const diff = await readDiff(2);
        expect(diff!.cells).toEqual([
            { key: identityKey, value: '{"status":"active"}' },
            { key: lookupKey, value: null },
            { key: openKey, value: '1' },
            { key: saleKey, value: '{"state":"ACCEPTED"}' },
            { key: transientKey, value: null }
        ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));
    });

    it('a block that writes no cell carries an empty cells list', async () => {
        const tx = transferTx(newAddress(), newAddress(), '1', 1);
        const block = blockOf(tx, 3);
        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            const savepoint = view.child();
            await savepoint.applyOps([{ type: 'put', key: NSkey.accountBalance(tx.to, AssetId.SBRIT), value: encodeDeterministic('1') }]);
            const entries = view.merge(savepoint).entries;
            await view.applyOps([await StateBuilder.addStateDiff(3, computeBlockHash(block), block, [entries], [computeTxId(tx)], [], ATTESTOR)]);
        });
        await Store.batch(view.toBatchOps());
        expect((await readDiff(3))!.cells).toEqual([]);
    });
});

describe('A received block - the diff is in the block batch', () => {
    const engine = new EngineValidator();
    const aliceKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
    const alice = createUserAddress(aliceKeys);
    const bob = newAddress();
    const PARENT = 'ef'.repeat(32);
    // The creator of every received block: the ACTIVE Accountable Node 'test-node', signing with its registered key
    const nodeKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
    // The attester of every block: validator1, ACTIVE in the chain state
    const signer = new Validator('validator1', attestor);
    let db: KVDatabase;

    /**
     * A block of one transaction on this node's tip, attested by validator1 and signed by the Accountable Node,
     * with its detached collection and the state hash the creator sends: the pass on this state, the fee credit,
     * the keys of the two header signers, the hash of the writes
     */
    async function nextBlock(submission: TransactionSubmission): Promise<{ signed: SignedBlock; block: Block; stateHash: string }> {
        const parent = await Store.getTipHash();
        const set = testSet([submission]);
        const signed = await approvedBlock(set, 'test-node', nodeKeys, parent, await signer.signSet(1, parent, [{ txid: set.txids[0], valid: true }]));
        const view = Store.newBlockView();
        const stateHash = await Store.runPass(view, async () => {
            await checkAndApply(view, set.transactions, set.resolved, set.detached, set.txids, 'test-node', { allOrNothing: true, signaturesVerified: true, label: 'expected' });
            await StateBuilder.creditFees(ATTESTOR);
            await StateBuilder.addNodeKeys(signed.block, signed.detached);
            return StateBuilder.stateHashOf(view.toBatchOps());
        });
        return { signed, block: signed.block, stateHash };
    }

    /** The engine's pass checks the transaction as a receiving node does: signed by the sender, its key and signatures beside it */
    async function signedTransfer(amount: string, sequence: number): Promise<TransactionSubmission & { transaction: TransferTransaction }> {
        return signTransaction(transferTx(alice, bob, amount, sequence), [aliceKeys]);
    }

    beforeAll(async () => {
        setupTests('state-diff-engine');
        db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);
        // The creator is an ACTIVE Accountable Node with its registered key and a deposit covering the transfers (D >= 2 x TV)
        await Store.put(NSkey.accountableNodeData('test-node'), Buffer.from(JSON.stringify({ nodeId: 'test-node', status: AccountableNodeStatus.ACTIVE, publicKeys: [publicKeyOf(nodeKeys)], deposit: { amount: '1000000', depositFrom: '' } })));
        // The attester is an ACTIVE validator of the chain state
        await Store.put(NSkey.validatorData('validator1'), Buffer.from(JSON.stringify({ vid: 'validator1', publicKeys: [publicKeyOf(attestor)], status: 'ACTIVE' })));
        // A chain of one block at the tip PARENT, so the next block is an ordinary one-transaction block
        await Store.put(NSkey.metaBlockCount(), encodeDeterministic('1'));
        await Store.put(NSkey.metaTip(), encodeDeterministic(PARENT));
        await Store.put(NSkey.genesisTimestamp(), encodeDeterministic(String(TIMESTAMP - 1000)));
        await writeFoundationKeys([publicKeyOf(createKeyPair(SCHEME_ED25519_MLDSA65))]);
        await setBalance(alice, '100');
    });

    afterAll(() => {
        cleanupTestEnvironment('state-diff-engine');
    });

    it('writes statediff/<height> for the committed block, the fee to the attester the header names', async () => {
        const submission = await signedTransfer('7', 1);
        const tx = submission.transaction;
        const { signed, block, stateHash } = await nextBlock(submission);
        await engine.ApplyInboundBlock(inboundEnvelope(signed, 2, stateHash));

        const diff = await readDiff(2);
        expect(diff).not.toBeNull();
        expect(diff!.height).toBe(2);
        expect(diff!.hash).toBe(computeBlockHash(block));
        expect(entryOf(diff!, alice)).toEqual({ address: alice, asset: AssetId.SBRIT, balance: '92.99', sequence: 1, transactions: [{ txid: computeTxId(tx), role: 'sent', change: '-7.01' }] });
        expect(await balance(alice)).toBe('92.99');
        expect(await balance(bob)).toBe('7');
        expect(await balance(ATTESTOR)).toBe('0.01');
        expect(entryOf(diff!, ATTESTOR).transactions).toEqual([{ txid: computeTxId(tx), role: 'fee', change: '0.01' }]);
        expect(await Store.getBlocksCount()).toBe(2);
        expect(await Store.getTipHash()).toBe(computeBlockHash(block));
    });

    it('the published marker is in the block batch: a committed block is a published block', async () => {
        const { signed, block, stateHash } = await nextBlock(await signedTransfer('1', 2));
        await engine.ApplyInboundBlock(inboundEnvelope(signed, 3, stateHash));

        expect(await Store.getBlocksCount()).toBe(3);
        expect(await Store.has(NSkey.publishedMarker(computeBlockHash(block)))).toBe(true);
        expect(await balance(alice)).toBe('91.98');
    });

    it('leaves neither block, diff nor marker when the batch fails', async () => {
        const { signed, block, stateHash } = await nextBlock(await signedTransfer('1', 3));
        const hash = computeBlockHash(block);
        Store.configureStorage(failingBatchStore(db));

        await expect(engine.ApplyInboundBlock(inboundEnvelope(signed, 4, stateHash))).rejects.toThrow('batch write failed');

        Store.configureStorage(db);
        expect(await Store.getBlock(hash)).toBeNull();
        expect(await readDiff(4)).toBeNull();
        expect(await Store.has(NSkey.publishedMarker(hash))).toBe(false);
        expect(await balance(alice)).toBe('91.98');
    });
});

describe('Block 1 - an ordinary block on an empty chain, under the bootstrap policy', () => {
    const aliceKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
    const alice = createUserAddress(aliceKeys);
    const bob = newAddress();
    let submission: TransactionSubmission & { transaction: TransferTransaction };
    let tx: TransferTransaction;
    let signed: SignedBlock;
    let block: Block;
    let feeTo: string;

    /**
     * A store as a node holds it after opening it: the bootstrap policy and the genesis timestamp of the policy
     * file, no block. The policy's Accountable Node has its record with a deposit and is not ACTIVE; alice is
     * funded, so block 1 can carry a transfer.
     */
    async function emptyChain(): Promise<void> {
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await writeBootstrapPolicy();
        await Store.put(NSkey.accountableNodeData('test-node'), Buffer.from(JSON.stringify({ nodeId: 'test-node', deposit: { amount: '1000000', depositFrom: '' } })));
        await setBalance(alice, '100');
    }

    /** Block 1 on GENESIS_PARENT_HASH, attested by the policy's first validator and signed by the given creator */
    async function blockOne(creatorId: string, creatorKey: TxSignParam): Promise<SignedBlock> {
        const policyValidator = GetBootstrapPolicy().validators[0];
        const validator = new Validator(policyValidator.validatorId, { ...policyValidator.publicKey, keysecret: decodeSecret(process.env.PRIVKEY_VALIDATOR_0001!).keysecret });
        return approvedBlock(testSet([submission]), creatorId, creatorKey, GENESIS_PARENT_HASH, await validator.signSet(1, GENESIS_PARENT_HASH, [{ txid: computeTxId(tx), valid: true }]));
    }

    /** The state hash the creator sends with block 1: the pass on the empty chain, the fee credit, the keys of the two header signers, the hash of the writes */
    async function stateHashOfBlockOne(): Promise<string> {
        const set = testSet([submission]);
        const view = Store.newBlockView();
        return Store.runPass(view, async () => {
            await checkAndApply(view, set.transactions, set.resolved, set.detached, set.txids, 'test-node', { allOrNothing: true, signaturesVerified: true, label: 'expected' });
            await StateBuilder.creditFees(feeTo);
            await StateBuilder.addNodeKeys(signed.block, signed.detached);
            return StateBuilder.stateHashOf(view.toBatchOps());
        });
    }

    beforeAll(async () => {
        setupTests('state-diff-block1');
        const policy = GetBootstrapPolicy();
        submission = await signTransaction(transferTx(alice, bob, '7', 1), [aliceKeys]);
        tx = submission.transaction;
        signed = await blockOne(policy.accountableNode.nodeId, { ...policy.accountableNode.publicKey, keysecret: decodeSecret(process.env.PRIVKEY_NODE_001!).keysecret });
        block = signed.block;
        feeTo = createUserAddress(policy.validators[0].publicKey);
    });

    afterAll(() => {
        cleanupTestEnvironment('state-diff-block1');
    });

    it('a receiving node applies block 1 through the ordinary pass: the transaction index and statediff/1 are written', async () => {
        await emptyChain();
        expect(await Store.getTipHash()).toBe(GENESIS_PARENT_HASH);
        expect(await Store.getBlocksCount()).toBe(0);

        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(signed, 1, await stateHashOfBlockOne()));

        const hash = computeBlockHash(block);
        expect(await Store.getBlocksCount()).toBe(1);
        expect(await Store.getTipHash()).toBe(hash);
        const indexed = await Store.get(NSkey.txIndex(computeTxId(tx)));
        expect(indexed ? decodeDeterministic(indexed) : null).toBe(hash);

        const diff = await readDiff(1);
        expect(diff!.height).toBe(1);
        expect(diff!.hash).toBe(hash);
        expect(entryOf(diff!, alice).transactions).toEqual([{ txid: computeTxId(tx), role: 'sent', change: '-7.01' }]);
        expect(entryOf(diff!, feeTo).transactions).toEqual([{ txid: computeTxId(tx), role: 'fee', change: '0.01' }]);
        expect(await balance(feeTo)).toBe('0.01');
    });

    it('a receiving node refuses block 1 without its state hash and applies it with it', async () => {
        await emptyChain();
        const stateHash = await stateHashOfBlockOne();

        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(signed, 1))).rejects.toThrow('carries no state hash');
        expect(await Store.getBlocksCount()).toBe(0);

        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(signed, 1, stateHash));
        expect(await Store.getBlocksCount()).toBe(1);
        expect(await balance(bob)).toBe('7');
        expect((await readDiff(1))!.hash).toBe(computeBlockHash(block));
    });

    it('a receiving node refuses a block 1 whose creator is not the bootstrap policy Accountable Node', async () => {
        await emptyChain();
        const stranger = createKeyPair(SCHEME_ED25519_MLDSA65);
        const forged = await blockOne('test-node', stranger);

        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(forged, 1, '00'.repeat(32)))).rejects.toThrow('nor the bootstrap policy Accountable Node');
        expect(await Store.getBlocksCount()).toBe(0);
    });
});
