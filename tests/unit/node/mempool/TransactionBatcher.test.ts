// tests/unit/node/mempool/TransactionBatcher.test.ts
// The batcher pulls sets from the pool: it cuts at N transactions or T milliseconds, never cuts an empty set,
// keeps arrival order, holds one set at a time and cuts the next only after the release, continues after a
// failing consumer, pauses and resumes, reports its stats; the pool is the one queue and refuses at its limit.

import { describe, it, expect, beforeAll, afterAll, afterEach } from '../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../setup/testEnv';
import { setTimeout as sleep } from 'node:timers/promises';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../node/src/core/transaction/Transaction';
import { TransactionBatcher, TransactionSet } from '../../../../node/src/mempool/TransactionBatcher';
import { initTransactionPool, destroyTransactionPool, type TransactionPool } from '../../../../node/src/mempool/TransactionPool';
import { createKeyPair, createUserAddress, buildTransferTx, computeTxId } from 'streembit-bc-sdk';
import { AssetId, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { DetachedSignatures, Transaction } from 'streembit-bc-types';

// Timestamps inside the pool's admission window: "now" at load plus the sequence, distinct per transaction
const TIMESTAMP = Date.now();
const POOL_LIMIT = 10000;
const SENDER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
const RECEIVER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
// The batcher reads nothing of the detached part: the unsigned transactions of these tests carry an empty one
const NO_DETACHED: DetachedSignatures = { publicKeys: {}, signatures: {} };

function tx(sequence: number): Transaction {
    return buildTransferTx({ from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP + sequence });
}

// Collects delivered sets and releases each one after holdMs
function collector(holdMs: number = 0) {
    const sets: TransactionSet[] = [];
    const consume = async (set: TransactionSet): Promise<void> => {
        sets.push(set);
        if (holdMs > 0) {
            await sleep(holdMs);
        }
        set.release();
    };
    return { sets, consume };
}

describe('TransactionBatcher', () => {
    let pool: TransactionPool;
    let batcher: TransactionBatcher | null = null;

    // The batcher reads its values from the config: the suite's config is started with them, then the batcher is built
    function newBatcher(setSize: number, setWaitMs: number): TransactionBatcher {
        initTestConfig('transaction-batcher', { sets: { setSize, setWaitMs } });
        batcher = new TransactionBatcher();
        return batcher;
    }

    async function admit(from: number, to: number): Promise<void> {
        for (let i = from; i <= to; i++) {
            await pool.add(tx(i), NO_DETACHED);
        }
    }

    beforeAll(() => {
        setupTests('transaction-batcher');
        pool = initTransactionPool();
    });

    afterEach(async () => {
        if (batcher) {
            batcher.pause();
            await batcher.idle();
            batcher.destroy();
            batcher = null;
        }
        pool.clear();
    });

    afterAll(() => {
        destroyTransactionPool();
        cleanupTestEnvironment('transaction-batcher');
    });

    it('cuts a set at N transactions and the transactions leave the pool', async () => {
        const b = newBatcher(3, 10_000);
        const c = collector();
        b.registerSetConsumer(c.consume);

        await admit(1, 2);
        expect(pool.size()).toBe(2);
        expect(b.stats().setsCut).toBe(0);
        expect(b.stats().timerPending).toBe(true);

        await admit(3, 3);
        await b.idle();

        expect(c.sets.length).toBe(1);
        expect(c.sets[0].setNumber).toBe(1);
        expect(c.sets[0].transactions.map(t => t.sequence)).toEqual([1, 2, 3]);
        expect(pool.size()).toBe(0);
        expect(b.stats().timerPending).toBe(false);
    });

    it('cuts a set at T milliseconds after the first transaction found in an empty pool', async () => {
        const b = newBatcher(100, 20);
        const c = collector();
        b.registerSetConsumer(c.consume);

        await admit(1, 2);
        expect(c.sets.length).toBe(0);

        await sleep(60);
        expect(c.sets.length).toBe(1);
        expect(c.sets[0].transactions.map(t => t.sequence)).toEqual([1, 2]);
        expect(pool.size()).toBe(0);
    });

    it('never cuts an empty set', async () => {
        const b = newBatcher(1, 20);
        const c = collector();
        b.registerSetConsumer(c.consume);

        await admit(1, 1);
        await b.idle();
        await sleep(60);

        expect(c.sets.length).toBe(1);
        expect(b.stats()).toEqual({ inFlight: 0, setsCut: 1, timerPending: false, paused: false });
    });

    it('keeps arrival order inside a set and across sets', async () => {
        const b = newBatcher(2, 10_000);
        const c = collector();
        b.registerSetConsumer(c.consume);

        await admit(1, 6);
        await sleep(20);

        expect(c.sets.map(s => s.setNumber)).toEqual([1, 2, 3]);
        expect(c.sets.map(s => s.transactions.map(t => t.sequence))).toEqual([[1, 2], [3, 4], [5, 6]]);
    });

    it('holds one set at a time and cuts the next only after the release', async () => {
        const b = newBatcher(1, 10_000);
        const sets: TransactionSet[] = [];
        b.registerSetConsumer(async (set) => { sets.push(set); });

        await admit(1, 3);
        await sleep(20);
        expect(sets.map(s => s.setNumber)).toEqual([1]);
        expect(b.stats().inFlight).toBe(1);
        expect(pool.size()).toBe(2);

        sets[0].release();
        await sleep(10);
        expect(sets.map(s => s.setNumber)).toEqual([1, 2]);
        expect(pool.size()).toBe(1);

        sets[1].release();
        await sleep(10);
        sets[2].release();
        await b.idle();
        expect(sets.map(s => s.transactions[0].sequence)).toEqual([1, 2, 3]);
        expect(b.stats().inFlight).toBe(0);
    });

    it('takes what waited while the creator was busy, up to N, without waiting for the timer', async () => {
        const b = newBatcher(2, 20);
        const sets: TransactionSet[] = [];
        b.registerSetConsumer(async (set) => { sets.push(set); });

        await admit(1, 2);
        await sleep(10);
        expect(sets.length).toBe(1);
        await admit(3, 5);

        // Three waited: a full set is cut at once, no timer
        sets[0].release();
        await sleep(10);
        expect(sets[1].transactions.map(t => t.sequence)).toEqual([3, 4]);
        expect(b.stats().timerPending).toBe(false);

        // One waited, fewer than N: the timer runs, then the set is cut
        sets[1].release();
        await sleep(10);
        expect(sets.length).toBe(2);
        expect(b.stats().timerPending).toBe(true);
        await sleep(40);
        expect(sets[2].transactions.map(t => t.sequence)).toEqual([5]);
        sets[2].release();
    });

    it('releases a set whose consumer failed and continues with the next', async () => {
        const b = newBatcher(1, 10_000);
        const seen: TransactionSet[] = [];
        b.registerSetConsumer(async (set) => {
            seen.push(set);
            if (set.setNumber === 1) {
                throw new Error('failed before release');
            }
            set.release();
        });

        await admit(1, 2);
        await sleep(20);

        expect(seen.map(s => s.setNumber)).toEqual([1, 2]);
        await seen[0].released();
    });

    it('pauses cutting and resumes it', async () => {
        const b = newBatcher(1, 10_000);
        const c = collector();
        b.registerSetConsumer(c.consume);

        b.pause();
        await admit(1, 2);
        await sleep(10);

        expect(b.stats().paused).toBe(true);
        expect(c.sets.length).toBe(0);
        expect(pool.size()).toBe(2);

        b.resume();
        await sleep(20);

        expect(b.stats().paused).toBe(false);
        expect(c.sets.map(s => s.setNumber)).toEqual([1, 2]);
        expect(pool.size()).toBe(0);
    });

    it('cuts the first set once the consumer is registered', async () => {
        const b = newBatcher(1, 10_000);
        await admit(1, 1);
        await sleep(10);
        expect(b.stats().setsCut).toBe(0);

        const c = collector();
        b.registerSetConsumer(c.consume);
        await sleep(10);
        expect(c.sets.length).toBe(1);
    });

    it('the pool refuses at its limit while the set in flight is held', async () => {
        const b = newBatcher(1, 10_000);
        const sets: TransactionSet[] = [];
        b.registerSetConsumer(async (set) => { sets.push(set); });

        await admit(1, 1);
        await sleep(10);
        expect(sets.length).toBe(1);

        await admit(2, POOL_LIMIT + 1);
        expect(pool.size()).toBe(POOL_LIMIT);

        await expect(pool.add(tx(POOL_LIMIT + 2), NO_DETACHED)).rejects.toThrow('Transaction pool is full');
        expect(pool.size()).toBe(POOL_LIMIT);
        expect(pool.getStats().maxSize).toBe(POOL_LIMIT);

        sets[0].release();
        await sleep(10);
        expect(sets.length).toBe(2);
        expect(pool.size()).toBe(POOL_LIMIT - 1);

        // No further cut after the second release, so the cleanup finds the batcher idle
        b.pause();
        sets[1].release();
    });

    it('refuses a second consumer', () => {
        const b = newBatcher(1, 10);
        b.registerSetConsumer(async (set) => set.release());
        expect(() => b.registerSetConsumer(async (set) => set.release())).toThrow('set consumer already registered');
    });
});

describe('TransactionSet - the released signal', () => {
    it('fires once, and released() resolves when the release came first', async () => {
        const only = tx(1);
        const set = new TransactionSet(7, [{ txid: computeTxId(only), tx: only, detached: NO_DETACHED }]);
        expect(set.detached).toEqual([NO_DETACHED]);
        let fired = 0;
        set.on('released', () => { fired += 1; });

        set.release();
        set.release();
        await set.released();

        expect(fired).toBe(1);
        expect(set.setNumber).toBe(7);
    });
});
