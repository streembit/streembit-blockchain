// tests/unit/node/mempool/TransactionPool.test.ts
// The pool is the one queue: it announces every admitted transaction, keeps it until taken, hands transactions
// out oldest first in arrival order, refuses duplicates and new transactions at its limit, and reports its stats.
// Every transaction is held with the public keys and signatures submitted beside it, and the size limit counts both:
// 64KB for a transaction that carries no contract code, 200KB for a deployment or an upgrade.

import { describe, it, expect, beforeAll, afterAll } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../node/src/core/transaction/Transaction';
import { initTransactionPool, destroyTransactionPool, TX_TIMESTAMP_WINDOW_MS, MULTISIG_TIMESTAMP_WINDOW_MS, MAX_TX_SIZE, MAX_ORDINARY_TX_SIZE, timestampWindowMs, maxTxSize, type TransactionPool } from '../../../../node/src/mempool/TransactionPool';
import nodeEvents, { NODE_EVENTS } from '../../../../node/src/common/services/nodeevents';
import { createKeyPair, createUserAddress, buildTransferTx, buildContractCallTx, computeTxId, signTransaction } from 'streembit-bc-sdk';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { AssetId, TxType, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { DetachedSignatures, Transaction } from 'streembit-bc-types';

// Timestamps inside the pool's admission window: "now" at load plus the sequence, distinct per transaction
const TIMESTAMP = Date.now();
const POOL_LIMIT = 10000;
const senderKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
const SENDER = createUserAddress(senderKeys);
// The pool reads nothing of the detached part: the unsigned transactions of these tests carry an empty one
const NO_DETACHED: DetachedSignatures = { publicKeys: {}, signatures: {} };
const RECEIVER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

/** A detached part of at least the given size */
function padded(bytes: number): DetachedSignatures {
    return { publicKeys: {}, signatures: { ['ab'.repeat(32)]: ['A'.repeat(bytes)] } };
}

function tx(sequence: number): Transaction {
    return buildTransferTx({ from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP + sequence });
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
        await pool.add(firstTx, NO_DETACHED);

        expect(pool.has(computeTxId(firstTx))).toBe(true);
        expect(pool.size()).toBe(1);
        expect(announced).toEqual([firstTx]);
    });

    it('refuses a duplicate', async () => {
        await expect(pool.add(firstTx, NO_DETACHED)).rejects.toThrow('already in pool');
        await expect(pool.add(tx(1), NO_DETACHED)).rejects.toThrow('same sender + timestamp');
        expect(pool.size()).toBe(1);
    });

    it('refuses a timestamp outside the admission window, past or future, and admits one inside it', async () => {
        const stale = buildTransferTx({ from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence: 500, timestamp: Date.now() - TX_TIMESTAMP_WINDOW_MS - 1000 });
        await expect(pool.add(stale, NO_DETACHED)).rejects.toThrow('timestamp out of range');
        const ahead = buildTransferTx({ from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence: 501, timestamp: Date.now() + TX_TIMESTAMP_WINDOW_MS + 1000 });
        await expect(pool.add(ahead, NO_DETACHED)).rejects.toThrow('timestamp out of range');
        const fresh = buildTransferTx({ from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence: 502, timestamp: Date.now() - TX_TIMESTAMP_WINDOW_MS + 5000 });
        await pool.add(fresh, NO_DETACHED);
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
        const callParams = { from: SENDER, to: RECEIVER, method: 'publishRules', data: { rules: {} }, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32) };
        const call = buildContractCallTx({ ...callParams, sequence: 600, timestamp: Date.now() - 20 * 60 * 1000 });
        await pool.add(call, NO_DETACHED);
        expect(pool.has(computeTxId(call))).toBe(true);
        pool.remove([computeTxId(call)]);
        const tooOld = buildContractCallTx({ ...callParams, sequence: 601, timestamp: Date.now() - MULTISIG_TIMESTAMP_WINDOW_MS - 1000 });
        await expect(pool.add(tooOld, NO_DETACHED)).rejects.toThrow('timestamp out of range');
        expect(pool.size()).toBe(1);
    });

    it('holds a submitted transaction with its detached part, hands both out together, and answers a refused submission', async () => {
        const submission = await signTransaction(tx(700), [senderKeys]);
        const txid = computeTxId(submission.transaction);
        const responses: Array<{ requestId: string; success: boolean; errors?: string[] }> = [];
        const onResponse = (response: { requestId: string; success: boolean; errors?: string[] }): void => { responses.push(response); };
        eventBus.on(EVENTS.TRANSACTION_RESPONSE, onResponse);
        try {
            nodeEvents.emit(NODE_EVENTS.TRANSACTION_SUBMIT, 'request-1', submission, txid);
            await new Promise(resolve => setImmediate(resolve));
            expect(pool.has(txid)).toBe(true);
            expect(pool.get(txid)).toBe(submission.transaction);
            expect(responses).toEqual([]);

            // The same submission again is refused, and the submitter is answered by its request id
            nodeEvents.emit(NODE_EVENTS.TRANSACTION_SUBMIT, 'request-2', submission, txid);
            await new Promise(resolve => setImmediate(resolve));
            expect(responses.length).toBe(1);
            expect(responses[0].requestId).toBe('request-2');
            expect(responses[0].success).toBe(false);
            expect(responses[0].errors![0]).toContain('already in pool');
        } finally {
            eventBus.off(EVENTS.TRANSACTION_RESPONSE, onResponse);
        }

        // The entry taken from the pool carries the detached part it was submitted with
        pool.remove([computeTxId(firstTx)]);
        const [taken] = pool.take(1);
        expect(taken).toEqual({ txid, tx: submission.transaction, detached: submission.detached });
        expect(pool.size()).toBe(0);
        await pool.add(firstTx, NO_DETACHED);
    });

    it('counts the detached part in the size limit', async () => {
        const large = tx(701);
        await expect(pool.add(large, padded(MAX_ORDINARY_TX_SIZE))).rejects.toThrow('Transaction too large');
        expect(pool.has(computeTxId(large))).toBe(false);
        expect(pool.size()).toBe(1);
    });

    it('gives the transactions that carry contract code the 200KB limit, every other type 64KB', async () => {
        expect(maxTxSize(TxType.CONTRACT)).toBe(MAX_TX_SIZE);
        expect(maxTxSize(TxType.CONTRACT_UPGRADE)).toBe(MAX_TX_SIZE);
        expect(maxTxSize(TxType.BOOTSTRAP_DEPLOY)).toBe(MAX_TX_SIZE);
        expect(maxTxSize(TxType.TRANSFER)).toBe(MAX_ORDINARY_TX_SIZE);
        expect(maxTxSize(TxType.CONTRACT_CALL)).toBe(MAX_ORDINARY_TX_SIZE);
        expect(maxTxSize(TxType.BOOTSTRAP_CALL)).toBe(MAX_ORDINARY_TX_SIZE);
        expect(maxTxSize(TxType.SBRIT_MINT)).toBe(MAX_ORDINARY_TX_SIZE);

        // A contract call of a deployment's size is refused, with its type's limit in the reason
        const call = buildContractCallTx({ from: SENDER, to: RECEIVER, method: 'publishRules', data: { rules: {} }, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32), sequence: 710, timestamp: Date.now() });
        await expect(pool.add(call, padded(100000))).rejects.toThrow(`> ${MAX_ORDINARY_TX_SIZE}, the limit for contract_call`);
        expect(pool.has(computeTxId(call))).toBe(false);

        // A deployment of the same size is admitted; one above the 200KB limit is refused
        const deployment = { ...tx(711), type: TxType.CONTRACT } as Transaction;
        await pool.add(deployment, padded(100000));
        expect(pool.has(computeTxId(deployment))).toBe(true);
        pool.remove([computeTxId(deployment)]);
        const tooLarge = { ...tx(712), type: TxType.CONTRACT } as Transaction;
        await expect(pool.add(tooLarge, padded(MAX_TX_SIZE))).rejects.toThrow(`> ${MAX_TX_SIZE}, the limit for contract`);
        expect(pool.size()).toBe(1);
    });

    it('hands out transactions oldest first and they leave the pool', async () => {
        await pool.add(tx(2), NO_DETACHED);
        await pool.add(tx(3), NO_DETACHED);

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
            await pool.add(tx(1000 + i), NO_DETACHED);
        }
        expect(pool.size()).toBe(POOL_LIMIT);

        await expect(pool.add(tx(1000 + POOL_LIMIT + 1), NO_DETACHED)).rejects.toThrow('Transaction pool is full');

        expect(pool.size()).toBe(POOL_LIMIT);
        expect(pool.take(1).map(e => e.tx.sequence)).toEqual([1001]);
    });

    it('reports its stats', () => {
        const stats = pool.getStats();
        expect(stats.size).toBe(POOL_LIMIT - 1);
        expect(stats.maxSize).toBe(POOL_LIMIT);
        expect(stats.oldestTxAge).toBeGreaterThanOrEqual(stats.newestTxAge);
    });
});
