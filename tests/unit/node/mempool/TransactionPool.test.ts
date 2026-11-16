// tests/unit/node/mempool/TransactionPool.test.ts
// The pool is the one queue: it announces every admitted transaction, keeps it until taken, hands transactions
// out oldest first in arrival order, refuses duplicates and new transactions at its limit, and reports its stats.

import { describe, it, expect, beforeAll, afterAll } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../node/src/core/transaction/Transaction';
import { initTransactionPool, destroyTransactionPool, TX_TIMESTAMP_WINDOW_MS, MULTISIG_TIMESTAMP_WINDOW_MS, timestampWindowMs, type TransactionPool } from '../../../../node/src/mempool/TransactionPool';
import { generateKeyPair, createUserAddress, buildTransferTx, buildContractCallTx, computeTxId } from 'streembit-bc-sdk';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { AssetId, TxType } from 'streembit-bc-types';
import type { Transaction } from 'streembit-bc-types';

// Timestamps inside the pool's admission window: "now" at load plus the sequence, distinct per transaction
const TIMESTAMP = Date.now();
const POOL_LIMIT = 10000;
const SENDER = createUserAddress(generateKeyPair().publicKey);
const RECEIVER = createUserAddress(generateKeyPair().publicKey);

function tx(sequence: number): Transaction {
    return buildTransferTx({ chainId: 1337, version: 1, from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP + sequence });
}

describe('TransactionPool', () => {
    let pool: TransactionPool;
    const firstTx = tx(1);
    const announced: Transaction[] = [];
    const onAdmitted = (t: Transaction): void => { announced.push(t); };

    beforeAll(() => {
        setupTests('transaction-pool');
        eventBus.on(EVENTS.MEMPOOL_TRANSACTION, onAdmitted);
        pool = initTransactionPool();
    });

    afterAll(() => {
        eventBus.off(EVENTS.MEMPOOL_TRANSACTION, onAdmitted);
        destroyTransactionPool();
        cleanupTestEnvironment('transaction-pool');
    });

    it('announces an admitted transaction and keeps it', async () => {
        await pool.add(firstTx);

        expect(pool.has(computeTxId(firstTx))).toBe(true);
        expect(pool.size()).toBe(1);
        expect(announced).toEqual([firstTx]);
    });

    it('refuses a duplicate', async () => {
        await expect(pool.add(firstTx)).rejects.toThrow('already in pool');
        await expect(pool.add(tx(1))).rejects.toThrow('same sender + timestamp');
        expect(pool.size()).toBe(1);
    });

    it('refuses a timestamp outside the admission window, past or future, and admits one inside it', async () => {
        const stale = buildTransferTx({ chainId: 1337, version: 1, from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence: 500, timestamp: Date.now() - TX_TIMESTAMP_WINDOW_MS - 1000 });
        await expect(pool.add(stale)).rejects.toThrow('timestamp out of range');
        const ahead = buildTransferTx({ chainId: 1337, version: 1, from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence: 501, timestamp: Date.now() + TX_TIMESTAMP_WINDOW_MS + 1000 });
        await expect(pool.add(ahead)).rejects.toThrow('timestamp out of range');
        const fresh = buildTransferTx({ chainId: 1337, version: 1, from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence: 502, timestamp: Date.now() - TX_TIMESTAMP_WINDOW_MS + 5000 });
        await pool.add(fresh);
        expect(pool.size()).toBe(2);
        pool.remove([computeTxId(fresh)]);
        expect(pool.size()).toBe(1);
    });

    it('gives contract calls and upgrades the one-hour multisig window, every other type 30 s', async () => {
        expect(timestampWindowMs(TxType.CONTRACT_CALL)).toBe(MULTISIG_TIMESTAMP_WINDOW_MS);
        expect(timestampWindowMs(TxType.CONTRACT_UPGRADE)).toBe(MULTISIG_TIMESTAMP_WINDOW_MS);
        expect(timestampWindowMs(TxType.TRANSFER)).toBe(TX_TIMESTAMP_WINDOW_MS);
        expect(timestampWindowMs(TxType.CONTRACT)).toBe(TX_TIMESTAMP_WINDOW_MS);
        expect(timestampWindowMs(TxType.SBRIT_MINT)).toBe(TX_TIMESTAMP_WINDOW_MS);

        // A governance call signed by officers 20 minutes ago is admitted; the same age refuses a transfer
        const callParams = { chainId: 1337, version: 1, from: SENDER, to: RECEIVER, method: 'publishRules', data: { rules: {} }, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32) };
        const call = buildContractCallTx({ ...callParams, sequence: 600, timestamp: Date.now() - 20 * 60 * 1000 });
        await pool.add(call);
        expect(pool.has(computeTxId(call))).toBe(true);
        pool.remove([computeTxId(call)]);
        const tooOld = buildContractCallTx({ ...callParams, sequence: 601, timestamp: Date.now() - MULTISIG_TIMESTAMP_WINDOW_MS - 1000 });
        await expect(pool.add(tooOld)).rejects.toThrow('timestamp out of range');
        expect(pool.size()).toBe(1);
    });

    it('hands out transactions oldest first and they leave the pool', async () => {
        await pool.add(tx(2));
        await pool.add(tx(3));

        const taken = pool.take(2);

        expect(taken.map(e => e.tx.sequence)).toEqual([1, 2]);
        expect(taken.map(e => e.txid)).toEqual(taken.map(e => computeTxId(e.tx)));
        expect(taken[0].txid).toBe(computeTxId(firstTx));
        expect(pool.has(computeTxId(firstTx))).toBe(false);
        expect(pool.size()).toBe(1);

        expect(pool.take(5).map(e => e.tx.sequence)).toEqual([3]);
        expect(pool.take(1)).toEqual([]);
        expect(pool.size()).toBe(0);
    });

    it('refuses new transactions at the limit and evicts nothing', async () => {
        for (let i = 1; i <= POOL_LIMIT; i++) {
            await pool.add(tx(1000 + i));
        }
        expect(pool.size()).toBe(POOL_LIMIT);

        await expect(pool.add(tx(1000 + POOL_LIMIT + 1))).rejects.toThrow('Transaction pool is full');

        expect(pool.size()).toBe(POOL_LIMIT);
        expect(pool.take(1).map(e => e.tx.sequence)).toEqual([1001]);
    });

    it('reports its stats', () => {
        const stats = pool.getStats();
        expect(stats.size).toBe(POOL_LIMIT - 1);
        expect(stats.maxSize).toBe(POOL_LIMIT);
        expect(stats.oldestTxAge).toBeGreaterThanOrEqual(stats.newestTxAge);
    });

    it('setLimit applies a new limit from a config reload and keeps what is in the pool', async () => {
        pool.setLimit(POOL_LIMIT - 1);
        expect(pool.getStats().maxSize).toBe(POOL_LIMIT - 1);
        expect(pool.size()).toBe(POOL_LIMIT - 1);
        await expect(pool.add(tx(1000 + POOL_LIMIT + 2))).rejects.toThrow('Transaction pool is full');

        pool.setLimit(POOL_LIMIT);
        await pool.add(tx(1000 + POOL_LIMIT + 2));
        expect(pool.size()).toBe(POOL_LIMIT);
        expect(() => pool.setLimit(0)).toThrow('pool limit must be a positive integer');
    });
});
