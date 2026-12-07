// tests/unit/node/storage/StateView.test.ts
// The in-block state overlay: reads fall through to the parent and are recorded at first touch, writes stay in
// the layer, a savepoint merges or is discarded, fees accumulate per asset, the commit batch and the undo
// entries come from the layer. The storage facade: every read during a pass goes through the view, every
// direct write during a pass is refused, the commit runs after the pass. A block of several transactions
// applies correctly: a recipient paid twice, a sender who received earlier in the block, the attester paid once.

import { describe, it, expect, beforeAll, afterAll } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../node/src/storage/index';
import { StateView } from '../../../../node/src/storage/StateView';
import type { KVDatabase, RangeOptions } from '../../../../node/src/storage/database';
import { StateBuilder } from '../../../../node/src/consensus/engine/StateBuilder';
import { processTransfer } from '../../../../node/src/consensus/engine/TransferStateBuilder';
import { handleBalanceChanges, applyFees } from '../../../../node/src/consensus/engine/BatchOpHelper';
import { initializeContractServiceHandlers } from '../../../../node/src/core/contract/ContractEngine';
import { getBalance, getSequence } from '../../../../node/src/core/account/Account';
import { computeBlockHash } from '../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../node/src/common/services/config';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { createKeyPair, createUserAddress, buildTransferTx, computeTxId, encodeDeterministic, decodeDeterministic, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { NSkey, AssetId, SBRIT_FEE_AMOUNT, SCHEME_SECP256K1 } from 'streembit-bc-types';
import type { BatchOp, Block, StateDiff, Transaction, TransferTransaction, SetAttestation, BalanceChange } from 'streembit-bc-types';

const TIMESTAMP = 1760700000000;
const attestor = createKeyPair(SCHEME_SECP256K1);
const ATTESTOR = createUserAddress(attestor);

function newAddress(): string {
    return createUserAddress(createKeyPair(SCHEME_SECP256K1));
}

function bytes(text: string): Uint8Array {
    return encodeDeterministic(text);
}

function text(value: Uint8Array | undefined): string | undefined {
    return value ? decodeDeterministic(value) : undefined;
}

/** A parent over a plain map, counting its reads */
function mapReader(entries: Record<string, string>): { reader: { get(key: string): Promise<Uint8Array | undefined> }; reads: () => number } {
    const map = new Map(Object.entries(entries).map(([k, v]) => [k, bytes(v)]));
    let reads = 0;
    return {
        reader: { get: async (key: string) => { reads += 1; return map.get(key); } },
        reads: () => reads
    };
}

/** A store counting the reads that reach it directly */
function countingStore(db: KVDatabase): { db: KVDatabase; reads: () => number } {
    let reads = 0;
    return {
        db: {
            get: (key: string) => { reads += 1; return db.get(key); },
            has: (key: string) => { reads += 1; return db.has(key); },
            iterate: (options?: RangeOptions) => db.iterate(options),
            put: (key: string, value: Uint8Array) => db.put(key, value),
            del: (key: string) => db.del(key),
            batch: (ops: BatchOp[]) => db.batch(ops),
            close: () => db.close()
        },
        reads: () => reads
    };
}

function transferTx(from: string, to: string, amount: string, sequence: number): TransferTransaction {
    return buildTransferTx({ chainId: ChainId(), version: Version(), from, to, amount, asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP });
}

function attestationOf(txs: Transaction[]): SetAttestation {
    return { setNumber: 1, parentHash: 'ef'.repeat(32), validatorId: 'validator1', keysource: attestor.keysource, publickey: attestor.publickey, scheme: attestor.scheme, verdicts: txs.map(t => ({ txid: computeTxId(t), valid: true })), signature: ['sig'], signaturesource: 'signature' };
}

function blockOf(txs: Transaction[], height: number): Block {
    return {
        header: { chainId: ChainId(), version: Version(), txRoot: 'ef'.repeat(32), timestamp: TIMESTAMP + height, parentHash: 'ef'.repeat(32), attestation: attestationOf(txs), creatorApproval: { creatorId: 'test-node', keysource: 'key', publickey: [], scheme: SCHEME_SECP256K1, signature: [], signaturesource: 'signature' } } as Block['header'],
        transactions: txs
    };
}

async function balance(address: string): Promise<string> {
    const raw = await Store.get(NSkey.accountBalance(address, AssetId.SBRIT));
    return raw ? decodeDeterministic(raw) : '0';
}

/** One service request to the contract handlers, as the sandbox makes it, inside the caller's async context */
function contractService(event: string, data: Record<string, unknown>): Promise<unknown> {
    const requestId = `test_${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
        eventBus.once(`response.${requestId}` as any, (response: any) => response.success ? resolve(response.data) : reject(new Error(response.error)));
        eventBus.emit(event as any, { requestId, ...data });
    });
}

describe('StateView - the layer over a parent', () => {
    it('reads fall through to the parent once and are recorded at first touch; writes stay in the layer', async () => {
        const parent = mapReader({ a: '1', b: '2' });
        const view = new StateView(parent.reader);

        expect(text(await view.get('a'))).toBe('1');
        expect(text(await view.get('a'))).toBe('1');
        expect(await view.has('missing')).toBe(false);
        expect(parent.reads()).toBe(2);

        await view.put('a', bytes('10'));
        await view.put('c', bytes('3'));
        await view.del('b');

        expect(text(await view.get('a'))).toBe('10');
        expect(text(await view.get('c'))).toBe('3');
        expect(await view.get('b')).toBe(undefined);
        expect(await view.has('b')).toBe(false);
        // put and del touched b and c once each; a was already touched
        expect(parent.reads()).toBe(4);
        expect(view.size()).toBe(3);
    });

    it('the commit batch holds the layer: the written keys only, puts and deletes', async () => {
        const view = new StateView(mapReader({ a: '1', b: '2' }).reader);
        await view.get('b');
        await view.put('a', bytes('10'));
        await view.put('c', bytes('3'));
        await view.del('b');

        const ops = view.toBatchOps();
        expect(ops).toEqual([
            { type: 'put', key: 'a', value: bytes('10') },
            { type: 'put', key: 'c', value: bytes('3') },
            { type: 'del', key: 'b' }
        ]);
    });

    it('a savepoint reads through the block layer, merges with before and after values, or is discarded', async () => {
        const view = new StateView(mapReader({ a: '1' }).reader);
        await view.put('a', bytes('5'));

        const first = view.child();
        expect(text(await first.get('a'))).toBe('5');
        await first.put('a', bytes('7'));
        await first.put('n', bytes('1'));
        first.addFee(AssetId.SBRIT, '0.01');
        const merged = view.merge(first);

        expect(merged.entries).toEqual([
            { key: 'a', before: bytes('5'), after: bytes('7') },
            { key: 'n', before: undefined, after: bytes('1') }
        ]);
        expect(merged.fees).toEqual([{ asset: AssetId.SBRIT, amount: '0.01' }]);
        expect(text(await view.get('a'))).toBe('7');

        const discarded = view.child();
        await discarded.put('a', bytes('99'));
        discarded.addFee(AssetId.SBRIT, '0.01');
        expect(text(await view.get('a'))).toBe('7');
        expect(view.feeTotals()).toEqual(new Map([[AssetId.SBRIT, '0.01']]));
        expect(view.size()).toBe(2);
    });

    it('fees accumulate per asset across savepoints', () => {
        const view = new StateView(mapReader({}).reader);
        for (let i = 0; i < 3; i++) {
            const child = view.child();
            child.addFee(AssetId.SBRIT, '0.01');
            child.addFee('OTHER', '0.5');
            view.merge(child);
        }
        expect(view.feeTotals()).toEqual(new Map([[AssetId.SBRIT, '0.03'], ['OTHER', '1.5']]));
    });

    it('applyOps applies puts and deletes in order and refuses a put without a value', async () => {
        const view = new StateView(mapReader({}).reader);
        await view.applyOps([{ type: 'put', key: 'k', value: bytes('1') }, { type: 'put', key: 'k', value: bytes('2') }, { type: 'del', key: 'j' }]);
        expect(text(await view.get('k'))).toBe('2');
        expect(view.toBatchOps()).toEqual([{ type: 'put', key: 'k', value: bytes('2') }, { type: 'del', key: 'j' }]);
        await expect(view.applyOps([{ type: 'put', key: 'k' }])).rejects.toThrow('put without a value');
    });
});

describe('The pass - every read goes through the view, every direct write is refused', () => {
    const alice = newAddress();
    const bob = newAddress();
    const contract = newAddress();
    let store: { db: KVDatabase; reads: () => number };

    beforeAll(async () => {
        setupTests('state-view-pass');
        store = countingStore(await Store.makeStorage('memory', { type: 'memory' }));
        Store.configureStorage(store.db);
        initializeContractServiceHandlers();
        await Store.put(NSkey.accountBalance(alice, AssetId.SBRIT), bytes('100'));
        await Store.put(NSkey.accountSequence(alice), bytes('0'));
        await Store.put(NSkey.contractState(contract, 'rules'), bytes('{"max":1}'));
    });

    afterAll(() => {
        cleanupTestEnvironment('state-view-pass');
    });

    it('a transfer, the contract service handlers, the balance helpers and the diff read only the view during the pass', async () => {
        // The view's parent is a reader over the committed state, not the store: a read that reaches the store
        // during the pass is a read that bypassed the view
        const parent = mapReader({
            [NSkey.accountBalance(alice, AssetId.SBRIT)]: '100',
            [NSkey.accountSequence(alice)]: '0',
            [NSkey.contractState(contract, 'rules')]: '{"max":1}'
        });
        const view = new StateView(parent.reader);
        const tx = transferTx(alice, bob, '5', 1);
        const block = blockOf([tx], 2);
        const readsBefore = store.reads();

        const diff = await Store.runPass(view, async () => {
            const savepoint = view.child();
            await Store.runPass(savepoint, () => processTransfer(tx));
            const merged = view.merge(savepoint);

            // The contract handlers answer from the view: the sender's new balance, the stored contract state
            expect(await contractService(EVENTS.CONTRACT_ACCOUNT_GETBALANCE, { address: alice, asset: AssetId.SBRIT })).toBe('94.99');
            expect(await contractService(EVENTS.CONTRACT_STORAGE_GET, { key: NSkey.contractState(contract, 'rules') })).toBe('{"max":1}');
            expect(await getBalance(bob, AssetId.SBRIT)).toBe('5');
            expect(await getSequence(alice)).toBe(1);

            // A contract's balance change checked against the view, and the fee debit on the view's balance
            const change: BalanceChange = { address: bob, asset: AssetId.SBRIT, oldBalance: '5', change: 'debit', amount: '1', newBalance: '4' };
            await handleBalanceChanges([change]);
            await applyFees(bob, AssetId.SBRIT);
            expect(await getBalance(bob, AssetId.SBRIT)).toBe('3.99');
            await expect(handleBalanceChanges([{ ...change, oldBalance: '5' }])).rejects.toThrow('Balance mismatch');

            await StateBuilder.creditFees(ATTESTOR);
            const diffOp = await StateBuilder.addStateDiff(2, computeBlockHash(block), block, [merged.entries], [computeTxId(tx)], [{ txid: computeTxId(tx), asset: AssetId.SBRIT, amount: SBRIT_FEE_AMOUNT }], ATTESTOR);
            return decodeDeterministicJSON<StateDiff>(diffOp.value as Uint8Array);
        });

        expect(store.reads()).toBe(readsBefore);
        expect(parent.reads()).toBeGreaterThan(0);
        expect(diff.accounts.find(a => a.address === ATTESTOR)!.transactions).toEqual([{ txid: computeTxId(tx), role: 'fee', change: SBRIT_FEE_AMOUNT }]);
        expect(diff.accounts.find(a => a.address === ATTESTOR)!.balance).toBe(SBRIT_FEE_AMOUNT);

        // Outside the pass the facade reads the store again
        expect(await balance(alice)).toBe('100');
        expect(store.reads()).toBeGreaterThan(readsBefore);
    });

    it('put, del, batch and iterate are refused inside a pass and work after it; the commit batch runs after the pass', async () => {
        const view = Store.newBlockView();
        const key = NSkey.contractState(contract, 'flag');
        await Store.runPass(view, async () => {
            await expect(Store.put(key, bytes('1'))).rejects.toThrow('inside a pass');
            await expect(Store.del(key)).rejects.toThrow('inside a pass');
            await expect(Store.batch([{ type: 'put', key, value: bytes('1') }])).rejects.toThrow('inside a pass');
            await expect(Store.iterate({ prefix: 'x' })).rejects.toThrow('inside a pass');
            await view.put(key, bytes('1'));
            expect(await Store.has(key)).toBe(true);
        });

        expect(await Store.has(key)).toBe(false);
        await Store.batch(view.toBatchOps());
        expect(text(await Store.get(key))).toBe('1');
        await Store.del(key);
        expect(await Store.has(key)).toBe(false);
    });

    it('a state write outside a pass has no view', async () => {
        expect(Store.currentView()).toBe(undefined);
        expect(() => Store.requireView()).toThrow('No state view');
        await expect(processTransfer(transferTx(alice, bob, '1', 1))).rejects.toThrow('No state view');
    });
});

describe('A block of several transactions on the view', () => {
    const alice = newAddress();
    const carol = newAddress();
    const bob = newAddress();
    const dave = newAddress();

    beforeAll(async () => {
        setupTests('state-view-block');
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await Store.put(NSkey.accountBalance(alice, AssetId.SBRIT), bytes('100'));
        await Store.put(NSkey.accountBalance(carol, AssetId.SBRIT), bytes('50'));
        await Store.put(NSkey.accountBalance(ATTESTOR, AssetId.SBRIT), bytes('1'));
    });

    afterAll(() => {
        cleanupTestEnvironment('state-view-block');
    });

    it('a recipient paid twice, a sender who received earlier in the block, the attester credited once', async () => {
        // alice -> bob 5, carol -> bob 3, bob -> dave 7: bob has no committed balance and pays from what the
        // block gave him; the attester receives the three fees in one credit
        const txs = [transferTx(alice, bob, '5', 1), transferTx(carol, bob, '3', 1), transferTx(bob, dave, '7', 1)];
        const txIds = txs.map(tx => computeTxId(tx));
        const block = blockOf(txs, 2);
        const hash = computeBlockHash(block);

        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            const txLogs = [];
            const fees = [];
            for (let i = 0; i < txs.length; i++) {
                const savepoint = view.child();
                await Store.runPass(savepoint, () => processTransfer(txs[i]));
                const merged = view.merge(savepoint);
                txLogs.push(merged.entries);
                fees.push(...merged.fees.map(fee => ({ txid: txIds[i], ...fee })));
            }
            await StateBuilder.creditFees(ATTESTOR);
            await view.applyOps([await StateBuilder.addStateDiff(2, hash, block, txLogs, txIds, fees, ATTESTOR)]);
        });
        await Store.batch(view.toBatchOps());

        expect(await balance(alice)).toBe('94.99');
        expect(await balance(carol)).toBe('46.99');
        expect(await balance(bob)).toBe('0.99');
        expect(await balance(dave)).toBe('7');
        expect(await balance(ATTESTOR)).toBe('1.03');
        expect(await getSequence(bob)).toBe(1);

        const diff = decodeDeterministicJSON<StateDiff>((await Store.get(NSkey.stateDiff(2)))!);
        const entryOf = (address: string) => diff.accounts.find(a => a.address === address)!;
        expect(entryOf(bob)).toEqual({ address: bob, asset: AssetId.SBRIT, balance: '0.99', sequence: 1, transactions: [
            { txid: txIds[0], role: 'received', change: '5' },
            { txid: txIds[1], role: 'received', change: '3' },
            { txid: txIds[2], role: 'sent', change: '-7.01' }
        ] });
        expect(entryOf(ATTESTOR)).toEqual({ address: ATTESTOR, asset: AssetId.SBRIT, balance: '1.03', transactions: txIds.map(txid => ({ txid, role: 'fee', change: SBRIT_FEE_AMOUNT })) });
        expect(entryOf(dave).transactions).toEqual([{ txid: txIds[2], role: 'received', change: '7' }]);
        expect(diff.accounts.map(a => a.address)).toEqual([...diff.accounts.map(a => a.address)].sort((a, b) => a.localeCompare(b)));
    });

    it('a transaction that fails is discarded without a trace in the layer', async () => {
        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            const savepoint = view.child();
            await expect(Store.runPass(savepoint, () => processTransfer(transferTx(dave, alice, '100', 1)))).rejects.toThrow('Insufficient balance');
            expect(view.size()).toBe(0);
            expect(view.feeTotals().size).toBe(0);
        });
        expect(view.toBatchOps()).toEqual([]);
    });
});
