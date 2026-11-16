/**
 * Verify pool - the user signature checks on worker threads
 *
 * A signature check costs about 0.9 ms of pure JavaScript and the checks of a set are independent, so they
 * are spread over a pool of worker threads (piscina): the transactions are split into one chunk per worker,
 * checked in parallel, and the results come back in order. Everything else of a set (the pass, the signing,
 * the peer authentication) stays on the main thread.
 *
 * Used at intake (one transaction per request), by the validator before the pass over a set, and by a
 * receiving node before applying a block. The pass then runs with the signatures verified. Without a pool
 * (sets.verifyWorkers 0, or a process that never initialized one, like the bootstrap script) and whenever the
 * pool fails, the main thread checks the signatures itself: a pool failure slows a node, never stops it.
 */

import * as path from 'node:path';
import * as os from 'node:os';
import { Piscina } from 'piscina';
import type { Transaction } from 'streembit-bc-types';
import { validateTransactionSignatures } from '../../core/transaction/validators/signatureValidator';
import { Sets } from './config';
import { logger } from '../util/logger';

/** The result of one transaction's signature check; error is the reason when invalid */
export interface SignatureCheck {
    valid: boolean;
    error?: string;
}

let pool: Piscina | null = null;
let workers = 0;

/**
 * The default pool size: Node reports hardware threads (availableParallelism), about twice the physical cores,
 * so half of it stands for the cores, minus a reserve of four for the main thread, libuv's pool, the garbage
 * collector and the OS; at least one.
 */
export function defaultVerifyWorkers(): number {
    return Math.max(1, Math.floor(os.availableParallelism() / 2) - 4);
}

/** The signature checks on the calling thread */
export function verifySignaturesHere(transactions: Transaction[]): SignatureCheck[] {
    return transactions.map(tx => {
        const result = validateTransactionSignatures(tx);
        return result.valid ? { valid: true } : { valid: false, error: result.error?.message ?? 'Signature validation failed' };
    });
}

/**
 * Start the pool with sets.verifyWorkers threads; 0 means no pool, the main thread checks. The worker file
 * sits next to this one, with this file's extension (.ts under tsx, .js in the build); a worker thread
 * inherits this process's Node options (worker_threads default), so it loads the same way.
 */
export function initVerifyPool(): void {
    const size = Sets().verifyWorkers;
    if (size === 0) {
        pool = null;
        workers = 0;
        logger.info('[VerifyPool] No worker threads configured: signatures are checked on the main thread');
        return;
    }
    const filename = path.join(__dirname, `verifyworker${path.extname(__filename)}`);
    pool = new Piscina({ filename, minThreads: size, maxThreads: size, idleTimeout: Infinity });
    workers = size;
    pool.on('error', (error: unknown) => {
        logger.error(`[VerifyPool] worker error: ${error instanceof Error ? error.message : String(error)}`);
    });
    logger.info(`[VerifyPool] ${size} worker thread(s) started for signature checks (${filename})`);
}

/** Number of worker threads, 0 without a pool */
export function verifyWorkers(): number {
    return workers;
}

/**
 * Check the signatures of the transactions, one chunk per worker in parallel; results in the transactions'
 * order. Falls back to the main thread when there is no pool or the pool fails.
 */
export async function verifySignatures(transactions: Transaction[]): Promise<SignatureCheck[]> {
    if (!pool || transactions.length === 0) {
        return verifySignaturesHere(transactions);
    }
    const chunkSize = Math.ceil(transactions.length / workers);
    const chunks: Transaction[][] = [];
    for (let i = 0; i < transactions.length; i += chunkSize) {
        chunks.push(transactions.slice(i, i + chunkSize));
    }
    try {
        const parts = await Promise.all(chunks.map(chunk => pool!.run(chunk) as Promise<SignatureCheck[]>));
        return parts.flat();
    } catch (error) {
        logger.warn(`[VerifyPool] pool failed, checking ${transactions.length} signature(s) on the main thread: ${error instanceof Error ? error.message : String(error)}`);
        return verifySignaturesHere(transactions);
    }
}

/** Stop the worker threads; tasks already started finish first */
export async function shutdownVerifyPool(): Promise<void> {
    if (pool) {
        const closing = pool;
        pool = null;
        workers = 0;
        await closing.close({ force: true });
        logger.info('[VerifyPool] worker threads stopped');
    }
}
