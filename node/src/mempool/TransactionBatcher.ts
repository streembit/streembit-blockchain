// mempool/TransactionBatcher.ts

/**
 * Transaction Batcher
 *
 * Pulls sets out of the pool for the creator. Runs on every machine of the Accountable Node.
 *
 * The pool is the one queue: it holds every admitted transaction in arrival order, up to its limit. The batcher
 * holds at most one set at a time. It cuts the next set only when the creator has released the previous one:
 * it takes up to the set size (config sets.setSize) transactions from the pool; with fewer in the pool it waits
 * up to the set wait (sets.setWaitMs) from the first one for more, then cuts what is there. Both values are read
 * from the config at the moment they are used; the batcher keeps no copy. A transaction leaves the pool at the
 * cut. A set is fixed once cut: its membership and order never change. Every set carries a set number, increased
 * by one per set, for the logs.
 *
 * The set goes to the registered consumer (the engine service). The consumer releases the set when it is done with it;
 * a consumer that throws is logged and its set is released by the batcher. After the release the batcher cuts
 * the next set if the pool has transactions.
 */

import { EventEmitter, once } from 'node:events';
import type { DetachedSignatures, Transaction } from 'streembit-bc-types';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { logger } from '../common/util/logger';
import { getTransactionPool, type PooledTransaction } from './TransactionPool';
import { Sets } from '../common/services/config';

/**
 * A cut set: its number, its transactions in arrival order, and the "released" signal. The creator releases the
 * set when it is done with it: today once the set's block is committed and queued for sending; with acceptance,
 * once enough validators have acknowledged the block. The batcher cuts the next set after the release.
 */
export class TransactionSet extends EventEmitter {
    readonly setNumber: number;
    readonly transactions: Transaction[];
    // The transaction ids, in set order, as computed at pool admission; never recomputed on the creator
    readonly txids: string[];
    // The public keys and signatures of each transaction's signers, in set order, as the pool holds them
    readonly detached: DetachedSignatures[];
    private isReleased = false;
    private readonly releasedPromise: Promise<void>;

    constructor(setNumber: number, entries: PooledTransaction[]) {
        super();
        this.setNumber = setNumber;
        this.transactions = entries.map(e => e.tx);
        this.txids = entries.map(e => e.txid);
        this.detached = entries.map(e => e.detached);
        // The listener is registered now, so a release before anyone waits is not missed
        this.releasedPromise = once(this, 'released').then(() => undefined);
    }

    /** Fire the "released" signal. The first call counts; later calls do nothing. */
    release(): void {
        if (this.isReleased) {
            return;
        }
        this.isReleased = true;
        this.emit('released', this);
    }

    /** Resolves when the set has been released; at once if it already was. */
    released(): Promise<void> {
        return this.releasedPromise;
    }
}

export type SetConsumer = (set: TransactionSet) => Promise<void>;

export interface BatcherStats {
    // Set number of the set in flight, 0 when none
    inFlight: number;
    setsCut: number;
    timerPending: boolean;
    paused: boolean;
}

export class TransactionBatcher {
    private consumer: SetConsumer | null = null;
    private inFlight: TransactionSet | null = null;
    private cutTimer: NodeJS.Timeout | null = null;
    private paused = false;

    // Sets cut so far; the next set gets setsCut + 1
    private setsCut: number = 0;

    constructor() {
        eventBus.on(EVENTS.MEMPOOL_TRANSACTION, this.onTransactionAdmitted);
    }

    /**
     * Register the one consumer that receives every set. The engine service registers itself at startup.
     */
    registerSetConsumer(consumer: SetConsumer): void {
        if (this.consumer) {
            throw new Error('TransactionBatcher: set consumer already registered');
        }
        this.consumer = consumer;
        this.tryCut();
    }

    // The pool admitted a transaction: cut if a set is due, otherwise start the wait for more
    private readonly onTransactionAdmitted = (): void => {
        this.tryCut();
    };

    /**
     * Cut the next set if the creator is free and the pool has transactions. With fewer than the set size in the
     * pool the wait timer runs from the first transaction; at the set size, or when the timer fires, the set is cut.
     */
    private tryCut(): void {
        if (this.paused || this.inFlight || !this.consumer) {
            return;
        }
        const waiting = getTransactionPool().size();
        if (waiting === 0) {
            return;
        }
        const sets = Sets();
        if (waiting >= sets.setSize) {
            this.cut();
            return;
        }
        if (!this.cutTimer) {
            this.cutTimer = setTimeout(() => {
                this.cutTimer = null;
                this.onWaitElapsed();
            }, sets.setWaitMs);
        }
    }

    // Timer fired: cut what the pool holds, if the creator is still free
    private onWaitElapsed(): void {
        if (this.paused || this.inFlight || !this.consumer) {
            return;
        }
        if (getTransactionPool().size() > 0) {
            this.cut();
        }
    }

    /**
     * Take up to the set size of transactions from the pool, in arrival order, and hand them to the consumer as
     * one set. Never cuts an empty set.
     */
    private cut(): void {
        if (this.cutTimer) {
            clearTimeout(this.cutTimer);
            this.cutTimer = null;
        }
        const entries = getTransactionPool().take(Sets().setSize);
        if (entries.length === 0) {
            return;
        }

        this.setsCut += 1;
        const set = new TransactionSet(this.setsCut, entries);
        this.inFlight = set;
        void this.deliver(set);
    }

    /**
     * Hand the set to the consumer and wait for the set's "released" signal. A consumer that throws has not
     * released the set, so the batcher releases it. After the release the next set is cut if one is due.
     */
    private async deliver(set: TransactionSet): Promise<void> {
        try {
            await this.consumer!(set);
        } catch (error) {
            logger.error(`[TransactionBatcher] Set ${set.setNumber} failed: ${error instanceof Error ? error.message : String(error)}`);
            set.release();
        }
        await set.released();
        this.inFlight = null;
        this.tryCut();
    }

    /**
     * Stop cutting sets. The set in flight finishes; transactions keep being admitted into the pool.
     */
    pause(): void {
        this.paused = true;
    }

    resume(): void {
        this.paused = false;
        this.tryCut();
    }

    /**
     * Resolves once the set in flight, if any, has been released.
     */
    async idle(): Promise<void> {
        if (this.inFlight) {
            await this.inFlight.released();
        }
    }

    stats(): BatcherStats {
        return {
            inFlight: this.inFlight ? this.inFlight.setNumber : 0,
            setsCut: this.setsCut,
            timerPending: this.cutTimer !== null,
            paused: this.paused
        };
    }

    /**
     * Stop listening to the pool and drop the pending timer. For shutdown and tests.
     */
    destroy(): void {
        eventBus.off(EVENTS.MEMPOOL_TRANSACTION, this.onTransactionAdmitted);
        if (this.cutTimer) {
            clearTimeout(this.cutTimer);
            this.cutTimer = null;
        }
        this.consumer = null;
    }
}

/**
 * Global singleton instance (creator only)
 */
let instance: TransactionBatcher | null = null;

export function initTransactionBatcher(): TransactionBatcher {
    if (instance) {
        throw new Error('TransactionBatcher already initialized');
    }
    instance = new TransactionBatcher();
    return instance;
}

export function getTransactionBatcher(): TransactionBatcher {
    if (!instance) {
        throw new Error('TransactionBatcher not initialized');
    }
    return instance;
}

export function destroyTransactionBatcher(): void {
    if (instance) {
        instance.destroy();
        instance = null;
    }
}
