/**
 * StateBuilder - helpers for the state changes of a block
 *
 * The per-block records (block data, index, transaction index, chain meta, state diff) are built as batch
 * operations and applied to the state view of the running pass; the fee credit and the state diff read the
 * view through the storage facade. The commit is the view's batch, written after the pass.
 */

import { Block, NSkey, BatchOp, TxType } from 'streembit-bc-types';
import type { Transaction, MintTx, StateDiff, StateDiffAccount, StateDiffRole, StateDiffCell, DetachedSignatures, SignerPublicKey } from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { encodeDeterministicJSON, sha256, bytesToHex, hexToBytes, createSignatureBytes } from 'streembit-bc-sdk';
import type { BlockBatchEntry } from './Engine';
import { getBalance } from '../../core/account/Account';
import { dec } from '../../common/services/decimal';
import { serializeBlock } from '../../core/block/Block';
import { get, requireView } from '../../storage';
import type { StateLogEntry } from '../../storage';
import { encodeDeterministic, decodeDeterministic } from 'streembit-bc-sdk';

// Account keys are acct/<address>/balance/<asset> and acct/<address>/sequence
const ACCOUNT_KEY_PREFIX = NSkey.accountMeta('').replace(/\/meta$/, '');

type AccountKey = { kind: 'balance'; address: string; asset: AssetId } | { kind: 'sequence'; address: string };

/** One fee a transaction of the block paid, credited to the attester at commit */
export interface BlockFee {
    txid: string;
    asset: string;
    amount: string;
}

function parseAccountKey(key: string): AccountKey | null {
    if (!key.startsWith(ACCOUNT_KEY_PREFIX)) {
        return null;
    }
    const parts = key.slice(ACCOUNT_KEY_PREFIX.length).split('/');
    if (parts.length === 3 && parts[1] === 'balance') {
        return { kind: 'balance', address: parts[0], asset: parts[2] as AssetId };
    }
    if (parts.length === 2 && parts[1] === 'sequence') {
        return { kind: 'sequence', address: parts[0] };
    }
    return null;
}

/** The balance the running pass sees, "0" when the key does not exist; no address validation, the keys come from the log */
async function balanceInPass(address: string, asset: AssetId): Promise<string> {
    const raw = await get(NSkey.accountBalance(address, asset));
    return raw ? decodeDeterministic(raw) : '0';
}

/** The value of acct/<address>/publickey: the signer's public key as the detached collection holds it under the address */
function publicKeyRecord(detached: DetachedSignatures, address: string): Uint8Array {
    const supplied = detached.publicKeys[address];
    const key: SignerPublicKey = { keysource: supplied.keysource, publickey: supplied.publickey, scheme: supplied.scheme };
    return encodeDeterministicJSON(key);
}

function decodeBalance(value: Uint8Array | undefined): string {
    return value ? decodeDeterministic(value) : '0';
}

// The key prefixes whose writes the diff carries as cells for the mirror: contract cells, identity attestations,
// lookup requests, the validator records (validator/), the Accountable Node records (acnode/), the contract
// addresses by name (contract/name/) and the governance and mint rules (governance/).
const CELL_PREFIXES = [NSkey.contractState('', '').split('/')[0] + '/', NSkey.identity(''), NSkey.lookupRequestPrefix(), NSkey.validatorList().split('/')[0] + '/', NSkey.accountableNodeList().split('/')[0] + '/', NSkey.contractByName(''), NSkey.governanceRules().split('/')[0] + '/'];

/** True for acct/<address>/meta, the metadata of an account; for a contract it holds the code versions and the location */
function isAccountMetaKey(key: string): boolean {
    if (!key.startsWith(ACCOUNT_KEY_PREFIX)) {
        return false;
    }
    const parts = key.slice(ACCOUNT_KEY_PREFIX.length).split('/');
    return parts.length === 2 && parts[1] === 'meta';
}

/** True for a key the diff carries as a cell: one under the cell prefixes, or an account's metadata. Nothing else; code bytes and chain metadata stay out. */
function isCellKey(key: string): boolean {
    return CELL_PREFIXES.some(prefix => key.startsWith(prefix)) || isAccountMetaKey(key);
}

/** The final value of every cell key (isCellKey) the block wrote, decoded as text, null when deleted, sorted by key */
function cellsOf(txLogs: StateLogEntry[][]): StateDiffCell[] {
    const last = new Map<string, Uint8Array | undefined>();
    for (const log of txLogs) {
        for (const entry of log ?? []) {
            if (isCellKey(entry.key)) {
                last.set(entry.key, entry.after);
            }
        }
    }
    return Array.from(last.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => ({ key, value: value === undefined ? null : new TextDecoder().decode(value) }));
}

/**
 * The account's role in a write of the transaction's own pass: sent for the sender, received for the recipient
 * of a transfer and for a mint allocation address, whoever signed the mint (a mint is fee-free, so its signer
 * pays nothing and is never sent), contract for every other account the transaction changed. Precedence in
 * that order. The fee never appears among these writes (it is credited once at commit), so `fee` is given by
 * the fee loop of addStateDiff alone.
 */
function roleOf(tx: Transaction, address: string): StateDiffRole {
    if (tx.type === TxType.SBRIT_MINT) {
        const mint = tx as MintTx;
        if (mint.allocations.some(a => a.address === address)) {
            return 'received';
        }
        return 'contract';
    }
    if (address === tx.from) {
        return 'sent';
    }
    if (address === tx.to && tx.type === TxType.TRANSFER) {
        return 'received';
    }
    return 'contract';
}

export class StateBuilder {

    /**
     * Store block data
     */
    public static addBlockData(block: Block, blockHash: string): BatchOp {
        return {
            type: 'put',
            key: NSkey.blockData(blockHash),
            value: serializeBlock(block)
        };
    }

    /**
     * Store block index
     */
    public static addBlockIndex(blockHash: string, blockIndex: any): BatchOp {
        return {
            type: 'put',
            key: NSkey.blockIndex(blockHash),
            value: encodeDeterministic(JSON.stringify(blockIndex))
        };
    }

    /**
     * Update sender sequence
     */
    public static updateSequence(address: string, sequence: number): BatchOp {
        return {
            type: 'put',
            key: NSkey.accountSequence(address),
            value: encodeDeterministic(sequence.toString())
        };
    }

    /**
     * Store the public keys of a transaction's signers, each once under acct/<address>/publickey, where a past
     * block's keys are read from. tx is the transaction in its compact form, whose envelopes name the signers'
     * addresses; detached holds their keys, checked against those addresses when the transaction was resolved.
     * The sender: its first transaction, sequence 1, writes the key, and a later one writes nothing, with no read,
     * because only a transaction of the sender moves its sequence. Any other signer (a multisig co-signer, the
     * Accountable Node's key on a mint): written when the view holds no record. Called inside the transaction's
     * savepoint, after its state is built.
     */
    public static async addTransactionSignerKeys(tx: Transaction, detached: DetachedSignatures): Promise<void> {
        const view = requireView();
        for (const envelope of tx.signature) {
            const address = envelope.publickey[0];
            const key = NSkey.accountPublicKey(address);
            if (address === tx.from) {
                if (tx.sequence === 1) {
                    await view.put(key, publicKeyRecord(detached, address));
                }
                continue;
            }
            if (!(await view.has(key))) {
                await view.put(key, publicKeyRecord(detached, address));
            }
        }
    }

    /**
     * Store the public keys of the two nodes that sign a block header, each once under acct/<address>/publickey:
     * the validator's key of the set attestation and the Accountable Node's key of the creator approval. Neither
     * signs as the sender of a transaction, so each is written when the view holds no record. detached holds the
     * two keys, checked against the addresses the header envelopes name. Called inside the pass, after the
     * transactions and before the state hash.
     */
    public static async addNodeKeys(block: Block, detached: DetachedSignatures): Promise<void> {
        const view = requireView();
        for (const envelope of [block.header.attestation, block.header.creatorApproval]) {
            const address = envelope.publickey[0];
            const key = NSkey.accountPublicKey(address);
            if (!(await view.has(key))) {
                await view.put(key, publicKeyRecord(detached, address));
            }
        }
    }

    /**
     * The signature records of a block: sig/<signatureHash> holds the signature bytes of every signature list the
     * block's envelopes name by hash, those of its transactions and of its header, one key per list.
     */
    public static addSignatures(detached: DetachedSignatures): BatchOp[] {
        return Object.keys(detached.signatures).sort().map(hash => ({ type: 'put' as const, key: NSkey.signature(hash), value: createSignatureBytes(detached.signatures[hash]) }));
    }

    /**
     * Credit the fees the pass accumulated to the block's attester, once per asset, on top of the balance the
     * view holds after every transaction of the block. Called inside the pass, after the transactions.
     */
    public static async creditFees(feeTo: string): Promise<void> {
        const view = requireView();
        for (const [asset, total] of view.feeTotals()) {
            const balance = await getBalance(feeTo, asset as AssetId);
            await view.put(NSkey.accountBalance(feeTo, asset), encodeDeterministic(dec(balance).plus(total).toString()));
        }
    }

    /**
     * State diff of a block for the read mirror, stored under statediff/<height> in the block's own batch.
     * Built from the per-transaction log of the pass, not by recomputing state: txLogs[i] holds every key
     * block.transactions[i] wrote with the value before it and after it; the change is after minus before and
     * the role comes from the transaction. An account whose sequence changed without a balance write is listed
     * with the balance the pass sees and no transaction entry. The attester's account carries the fees (fees)
     * with the balance after the credit, one fee entry per transaction, also when the attester is a party to
     * the transaction: it then lists the transaction twice, with its own role and with the fee role; the credit
     * precedes this call. The mirror keys its history by address, asset, transaction and role.
     */
    public static async addStateDiff(height: number, blockHash: string, block: Block, txLogs: StateLogEntry[][], txIds: string[], fees: BlockFee[], feeTo: string): Promise<BatchOp> {
        const accounts = new Map<string, StateDiffAccount>();
        const entryKey = (address: string, asset: AssetId): string => `${address}/${asset}`;

        for (let i = 0; i < block.transactions.length; i++) {
            const tx = block.transactions[i];
            const txid = txIds[i];

            const sequenceOps: Array<{ address: string; sequence: number }> = [];
            for (const entry of txLogs[i] ?? []) {
                const parsed = parseAccountKey(entry.key);
                if (!parsed) {
                    continue;
                }
                if (parsed.kind === 'sequence') {
                    if (entry.after) {
                        sequenceOps.push({ address: parsed.address, sequence: parseInt(decodeDeterministic(entry.after), 10) });
                    }
                    continue;
                }

                const before = decodeBalance(entry.before);
                const after = decodeBalance(entry.after);
                const key = entryKey(parsed.address, parsed.asset);
                let account = accounts.get(key);
                if (!account) {
                    account = { address: parsed.address, asset: parsed.asset, balance: after, transactions: [] };
                    accounts.set(key, account);
                }
                account.balance = after;
                account.transactions.push({ txid, role: roleOf(tx, parsed.address), change: dec(after).minus(before).toString() });
            }

            for (const { address, sequence } of sequenceOps) {
                const existing = Array.from(accounts.values()).filter(a => a.address === address);
                if (existing.length > 0) {
                    for (const account of existing) {
                        account.sequence = sequence;
                    }
                    continue;
                }
                const asset = tx.asset as AssetId;
                accounts.set(entryKey(address, asset), { address, asset, balance: await balanceInPass(address, asset), sequence, transactions: [] });
            }
        }

        // One entry per account, asset, transaction and role: the fee is always a fee entry of its own, also when
        // the attester is a party to the transaction (it sends it, receives it or is paid by its contract), so
        // the party's entry keeps the change of its own part. A second fee of the same transaction is added to
        // the fee entry, never to the party's
        const feeAssets = new Set<string>();
        for (const fee of fees) {
            const asset = fee.asset as AssetId;
            const key = entryKey(feeTo, asset);
            let account = accounts.get(key);
            if (!account) {
                account = { address: feeTo, asset, balance: '0', transactions: [] };
                accounts.set(key, account);
            }
            const feeEntry = account.transactions.find(t => t.txid === fee.txid && t.role === 'fee');
            if (feeEntry) {
                feeEntry.change = dec(feeEntry.change).plus(fee.amount).toString();
            } else {
                account.transactions.push({ txid: fee.txid, role: 'fee', change: fee.amount });
            }
            feeAssets.add(asset);
        }
        for (const asset of feeAssets) {
            accounts.get(entryKey(feeTo, asset as AssetId))!.balance = await balanceInPass(feeTo, asset as AssetId);
        }

        const diff: StateDiff = {
            height,
            hash: blockHash,
            accounts: Array.from(accounts.values()).sort((a, b) => a.address.localeCompare(b.address) || a.asset.localeCompare(b.asset)),
            cells: cellsOf(txLogs)
        };

        return {
            type: 'put',
            key: NSkey.stateDiff(height),
            value: encodeDeterministicJSON(diff)
        };
    }

    /**
     * The state hash of a block: SHA-256 over the deterministic JSON of the ordered state writes of its pass
     * (the transactions' writes and the fee credit, as the view holds them before the per-block records are
     * added), a delete as a null value. Every node computes it from its own pass; the creator sends it with
     * the block and a receiver rejects a block whose writes differ, so a diverged state is caught at the first
     * block it changes instead of acked for weeks.
     */
    public static stateHashOf(ops: BatchOp[]): string {
        const writes = ops.map(op => [op.key, op.type === 'put' && op.value ? bytesToHex(op.value) : null]);
        return bytesToHex(sha256(encodeDeterministicJSON({ writes })));
    }

    /**
     * The batch entry of a block: every key and value of the block's batch in the order written, a value as hex,
     * a deleted key with no value. The entry does not contain itself: it is built from the complete batch and
     * then stored under batch/<height> in the same write.
     */
    public static blockBatchEntry(height: number, blockHash: string, parentHash: string, ops: BatchOp[]): BlockBatchEntry {
        return {
            height,
            blockHash,
            parentHash,
            ops: ops.map(op => op.type === 'put' && op.value ? { key: op.key, value: bytesToHex(op.value) } : { key: op.key })
        };
    }

    /** The store operation that keeps a batch entry under batch/<height> */
    public static addBlockBatch(entry: BlockBatchEntry): BatchOp {
        return {
            type: 'put',
            key: NSkey.blockBatch(entry.height),
            value: encodeDeterministicJSON(entry)
        };
    }

    /** The batch of a block as its entry lists it: the store operations a standby machine writes */
    public static blockBatchOps(entry: BlockBatchEntry): BatchOp[] {
        return entry.ops.map(op => op.value !== undefined
            ? { type: 'put' as const, key: op.key, value: hexToBytes(op.value) }
            : { type: 'del' as const, key: op.key });
    }

    /**
     * The published marker of a block, pub/<blockHash>, written in the block's own batch: a block in the store
     * is a published block, nothing is rolled back.
     */
    public static addPublishedMarker(blockHash: string): BatchOp {
        return {
            type: 'put',
            key: NSkey.publishedMarker(blockHash),
            value: encodeDeterministic(Date.now().toString())
        };
    }

    /**
     * Add chain metadata operations
     */
    public static addChainMetadata(blockHash: string, newCount: number): BatchOp[] {
        return [
            {
                type: 'put',
                key: NSkey.metaTip(),
                value: encodeDeterministic(blockHash)
            },
            {
                type: 'put',
                key: NSkey.metaBlockCount(),
                value: encodeDeterministic(newCount.toString())
            },
            {
                type: 'put',
                key: NSkey.blockCountIndex(newCount),
                value: encodeDeterministic(blockHash)
            }
        ];
    }

    /**
     * The transaction index: tx/<txid> holds the hash of the block that includes the transaction, one key per
     * transaction, for the transaction lookup route. There is no per-address index on the node: the read
     * mirror builds the address history from the state diffs.
     */
    public static addTransactionIndex(block: Block, blockHash: string, txIds: string[]): BatchOp[] {
        const hashValue = encodeDeterministic(blockHash);
        return block.transactions.map((_, i) => ({ type: 'put' as const, key: NSkey.txIndex(txIds[i]), value: hashValue }));
    }

}
