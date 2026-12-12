/**
 * LevelDB Database interface
 *
 * Implements KVDatabase using LevelDB.
 * Provides atomic batch operations for writes.
 *
 * CRITICAL REQUIREMENTS:
 * 1. Batch writes must remain sequential; wait for completion before closing
 * 2. Binary keys: Convert Uint8Array to UTF-8 strings for LevelDB
 * 3. Prefix iteration: Use gte/lte window, not post-hoc filtering
 * 4. Proper close: Must await all operations before closing
 * 5. Backpressure: Must await batch operations, no concurrent batches
 * 6. Durability: every write (put, del, batch) is synced to disk before it returns (sync: true)
 */

import { Level } from 'level';

import {
    KVDatabase,
    RangeOptions,
    StorageMetrics
} from "../database"
import { BatchOp } from 'streembit-bc-types';

/**
 * LevelDB adapter configuration
 */
export interface LevelDBConfig {
    path: string;
    cacheSize?: number;      // Default: 8MB
    compression?: boolean;    // Default: true
    writeBufferSize?: number; // Default: 4MB
}

/**
 * LevelDB implementation of KVDatabase
 */
export class LevelDB implements KVDatabase {
    private db: Level<string, Buffer>;
    private config: Required<LevelDBConfig>;
    private metrics: StorageMetrics;
    private isOpen: boolean = false;
    private pendingBatch: Promise<void> | null = null; // Track in-flight batch

    constructor(config: LevelDBConfig) {
        this.config = {
            path: config.path,
            cacheSize: config.cacheSize || 8 * 1024 * 1024,
            compression: config.compression !== false,
            writeBufferSize: config.writeBufferSize || 4 * 1024 * 1024
        };

        this.metrics = {
            reads: 0,
            writes: 0,
            deletes: 0,
            batches: 0,
            bytesRead: 0,
            bytesWritten: 0
        };

        // Initialize LevelDB with string keys and Buffer values
        this.db = new Level(this.config.path, {
            keyEncoding: 'utf8',
            valueEncoding: 'buffer',
            cacheSize: this.config.cacheSize,
            compression: this.config.compression
        });
    }

    /**
     * Open the database connection
     */
    async open(): Promise<void> {
        if (!this.isOpen) {
            await this.db.open();
            this.isOpen = true;
        }
    }

    /**
     * Ensure database is open
     */
    private async ensureOpen(): Promise<void> {
        if (!this.isOpen) {
            await this.open();
        }
    }

    /**
     * Wait for any pending batch to complete
     */
    private async waitForPendingBatch(): Promise<void> {
        if (this.pendingBatch) {
            await this.pendingBatch;
        }
    }

    async get(key: string): Promise<Uint8Array | undefined> {
        await this.ensureOpen();
        await this.waitForPendingBatch(); // Ensure consistency

        this.metrics.reads++;

        // A key that does not exist gives undefined (level 9 and later; earlier versions threw LEVEL_NOT_FOUND)
        const value = await this.db.get(key);
        if (value === undefined) {
            return undefined;
        }
        this.metrics.bytesRead += value.length;
        return new Uint8Array(value);
    }

    async has(key: string): Promise<boolean> {
        const value = await this.get(key);
        return value !== undefined;
    }


    async *iterate(options?: RangeOptions): AsyncIterableIterator<[string, Uint8Array]> {
        await this.ensureOpen();
        await this.waitForPendingBatch();

        const iterOptions: any = {};

        // Handle prefix by converting to gte/lte window
        if (options?.prefix) {
            const prefixStr = options.prefix;
            iterOptions.gte = prefixStr;
            // Create upper bound by incrementing last byte
            const upperBound = Buffer.from(prefixStr, 'utf8');
            if (upperBound.length > 0) {
                upperBound[upperBound.length - 1]++;
                iterOptions.lt = upperBound.toString('utf8');
            }
        } else {
            // Use provided boundaries
            if (options?.gte) iterOptions.gte = options.gte;
            if (options?.gt) iterOptions.gt = options.gt;
            if (options?.lte) iterOptions.lte = options.lte;
            if (options?.lt) iterOptions.lt = options.lt;
        }

        if (options?.limit) iterOptions.limit = options.limit;
        if (options?.reverse) iterOptions.reverse = options.reverse;

        for await (const [key, value] of this.db.iterator(iterOptions)) {
            this.metrics.reads++;
            this.metrics.bytesRead += value.length;
            yield [key, new Uint8Array(value)];
        }
    }

    async put(key: string, value: Uint8Array): Promise<void> {
        await this.ensureOpen();
        await this.waitForPendingBatch();

        await this.db.put(key, Buffer.from(value), { sync: true });
        this.metrics.writes++;
        this.metrics.bytesWritten += value.length;
    }

    async del(key: string): Promise<void> {
        await this.ensureOpen();
        await this.waitForPendingBatch();

        await this.db.del(key, { sync: true });
        this.metrics.deletes++;
    }

    async batch(ops: BatchOp[]): Promise<void> {
        await this.ensureOpen();
        await this.waitForPendingBatch();

        // Create and execute batch with backpressure control
        const batch = this.db.batch();

        for (const op of ops) {
            const keyStr = op.key;
            if (op.type === 'put' && op.value) {
                batch.put(keyStr, Buffer.from(op.value));
                this.metrics.bytesWritten += op.value.length;
            } else if (op.type === 'del') {
                batch.del(keyStr);
            }
        }

        // Track the pending batch operation
        this.pendingBatch = batch.write({ sync: true });
        await this.pendingBatch;
        this.pendingBatch = null;

        this.metrics.batches++;
    }

    async clear(): Promise<void> {
        if (process.env.NODE_ENV !== 'test') {
            throw new Error('clear() is only available in test environment');
        }

        await this.ensureOpen();
        await this.waitForPendingBatch();
        await this.db.clear();
    }

    async close(): Promise<void> {
        // Wait for any pending operations
        await this.waitForPendingBatch();

        if (this.isOpen) {
            await this.db.close();
            this.isOpen = false;
        }
    }

    /**
     * Get storage metrics
     */
    getMetrics(): StorageMetrics {
        return { ...this.metrics };
    }
}