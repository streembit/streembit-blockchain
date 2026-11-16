/**
 * Key-Value Storage Port Interfaces
 *
 * Low-level interfaces for key-value storage operations.
 * Implementations must handle binary data and provide atomic operations.
 */

import { BatchOp } from 'streembit-bc-types';


export interface KVDatabase {
    /**
     * Get a value by key
     * @param key The storage key
     * @returns The value as Uint8Array, or undefined if not found
     */
    get(key: string): Promise<Uint8Array | undefined>;

    /**
     * Check if a key exists
     * @param key The storage key
     * @returns True if the key exists
     */
    has(key: string): Promise<boolean>;

    /**
     * Iterate over a range of keys
     * @param options Range options for iteration
     * @returns Async iterator of key-value pairs
     */
    iterate(options?: RangeOptions): AsyncIterableIterator<[string, Uint8Array]>;

    /**
     * Set a value for a key
     * @param key The storage key
     * @param value The value to store
     */
    put(key: string, value: Uint8Array): Promise<void>;

    /**
     * Delete a key
     * @param key The storage key
     */
    del(key: string): Promise<void>;

    /**
     * Batch multiple operations atomically
     * @param ops Array of batch operations
     */
    batch(ops: BatchOp[]): Promise<void>;

    /**
     * Clear all data (USE WITH CAUTION)
     * Only for testing/development
     */
    clear?(): Promise<void>;

    /**
     * Close the storage connection
     */
    close(): Promise<void>;
}

/**
 * Options for range queries
 */
export interface RangeOptions {
    /** Start key (inclusive) */
    gte?: string;
    /** Start key (exclusive) */
    gt?: string;
    /** End key (inclusive) */
    lte?: string;
    /** End key (exclusive) */
    lt?: string;
    /** Prefix to filter by */
    prefix?: string;
    /** Maximum number of results */
    limit?: number;
    /** Reverse iteration order */
    reverse?: boolean;
}

/**
 * Storage metrics for monitoring
 */
export interface StorageMetrics {
    reads: number;
    writes: number;
    deletes: number;
    batches: number;
    bytesRead: number;
    bytesWritten: number;
}
