/**
 * Storage Factory
 * 
 * Factory for creating storage adapters based on configuration.
 * Returns both KVPort and Journal interfaces.
 */


import { KVDatabase } from './database';
import { LevelDB, LevelDBConfig } from './databases/LevelDb';
import { InMemoryDB } from './databases/InMemoryDb';

/**
 * Storage type options
 */
export type StorageType = 'leveldb' | 'memory';

/**
 * Storage configuration
 */
export interface StorageConfig {
    type: StorageType;
    leveldb?: LevelDBConfig;
}


/**
 * Create storage adapter based on type
 * 
 * @param type Storage type ('leveldb' or 'memory')
 * @param options Type-specific configuration
 * @returns Storage instance with KVPort and Journal
 */
export async function makeStorage(
    type: StorageType,
    options?: Partial<StorageConfig>
): Promise<KVDatabase> {
    switch (type) {
        case 'leveldb': {
            if (!options?.leveldb?.path) {
                throw new Error('LevelDB requires a path configuration');
            }

            const db = new LevelDB(options.leveldb);
            await db.open();

            return db;
        }

        case 'memory': {
            const memdb = new InMemoryDB();
            return memdb;
        }

        default:
            throw new Error(`Unknown storage type: ${type}`);
    }
}

/**
 * Create storage from configuration
 */
export async function createStorageFromConfig(config: StorageConfig): Promise<KVDatabase> {
    return makeStorage(config.type, config);
}

/**
 * Default storage configurations
 */
export const DefaultStorageConfigs = {
    /**
     * Development configuration using in-memory storage
     */
    development: (): StorageConfig => ({
        type: 'memory'
    }),

    /**
     * Test configuration using in-memory storage
     */
    test: (): StorageConfig => ({
        type: 'memory'
    }),

    /**
     * Production configuration using LevelDB
     */
    production: (dataDir: string): StorageConfig => ({
        type: 'leveldb',
        leveldb: {
            path: dataDir,
            cacheSize: 32 * 1024 * 1024,    // 32MB cache
            compression: true,
            writeBufferSize: 16 * 1024 * 1024 // 16MB write buffer
        }
    }),

    /**
     * DevNet configuration
     */
    devnet: (dataDir: string): StorageConfig => ({
        type: 'leveldb',
        leveldb: {
            path: dataDir,
            cacheSize: 8 * 1024 * 1024,     // 8MB cache
            compression: true,
            writeBufferSize: 4 * 1024 * 1024 // 4MB write buffer
        }
    }),

    /**
     * TestNet configuration
     */
    testnet: (dataDir: string): StorageConfig => ({
        type: 'leveldb',
        leveldb: {
            path: dataDir,
            cacheSize: 16 * 1024 * 1024,    // 16MB cache
            compression: true,
            writeBufferSize: 8 * 1024 * 1024 // 8MB write buffer
        }
    }),

    /**
     * MainNet configuration
     */
    mainnet: (dataDir: string): StorageConfig => ({
        type: 'leveldb',
        leveldb: {
            path: dataDir,
            cacheSize: 64 * 1024 * 1024,     // 64MB cache
            compression: true,
            writeBufferSize: 32 * 1024 * 1024 // 32MB write buffer
        }
    })
};

/**
 * Helper to get storage config by network name
 */
export function getStorageConfigForNetwork(
    network: 'devnet' | 'testnet' | 'mainnet',
    dataDir: string
): StorageConfig {
    return DefaultStorageConfigs[network](dataDir);
}