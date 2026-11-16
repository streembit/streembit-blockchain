/**
 * In-Memory Storage Adapter
 *
 * Implements KVDatabase using an in-memory Map.
 * Useful for testing and development.
 */

import {
    RangeOptions,
    StorageMetrics,
    KVDatabase
} from '../database';
import { BatchOp } from 'streembit-bc-types';

/**
 * In-memory implementation of KVDatabase
 */
export class InMemoryDB implements KVDatabase {
    private store: Map<string, Uint8Array>;
    private metrics: StorageMetrics;

    constructor() {
        this.store = new Map();
        this.metrics = {
            reads: 0,
            writes: 0,
            deletes: 0,
            batches: 0,
            bytesRead: 0,
            bytesWritten: 0
        };
    }

    // ============ ReadPort Implementation ============

    async get(key: string): Promise<Uint8Array | undefined> {
        this.metrics.reads++;
        const value = this.store.get(key);

        if (value) {
            this.metrics.bytesRead += value.length;
            return value;
        }

        return undefined;
    }

    async has(key: string): Promise<boolean> {
        return this.store.has(key);
    }

    async *iterate(options?: RangeOptions): AsyncIterableIterator<[string, Uint8Array]> {
        const entries = Array.from(this.store.entries());

        // Sort entries by key
        entries.sort((a, b) => a[0].localeCompare(b[0]));

        // Apply reverse if requested
        if (options?.reverse) {
            entries.reverse();
        }

        let count = 0;
        const limit = options?.limit || Infinity;

        for (const [keyStr, value] of entries) {
            // Apply prefix filter
            if (options?.prefix && !keyStr.startsWith(options.prefix)) {
                continue;
            }

            // Apply range filters
            if (options?.gte && keyStr < options.gte) {
                continue;
            }
            if (options?.gt && keyStr <= options.gt) {
                continue;
            }
            if (options?.lte && keyStr > options.lte) {
                continue;
            }
            if (options?.lt && keyStr >= options.lt) {
                continue;
            }

            if (count >= limit) {
                break;
            }

            this.metrics.reads++;
            this.metrics.bytesRead += value.length;

            yield [keyStr, value];
            count++;
        }
    }

    // ============ WritePort Implementation ============

    async put(key: string, value: Uint8Array): Promise<void> {
        this.store.set(key, value);
        this.metrics.writes++;
        this.metrics.bytesWritten += value.length;
    }

    async del(key: string): Promise<void> {
        this.store.delete(key);
        this.metrics.deletes++;
    }

    async batch(ops: BatchOp[]): Promise<void> {
        for (const op of ops) {
            if (op.type === 'put' && op.value) {
                await this.put(op.key, op.value);
            } else if (op.type === 'del') {
                await this.del(op.key);
            }
        }

        this.metrics.batches++;
    }

    async clear(): Promise<void> {
        if (process.env.NODE_ENV !== 'test') {
            throw new Error('clear() is only available in test environment');
        }

        this.store.clear();
        this.metrics = {
            reads: 0,
            writes: 0,
            deletes: 0,
            batches: 0,
            bytesRead: 0,
            bytesWritten: 0
        };
    }

    async close(): Promise<void> {
        // No-op for in-memory adapter
    }

    /**
     * Get storage metrics
     */
    getMetrics(): StorageMetrics {
        return { ...this.metrics };
    }

    /**
     * Get the number of keys in storage
     */
    size(): number {
        return this.store.size;
    }

    /**
     * Export all data (for testing)
     */
    exportData(): Map<string, Uint8Array> {
        return new Map(this.store);
    }

    /**
     * Import data (for testing)
     */
    importData(data: Map<string, Uint8Array>): void {
        this.store = new Map(data);
    }
}
