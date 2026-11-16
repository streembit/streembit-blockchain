// mempool/TransactionPool.ts

/**
 * Transaction Pool Manager
 *
 * The one queue of waiting transactions on the creator: holds every admitted transaction in arrival order until
 * the batcher takes it into a set. Runs on the creator only. Service pattern with no DI - uses singletons for
 * storage/crypto.
 *
 * Per white paper:
 * - Transaction uniqueness via timestamp + sequence + salt
 * - Account-based model (no UTXO)
 *
 * Responsibilities:
 * - Deserialize JSON from the submit path
 * - Store transactions in memory and announce each admitted one, so the batcher can pull
 * - Refuse new transactions at the pool limit; a transaction in the pool is never evicted or expired
 */

import { Transaction, TxType } from 'streembit-bc-types';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { logger } from '../common/util/logger';
import eventBus, { EVENTS, type SubmitTransactionPayload } from 'streembit-bc-events';
import { computeTxId } from 'streembit-bc-sdk';
import { deserializeTransaction } from '../core/transaction/Transaction';
import { Network, ChainId, Sets } from '../common/services/config';

// Default configuration values
const DEFAULT_MAX_SIZE = 10000;        // Maximum transactions in pool, when the config cannot be read
export const DEFAULT_MAX_TX_SIZE = 100000;    // 100KB per transaction, the admission cap; a set is at most setSize times this

// Admission window on the transaction timestamp, judged once here on the creator's clock: a wallet signs with
// "now", so a transaction older than this, or this far in the future, is refused and the wallet re-signs.
// Judged nowhere else, so the creator's and the validator's verdicts never depend on a clock.
export const TX_TIMESTAMP_WINDOW_MS = 30_000;
// Contract calls and upgrades can be multisig: officers sign the timestamp set at creation over time, and the
// pending record lives one hour, so these types get the same hour
export const MULTISIG_TIMESTAMP_WINDOW_MS = 60 * 60 * 1000;
const MULTISIG_TX_TYPES: TxType[] = [TxType.CONTRACT_CALL, TxType.CONTRACT_UPGRADE, TxType.BOOTSTRAP_CALL];

/** The admission window of a transaction type on its timestamp */
export function timestampWindowMs(type: TxType): number {
    return MULTISIG_TX_TYPES.includes(type) ? MULTISIG_TIMESTAMP_WINDOW_MS : TX_TIMESTAMP_WINDOW_MS;
}

interface MempoolConfig {
    maxSize: number;
    maxTxSize: number;
}

/** A transaction in the pool with its id, computed once at admission and carried with it from then on */
export interface PooledTransaction {
    txid: string;
    tx: Transaction;
}

/**
 * TransactionPool manages pending transactions using service pattern
 * Acts as a simple queue, leaving validation to the Engine
 */
export class TransactionPool {
    // Core storage - Map ensures O(1) operations
    private readonly pool: Map<string, Transaction> = new Map();
    private readonly admitTimes: Map<string, number> = new Map();

    // Canonical ordering by timestamp for deterministic iteration
    private readonly byTimestamp: Map<number, Set<string>> = new Map();

    // Config
    private config!: MempoolConfig;
    private chainId!: number;
    private network: string;

    // Track initialization time for debugging
    private readonly initTime: number = Date.now();

    constructor() {
        // Get network from environment or default to devnet
        this.network = Network();
        this.loadConfig();
        this.setupEventListeners();
    }

    /**
     * Load configuration from config file (like registry.ts does); the pool limit is sets.poolLimit
     */
    private loadConfig(): void {
        this.config = {
            maxSize: DEFAULT_MAX_SIZE,
            maxTxSize: DEFAULT_MAX_TX_SIZE
        };
        try {
            this.chainId = ChainId();
            this.config.maxSize = Sets().poolLimit;

            logger.info('TransactionPool initialized', {
                network: this.network,
                chainId: this.chainId,
                maxSize: this.config.maxSize,
                maxTxSize: this.config.maxTxSize
            });
        } catch (error) {
            // Use defaults if config fails
            logger.error('Failed to load config, using defaults', { error: String(error) });
        }
    }

    /**
     * Setup event listeners
     */
    private setupEventListeners(): void {
        eventBus.on(EVENTS.TRANSACTION_SUBMIT, this.onSubmit);
    }

    // Submissions from the CLI and the public API
    private readonly onSubmit = (request: SubmitTransactionPayload): void => {
        void this.handleCLISubmission(request.requestId, request.txJson);
    };

    /**
     * Handle transaction submission from CLI
     * Deserializes JSON and adds to pool
     */
    async handleCLISubmission(requestId: string, txJson: string): Promise<void> {
        let tx: Transaction | null = null;
        let txId: string | null = null;

        try {
            // Deserialize JSON to Transaction object
            tx = deserializeTransaction(txJson);

            // The one computation of the id on the creator's side of the pool; it travels with the transaction
            txId = computeTxId(tx);

            // Basic structure validation (just check required fields exist)
            // Salt must be provided by client - we don't generate it
            if (!tx.from || !tx.timestamp || !tx.salt) {
                throw new Error('Missing required transaction fields');
            }

            // Add to pool
            await this.add(tx, txId);

        } catch (error) {
            // Log with full transaction context for debugging
            logger.error('Failed to add transaction from CLI', {
                requestId,
                txId: txId ?? 'unknown',
                type: tx?.type ?? 'unknown',
                from: tx?.from ?? 'unknown',
                txJsonSize: txJson.length,
                timeSinceInit: Date.now() - this.initTime,
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined
            });

            // Emit failure response to CLI
            eventBus.emit(EVENTS.TRANSACTION_RESPONSE, {
                requestId,
                success: false,
                errors: [String(error)]
            });
        }
    }

    /**
     * Add transaction to pool
     * Only does basic checks - Engine handles business validation
     */
    async add(tx: Transaction, knownTxId?: string): Promise<void> {
        // Deterministic transaction ID, computed here only when the caller did not already
        const txId = knownTxId ?? computeTxId(tx);

        // Check if already in pool
        if (this.pool.has(txId)) {
            throw new Error(`Transaction ${txId} already in pool`);
        }

        // Timestamp within the admission window of its type, on this node's clock
        const age = Date.now() - tx.timestamp;
        const window = timestampWindowMs(tx.type);
        if (!Number.isFinite(age) || Math.abs(age) > window) {
            throw new Error(`timestamp out of range: ${tx.timestamp} is ${Math.round(age / 1000)} s from now, the window for ${tx.type} is ${window / 1000} s`);
        }

        // Check size limit
        const txBytes = encodeDeterministicJSON(tx);
        if (txBytes.length > this.config.maxTxSize) {
            // Log detailed breakdown BEFORE throwing
            const contractPath = (tx as any).contractCodePath;
            logger.error('Transaction size limit exceeded', {
                txId,
                type: tx.type,
                from: tx.from,
                actualSize: txBytes.length,
                maxSize: this.config.maxTxSize,
                exceedsBy: txBytes.length - this.config.maxTxSize,
                contractCodePath: contractPath ?? undefined,
                timestamp: tx.timestamp
            });
            throw new Error(`Transaction too large: ${txBytes.length} > ${this.config.maxTxSize}`);
        }

        // Pool limit: refuse, never evict. Every transaction in the pool is in a set or in the queue.
        if (this.pool.size >= this.config.maxSize) {
            throw new Error('Transaction pool is full');
        }

        // Check for duplicate timestamp from same sender
        const existing = this.getByTimestamp(tx.timestamp);
        for (const existingId of existing) {
            const existingTx = this.pool.get(existingId);
            if (existingTx && existingTx.from === tx.from) {
                throw new Error('Duplicate transaction: same sender + timestamp');
            }
        }

        // TODO: Check if txId already exists in blockchain (not just mempool)
        // This requires querying the blockchain storage

        // Add to pool
        this.pool.set(txId, tx);
        this.admitTimes.set(txId, Date.now());

        // Update timestamp index
        if (!this.byTimestamp.has(tx.timestamp)) {
            this.byTimestamp.set(tx.timestamp, new Set());
        }
        this.byTimestamp.get(tx.timestamp)!.add(txId);

        // Announce the admitted transaction; the batcher pulls it into a set when the creator is free
        eventBus.emit(EVENTS.MEMPOOL_TRANSACTION, tx);
    }

    /**
     * Take up to `limit` transactions out of the pool, oldest first in arrival order. Used by the batcher to cut
     * a set; a taken transaction has left the pool.
     */
    take(limit: number): PooledTransaction[] {
        const taken: PooledTransaction[] = [];
        const txIds: string[] = [];
        for (const [txId, tx] of this.pool) {
            if (taken.length >= limit) {
                break;
            }
            taken.push({ txid: txId, tx });
            txIds.push(txId);
        }
        this.remove(txIds);
        return taken;
    }


    /**
     * Get transactions for processing (canonical order by timestamp)
     */
    peek(limit: number): Transaction[] {
        // Get all transactions sorted by timestamp (deterministic order)
        const transactions: Transaction[] = [];
        const sortedTimestamps = Array.from(this.byTimestamp.keys()).sort((a, b) => a - b);

        for (const timestamp of sortedTimestamps) {
            const txIds = this.byTimestamp.get(timestamp);
            if (txIds) {
                for (const txId of txIds) {
                    const tx = this.pool.get(txId);
                    if (tx) {
                        transactions.push(tx);
                        if (transactions.length >= limit) {
                            return transactions;
                        }
                    }
                }
            }
        }

        return transactions;
    }

    /**
     * Remove specific transactions (after block inclusion)
     */
    remove(txIds: string[]): void {
        for (const txId of txIds) {
            const tx = this.pool.get(txId);
            if (tx) {
                // Remove from main pool
                this.pool.delete(txId);
                this.admitTimes.delete(txId);

                // Remove from timestamp index
                const timestampSet = this.byTimestamp.get(tx.timestamp);
                if (timestampSet) {
                    timestampSet.delete(txId);
                    if (timestampSet.size === 0) {
                        this.byTimestamp.delete(tx.timestamp);
                    }
                }

                //logger.debug('TransactionPool: Transaction removed', { txId });
            }
        }
    }

    /**
     * Get pool size
     */
    size(): number {
        return this.pool.size;
    }

    /**
     * Apply a new pool limit from a config reload. Transactions already in the pool stay; above the new limit
     * new ones are refused until the batcher takes enough.
     */
    setLimit(maxSize: number): void {
        if (!Number.isInteger(maxSize) || maxSize < 1) {
            throw new Error(`TransactionPool: pool limit must be a positive integer, got ${maxSize}`);
        }
        if (maxSize !== this.config.maxSize) {
            logger.info(`[TransactionPool] pool limit changed from ${this.config.maxSize} to ${maxSize}`);
            this.config.maxSize = maxSize;
        }
    }

    /**
     * Check if transaction exists
     */
    has(txId: string): boolean {
        return this.pool.has(txId);
    }

    /**
     * Get transaction by ID
     */
    get(txId: string): Transaction | undefined {
        return this.pool.get(txId);
    }

    /**
     * Get all transaction IDs
     */
    getTxIds(): string[] {
        return Array.from(this.pool.keys());
    }

    /**
     * Clear entire pool
     */
    clear(): void {
        const size = this.pool.size;
        this.pool.clear();
        this.admitTimes.clear();
        this.byTimestamp.clear();

        if (size > 0) {
            logger.info('Transaction pool cleared', { cleared: size });
        }
    }

    /**
     * Get transactions by timestamp
     */
    private getByTimestamp(timestamp: number): Set<string> {
        return this.byTimestamp.get(timestamp) || new Set();
    }

    /**
     * Get simple stats about the pool
     */
    getStats(): { size: number; maxSize: number; oldestTxAge: number; newestTxAge: number } {
        const now = Date.now();
        const ages: number[] = [];

        for (const [_txId, admitTime] of this.admitTimes) {
            ages.push(now - admitTime);
        }

        return {
            size: this.pool.size,
            maxSize: this.config.maxSize,
            oldestTxAge: ages.length > 0 ? Math.max(...ages) : 0,
            newestTxAge: ages.length > 0 ? Math.min(...ages) : 0
        };
    }

    /**
     * Destroy pool (cleanup)
     */
    destroy(): void {
        this.clear();
        eventBus.off(EVENTS.TRANSACTION_SUBMIT, this.onSubmit);
        logger.info('TransactionPool destroyed');
    }
}

/**
 * Global singleton instance
 */
let instance: TransactionPool | null = null;

/**
 * Initialize the global transaction pool
 */
export function initTransactionPool(): TransactionPool {
    if (instance) {
        throw new Error('TransactionPool already initialized');
    }

    instance = new TransactionPool();
    return instance;
}

/**
 * Get the global transaction pool instance
 */
export function getTransactionPool(): TransactionPool {
    if (!instance) {
        throw new Error('TransactionPool not initialized');
    }
    return instance;
}

/**
 * Destroy the global instance (for testing)
 */
export function destroyTransactionPool(): void {
    if (instance) {
        instance.destroy();
        instance = null;
    }
}