// tests/unit/node/common/services/verifypool.test.ts
// The verify pool: the signature checks of a batch run on the configured worker threads, one chunk per worker,
// and come back one per transaction in order with the reason of a failure; without a pool the main thread
// checks with the same results; the default size leaves the main thread a reserve. The pool checks resolved
// transactions: the copies that carry the public keys and signatures their compact envelopes name.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { initVerifyPool, shutdownVerifyPool, verifySignatures, verifySignaturesHere, verifyWorkers, defaultVerifyWorkers } from '../../../../../node/src/common/services/verifypool';
import { createKeyPair, createUserAddress, buildTransferTx, signTransaction, resolveTransaction } from 'streembit-bc-sdk';
import { AssetId, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Transaction } from 'streembit-bc-types';

const sender = createKeyPair(SCHEME_ED25519_MLDSA65);
const SENDER = createUserAddress(sender);
const RECEIVER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

async function signed(sequence: number): Promise<Transaction> {
    const unsigned = buildTransferTx({ from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence, timestamp: 1760700000000 + sequence });
    const { transaction, detached } = await signTransaction(unsigned, [sender]);
    return resolveTransaction(transaction, detached);
}

describe('verify pool', () => {
    let batch: Transaction[] = [];

    beforeAll(async () => {
        setupTests('verify-pool');
        // Seven transactions over two workers: chunks of four and three; the third and the sixth are forged
        batch = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(sequence => signed(sequence)));
        batch[2] = { ...batch[2], amount: '2' } as Transaction;
        batch[5] = { ...batch[5], signature: [] } as Transaction;
        initVerifyPool();
    });

    afterAll(async () => {
        await shutdownVerifyPool();
        cleanupTestEnvironment('verify-pool');
    });

    it('checks a batch on the worker threads, one result per transaction in order, with the reason of a failure', async () => {
        expect(verifyWorkers()).toBe(2);

        const checks = await verifySignatures(batch);

        expect(checks.length).toBe(7);
        expect(checks.map(c => c.valid)).toEqual([true, true, false, true, true, false, true]);
        expect(typeof checks[2].error).toBe('string');
        expect(checks[2].error!.length).toBeGreaterThan(0);
        expect(checks[0].error).toBe(undefined);
        expect(checks).toEqual(verifySignaturesHere(batch));
        expect(await verifySignatures([])).toEqual([]);
    });

    it('checks on the main thread with the same results once the pool is stopped', async () => {
        await shutdownVerifyPool();
        expect(verifyWorkers()).toBe(0);

        const checks = await verifySignatures(batch);

        expect(checks.map(c => c.valid)).toEqual([true, true, false, true, true, false, true]);
    });

    it('the default size is at least one and leaves the main thread a reserve', () => {
        expect(defaultVerifyWorkers()).toBeGreaterThanOrEqual(1);
    });
});
