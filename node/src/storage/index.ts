/**
 * Storage Module Entry Point
 * 
 * Exports all storage-related functionality for the Streembit blockchain.
 */


// Port interfaces
export {
  type RangeOptions,
  type StorageMetrics
} from './database';

// Factory functions
export {
    makeStorage,
    createStorageFromConfig,
    DefaultStorageConfigs,
    getStorageConfigForNetwork,
    type StorageType,
    type StorageConfig
} from './factory';

// --- Active storage singleton (service pattern) ---
import { AsyncLocalStorage } from 'node:async_hooks';
import type { KVDatabase, RangeOptions } from './database';
import { deserializeBlock } from '../core/block/Block';
import type { Block, BlockIndex, BatchOp, DetachedSignatures, SignatureEnvelope, SignerPublicKey } from 'streembit-bc-types';
import { NSkey, GENESIS_PARENT_HASH } from 'streembit-bc-types';
import { decodeDeterministic, decodeDeterministicJSON, readSignatureBytes, bytesToHex } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../common/errors';
import { StateView } from './StateView';

export { StateView } from './StateView';
export type { StateReader, StateLogEntry, FeeEntry, MergeResult } from './StateView';

let activeDB: KVDatabase | null = null;

// --- The pass: the state view every read consults and every write goes through ---
// A pass (one block being applied) runs inside runPass(view, fn). Within it, get and has read through the view
// (its layer, then the committed store); put, del, batch and iterate are refused, so a write the overlay missed
// fails in the pass instead of reaching the disk. The commit runs after the pass, outside this context.
const passContext = new AsyncLocalStorage<StateView>();

/** A block layer over the committed store: the view a pass runs on */
export function newBlockView(): StateView {
    const active = ensureConfigured();
    return new StateView({ get: (key: string) => active.get(key) });
}

/** Run fn as a pass on the view; nested for a transaction's savepoint (view.child()) */
export function runPass<T>(view: StateView, fn: () => Promise<T>): Promise<T> {
    return passContext.run(view, fn);
}

/** The view of the running pass, undefined outside a pass */
export function currentView(): StateView | undefined {
    return passContext.getStore();
}

/** The view of the running pass; a state write outside a pass is an error */
export function requireView(): StateView {
    const view = passContext.getStore();
    if (!view) {
        throw new AppError(ErrorCode.ERR_INTERNAL, 'No state view: state is written only inside a pass');
    }
    return view;
}

function refuseInPass(operation: string): void {
    if (passContext.getStore()) {
        throw new AppError(ErrorCode.ERR_INTERNAL, `Storage ${operation} inside a pass: every write goes through the state view`, { operation });
    }
}

/** Configure once at bootstrap (app/appstart.ts) */
export function configureStorage(database: KVDatabase) {
    activeDB = database;
}

function ensureConfigured(): KVDatabase {
    if (!activeDB) {
        throw new AppError(
            ErrorCode.ERR_STORAGE_NOT_CONFIGURED,
            'Storage not configured',
            { hint: 'Call configureStorage() at bootstrap' }
        );
    }
    else {
        return activeDB;
    }
}

/** Convenience facades used by the rest of the codebase (no DI at callsites); reads consult the running pass's view */
export async function get(key: string) {
    const view = passContext.getStore();
    if (view) {
        return view.get(key);
    }
    const active = ensureConfigured();
    return active.get(key);
}
/**
 * The value of one key, decoded for reading: the object or array when the stored text is a JSON object or array
 * (a block, a record, a list), otherwise the text exactly as stored (an amount, a count, a hash), and lowercase
 * hex when the stored bytes are not text. Throws ERR_KEY_NOT_FOUND
 * when the store holds no such key.
 */
export async function readValue(key: string): Promise<unknown> {
    const raw = await get(key);
    if (!raw) {
        throw new AppError(ErrorCode.ERR_KEY_NOT_FOUND, `The store holds no key ${key}`, { key });
    }
    let text: string;
    try {
        text = decodeDeterministic(raw);
    } catch {
        return bytesToHex(raw);
    }
    try {
        const parsed: unknown = JSON.parse(text);
        return parsed !== null && typeof parsed === 'object' ? parsed : text;
    } catch {
        return text;
    }
}
export async function has(key: string) {
    const view = passContext.getStore();
    if (view) {
        return view.has(key);
    }
    const active = ensureConfigured();
    return active.has(key);
}
export async function iterate(opts?: RangeOptions) {
    refuseInPass('iterate');
    const active = ensureConfigured();
    return active.iterate(opts);
}
export async function put(key: string, value: Uint8Array) {
    refuseInPass('put');
    const active = ensureConfigured();
    return active.put(key, value);
}
export async function del(key: string) {
    refuseInPass('del');
    const active = ensureConfigured();
    return active.del(key);
}
export async function batch(ops: BatchOp[]) {
    refuseInPass('batch');
    const active = ensureConfigured();
    return active.batch(ops);
}
export async function closeStorage() {
    if (activeDB) await activeDB.close();
    activeDB = null;
}

export async function getBlocksCount(): Promise<number> {
    const raw = await get(NSkey.metaBlockCount());
    if (!raw) {
        return 0;
    }
    return parseInt(Buffer.from(raw).toString(), 10);
}

/**
 * Get BlockIndex by block count (sequence number)
 * Uses reverse index: bcnt/<count> → hash → bidx/<hash>
 */
export async function getBlockIndexByCount(blockCount: number): Promise<BlockIndex | null> {
    // Get hash from reverse index
    const hashBuffer = await get(NSkey.blockCountIndex(blockCount));
    if (!hashBuffer) {
        return null;
    }

    const hash = Buffer.from(hashBuffer).toString();

    // Get BlockIndex using hash
    const index = await getBlockIndex(hash);
    return index as BlockIndex | null;
}

/**
 * The hash of the tip block: the parent the next block must name. An empty chain has no tip block and returns
 * GENESIS_PARENT_HASH, the parent of the first block; getBlocksCount() tells whether the chain is empty.
 */
export async function getTipHash(): Promise<string> {
    const raw = await get(NSkey.metaTip());
    return raw ? Buffer.from(raw).toString() : GENESIS_PARENT_HASH;
}

export async function getBlock(blockHash: string): Promise<Block | null> {
    const normalizedHash = blockHash.toLowerCase();
    const key = NSkey.blockData(normalizedHash);
    const data = await get(key);
    if (!data) {
        return null;
    }
    return deserializeBlock(data);
}

/**
 * The public keys and signatures a stored block's envelopes name, read from the store for sending the block to a
 * peer: the key record acct/<address>/publickey of every signer, once, and the signature record sig/<hash> of
 * every envelope, those of the block's transactions and the two of its header. Throws when a record is missing:
 * a written block has all of them, in its own batch or an earlier one.
 */
export async function getBlockDetached(block: Block): Promise<DetachedSignatures> {
    const detached: DetachedSignatures = { publicKeys: {}, signatures: {} };
    const envelopes: SignatureEnvelope[] = [block.header.attestation, block.header.creatorApproval];
    for (const tx of block.transactions) {
        envelopes.push(...tx.signature);
    }
    for (const envelope of envelopes) {
        const address = envelope.publickey[0];
        if (!Object.hasOwn(detached.publicKeys, address)) {
            const raw = await get(NSkey.accountPublicKey(address));
            if (!raw) {
                throw new AppError(ErrorCode.ERR_KEY_NOT_FOUND, `No public key record for the signer ${address}`, { key: NSkey.accountPublicKey(address) });
            }
            detached.publicKeys[address] = decodeDeterministicJSON<SignerPublicKey>(raw);
        }
        const hash = envelope.signature[0];
        if (!Object.hasOwn(detached.signatures, hash)) {
            const raw = await get(NSkey.signature(hash));
            if (!raw) {
                throw new AppError(ErrorCode.ERR_KEY_NOT_FOUND, `No signature record for the signature hash ${hash}`, { key: NSkey.signature(hash) });
            }
            detached.signatures[hash] = readSignatureBytes(raw);
        }
    }
    return detached;
}

export async function getBlockIndex(hash: string): Promise<Record<string, unknown> | null> {
    const key = NSkey.blockIndex(hash.toLowerCase());
    const raw = await get(key);
    if (!raw) {
        return null;
    }
    try {
        return JSON.parse(Buffer.from(raw).toString()) as Record<string, unknown>;
    } catch {
        return null;
    }
}



/**
 * Quick start examples:
 * 
 * ```typescript
 * // Create in-memory storage for testing
 * const storage = await makeStorage('memory');
 * 
 * // Create LevelDB storage for production
 * const storage = await makeStorage('leveldb', {
 *   leveldb: { path: './data/blockchain' }
 * });
 * 
 * // Use predefined config for network
 * const config = getStorageConfigForNetwork('mainnet', './data');
 * const storage = await createStorageFromConfig(config);
 * 
 * // Use storage
 * await storage.kv.put('key', value);
 * const val = await storage.kv.get('key');
 * 
 * // Group writes in a single batch when atomicity is required
 * await storage.kv.batch([
 *   { type: 'put', key: 'key1', value: value1 },
 *   { type: 'put', key: 'key2', value: value2 }
 * ]);
 * 
 * // Clean up
 * await storage.close();
 * ```
 */
