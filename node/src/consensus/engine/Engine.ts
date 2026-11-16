import { EventEmitter } from 'events';
import type { Block, Transaction } from 'streembit-bc-types';
import { TxType, GENESIS_PARENT_HASH } from 'streembit-bc-types';
import { computeBlockHash, createBlockIndex, deserializeBlock, validateBlock } from '../../core/block/Block';
import { computeTxId } from 'streembit-bc-sdk';
import { logger } from '../../common/util/logger';
import { batch, get, getBlock, getBlocksCount, getTipHash, newBlockView, runPass } from '../../storage/index';
import type { StateView, StateLogEntry } from '../../storage/index';
import { NSkey } from 'streembit-bc-types';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { AppError, ErrorCode } from '../../common/errors';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { isEligibleAttester, attesterFeeAddress } from '../validators/ValidatorService';
import { isEligibleCreator } from '../../common/services/registry';
import { StateBuilder, type BlockFee } from './StateBuilder';
import { buildState, checkAndApply, BlockRejectedError } from './BlockPass';
import { verifySignatures } from '../../common/services/verifypool';
import * as Synchronizer from '../integration/Synchronizer';
import type { TransactionSet } from '../../mempool/TransactionBatcher';


export type EngineMode = 'instant' | 'epoch' | 'shadow';

/** The halt of a receiving node: the creator's block at height did not apply, twice, for reason; operator action required */
export interface EngineHalt {
    height: number;
    reason: string;
}

export abstract class Engine extends EventEmitter {
    protected mode: EngineMode;

    // Block production tracking
    protected blocksCreated: number = 0;
    protected transactions: Transaction[] = [];

    // A receiving node's deterministic rejections of the creator's block at one height, and its halt
    private rejection: { height: number; count: number } | null = null;
    private halt: EngineHalt | null = null;

    // Note: Storage functions are imported at top and used directly (service pattern)
    // No storage or network properties needed - we use the imported service functions

    constructor(mode: EngineMode) {
        super();
        this.mode = mode;
    }

    /**
    * Abstract create method - must be implemented by all engines
    * Called after construction to complete async initialization
    */
    public abstract create(): Promise<void>;

    abstract HandleTransaction(transaction: Transaction): Promise<void>;
    abstract OnExtendedEvents(): void;

    /**
     * Clear processed transactions from tracking
     * Called after block finalization to reset for next block
     * Abstract because InstantEngine (1 tx) and EpochEngine (multiple) handle differently
     */
    protected abstract ClearProcessedTransactions(): void;

    /**
     * Build block - implementation specific to each engine mode
     * InstantEngine will override to require transactions parameter
     */
    abstract BuildBlock(transactions?: Transaction[]): Promise<Block>;

    public Destroy(): void {
        // Clear event subscriptions
        // EventBus service handles cleanup internally
    }

    /**
     * Common initialization for all engines
     */
    protected async initialize(): Promise<void> {
        // Subscribe to events
        this.SubscribeToEvents();
    }


    /**
     * Apply an inbound block from a peer
     * Validates block structure, verifies block count sequence, and applies to chain. The transactions are
     * checked (signatures included) and applied by the pass in SubmitBlock: one failing transaction rejects
     * the block.
     *
     * @param blockPayload - The block data received from peer
     * @param advertisedBlockCount - The block count advertised by peer
     * @returns Status and hash of applied block
     */
    public async ApplyInboundBlock(blockPayload: unknown, advertisedBlockCount?: number, expectedStateHash?: string): Promise<void> {

        logger.debug('ApplyInboundBlock() block received', { advertisedBlockCount });

        if (this.halt) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, `halted at block ${this.halt.height}: ${this.halt.reason}; operator action required`, { halt: this.halt });
        }

        if (!blockPayload || typeof blockPayload !== 'object') {
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'Block payload must be an object', { blockPayload: typeof blockPayload });
        }

        if (typeof advertisedBlockCount !== 'number' || advertisedBlockCount <= 0) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'Invalid block count', { advertisedBlockCount });
        }

        let block: Block;
        try {
            const encoded = encodeDeterministicJSON(blockPayload as Record<string, unknown>);
            block = deserializeBlock(encoded);
        } catch (error) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'Invalid block payload', { error: (error as Error).message });
        }

        const validation = validateBlock(block);
        if (!validation.valid) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block validation failed', { errors: validation.errors });
        }

        // The block must follow this node's tip, its creator must be an ACTIVE Accountable Node signing with a
        // registered key (the bootstrap policy's Accountable Node while the bootstrap is open), and its attester
        // must be an ACTIVE validator or a bootstrap policy validator
        const localTip = (await getTipHash()) ?? GENESIS_PARENT_HASH;
        if (block.header.parentHash !== localTip) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block parentHash does not match the local tip', { parentHash: block.header.parentHash, localTip });
        }
        if (advertisedBlockCount > 1) {
            // validateBlock verified the creator signature under the key the header carries; here that key is bound to the state
            const creator = block.header.creatorApproval;
            if (!creator.signature) {
                throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block carries no creator signature', { creatorId: creator.creatorId });
            }
            if (!(await isEligibleCreator(creator.creatorId, creator.creatorPubKey))) {
                throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block creator is not an ACTIVE Accountable Node signing with a registered key, nor the bootstrap policy Accountable Node', { creatorId: creator.creatorId });
            }
            const attestation = block.header.attestation;
            if (!(await isEligibleAttester(attestation.validatorId, attestation.attestorPubKey))) {
                throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block attester is not an ACTIVE validator or a bootstrap policy validator', { validatorId: attestation.validatorId });
            }
        }

        // Block timestamp must not predate the genesis timestamp recorded in chain state
        // (not yet stored when block 1 itself is being applied)
        const genesisTimestampRaw = await get(NSkey.genesisTimestamp());
        if (genesisTimestampRaw) {
            const genesisTimestamp = parseInt(Buffer.from(genesisTimestampRaw).toString(), 10);
            if (block.header.timestamp < genesisTimestamp) {
                throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block timestamp predates the genesis timestamp', { timestamp: block.header.timestamp, genesisTimestamp });
            }
        }

        const localCount = await getBlocksCount();
        if (advertisedBlockCount !== localCount + 1) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_BLOCK_COUNT_MISMATCH, 'Block count mismatch', {
                expectedNext: localCount + 1,
                provided: advertisedBlockCount
            });
        }

        const hash = computeBlockHash(block);
        const existing = await getBlock(hash);
        if (existing) {
            throw new Error(`Block ${hash} already exists`);
        }

        try {
            // The signature checks on the worker threads, then the pass with the signatures verified. The genesis
            // block keeps its own path: its transactions carry the fixed genesis signature, validated above.
            if (advertisedBlockCount > 1) {
                const checks = await verifySignatures(block.transactions);
                const failed = checks.findIndex(check => !check.valid);
                if (failed !== -1) {
                    throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `transaction ${failed} of block ${advertisedBlockCount}: ${checks[failed].error ?? 'Signature validation failed'}`, { index: failed });
                }
                // Every block the creator builds carries the hash of its state writes; one without it comes from a
                // bug or an old node and is never applied unchecked. The genesis block is the one exception.
                if (expectedStateHash === undefined) {
                    throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, `block ${advertisedBlockCount} ${hash} carries no state hash`, { height: advertisedBlockCount });
                }
            }
            await this.SubmitBlock(block, { propagate: false, signaturesVerified: true, stateHash: expectedStateHash });
            this.rejection = null;
        } catch (error) {
            // The alarm of a receiving node: the creator's block does not apply on this node's state
            const message = error instanceof Error ? error.message : String(error);
            logger.error(`[Engine] block ${advertisedBlockCount} ${hash} rejected: ${message}`);
            if (error instanceof BlockRejectedError) {
                this.recordRejection(advertisedBlockCount, message);
            }
            throw error;
        }
    }

    /**
     * A deterministic rejection of the creator's block: the first at a height may be a passing fault (a contract
     * service answering late), the second is the same verdict on the same state. Then this node halts: it
     * applies no further block, refuses sets, reports the halt on its status route and in its /p2p/latest
     * reply, keeps serving reads, and waits for an operator, who takes it out, wipes its store and restarts it
     * on the same software so the catch-up rebuilds it from genesis. Nothing is wiped by the node itself: the
     * store is the evidence of what diverged.
     */
    private recordRejection(height: number, reason: string): void {
        if (!this.rejection || this.rejection.height !== height) {
            this.rejection = { height, count: 1 };
            return;
        }
        this.rejection.count += 1;
        if (this.rejection.count >= 2 && !this.halt) {
            this.halt = { height, reason };
            logger.error(`[Engine] halted at block ${height}: the creator's block was rejected twice: ${reason}; operator action required: take this node out, wipe its store and restart it on the same software`);
        }
    }

    /** The halt of this node, null while it applies blocks */
    public halted(): EngineHalt | null {
        return this.halt;
    }

    /**
     * Apply a block this node received and commit it: the pass over its transactions on a state view (the
     * genesis block through its own path), the per-block records, then the view's batch as the one write.
     */
    public async SubmitBlock(block: Block, options: { propagate?: boolean; txIds?: string[]; signaturesVerified?: boolean; stateHash?: string } = {}): Promise<void> {

        const { propagate = true, signaturesVerified = false, stateHash: expectedStateHash } = options;

        // The transaction ids, in block order: the creator passes the set's, a receiver computes them once here
        const txIds = options.txIds ?? block.transactions.map(tx => computeTxId(tx));

        // Compute block hash
        const blockHash = computeBlockHash(block);

        const view = newBlockView();
        await runPass(view, async () => {
            const newCount = (await getBlocksCount()) + 1;

            if (block.transactions.length === 0) {
                throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'A block must hold at least one transaction');
            }

            // The fees of every transaction of the block go to the attester named in the header; every node derives
            // it from the header, so the states agree
            const feeTo = await attesterFeeAddress(block.header.attestation);

            let txLogs: StateLogEntry[][];
            let fees: BlockFee[];
            if (newCount === 1) {
                txLogs = await this.applyGenesisBlock(view, block);
                fees = [];
            } else {
                const creatorId = block.header.creatorApproval.creatorId;
                const result = await checkAndApply(view, block.transactions, txIds, creatorId, { allOrNothing: true, signaturesVerified, label: `block ${newCount}` });
                txLogs = result.txLogs;
                fees = result.fees;
            }

            await this.finishBlock(view, block, blockHash, txIds, txLogs, fees, newCount, feeTo, expectedStateHash);
        });

        await this.persist(view, block, blockHash, txIds, propagate);
    }

    /**
     * Commit a block the creator built from a pass that already ran on the view (the set's included
     * transactions, in order): the per-block records go into the same view, then its batch is written, and
     * the block is published.
     */
    public async CommitBlock(block: Block, view: StateView, txIds: string[], txLogs: StateLogEntry[][], fees: BlockFee[]): Promise<void> {
        const blockHash = computeBlockHash(block);
        await runPass(view, async () => {
            const newCount = (await getBlocksCount()) + 1;
            const feeTo = await attesterFeeAddress(block.header.attestation);
            await this.finishBlock(view, block, blockHash, txIds, txLogs, fees, newCount, feeTo);
        });
        await this.persist(view, block, blockHash, txIds, true);
    }

    /** The genesis block: its transactions applied in order in their own savepoints, no verdict check */
    private async applyGenesisBlock(view: StateView, block: Block): Promise<StateLogEntry[][]> {
        // validateBlock checked the genesis block: one GENESIS transaction whose policy is this node's published policy
        if (block.transactions.length !== 1 || block.transactions[0].type !== TxType.GENESIS) {
            logger.error('The genesis block does not hold exactly one GENESIS policy transaction');
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'Invalid genesis block: expected one GENESIS policy transaction');
        }

        const txLogs: StateLogEntry[][] = [];
        for (const tx of block.transactions) {
            const savepoint = view.child();
            await runPass(savepoint, () => buildState(tx));
            txLogs.push(view.merge(savepoint).entries);
        }
        return txLogs;
    }

    /**
     * After the transactions: the accumulated fees credited to the attester, the state hash over the writes so
     * far (compared with the creator's when the block was received), the transaction index (or the genesis
     * metadata), the block data, index and chain meta, and the state diff, all into the view.
     */
    private async finishBlock(view: StateView, block: Block, blockHash: string, txIds: string[], txLogs: StateLogEntry[][], fees: BlockFee[], newCount: number, feeTo: string | null, expectedStateHash?: string): Promise<void> {
        if (feeTo !== null) {
            await StateBuilder.creditFees(feeTo);
        }

        // The state writes of the block are complete here: the hash every node computes alike
        const stateHash = StateBuilder.stateHashOf(view.toBatchOps());
        if (expectedStateHash !== undefined && expectedStateHash !== stateHash) {
            throw new BlockRejectedError(`block ${newCount}: state hash mismatch: this node ${stateHash}, the creator ${expectedStateHash}`, { height: newCount, ours: stateHash, theirs: expectedStateHash });
        }

        if (newCount === 1) {
            await view.applyOps(StateBuilder.addGenesisMetadata(block));
        } else {
            // Transaction index for the public API; the genesis block is not indexed
            await view.applyOps(StateBuilder.addTransactionIndex(block, blockHash, txIds));
        }

        // Block data, index, chain metadata and the published marker: the block is final once its batch is written
        await view.applyOps([
            StateBuilder.addBlockData(block, blockHash),
            StateBuilder.addBlockIndex(blockHash, createBlockIndex(block, newCount, blockHash, stateHash)),
            ...StateBuilder.addChainMetadata(blockHash, newCount),
            StateBuilder.addPublishedMarker(blockHash)
        ]);

        // State diff for the read mirror, in the same batch so block and diff can never disagree
        await view.applyOps([await StateBuilder.addStateDiff(newCount, blockHash, block, txLogs, txIds, fees, feeTo)]);
    }

    /** The commit: the view's batch is the one write, then publish and announce; a committed block is final */
    private async persist(view: StateView, block: Block, blockHash: string, txIds: string[], propagate: boolean): Promise<void> {
        await batch(view.toBatchOps());

        logger.debug('[Engine] block persisted', { hash: blockHash });

        // Propagate to network when requested
        if (propagate) {
            await Synchronizer.publishBlock(block, (await getBlocksCount()));
        }

        // Notify other systems about finalized block so they can update state/mempool
        eventBus.emit(EVENTS.BLOCK_FINALIZED, block, 0, blockHash, txIds);

        // Clear processed transactions
        this.ClearProcessedTransactions();

        // Update metrics
        this.blocksCreated++;
    }

    public async RollbackBlock(index: number): Promise<void> {
        console.log(`[Engine] Rolling back block at index ${index}`);

        // Load undo data
        const undoData = await this.LoadUndoData(index);

        // Revert state changes
        await this.RevertState(undoData);

        // Return transactions to mempool
        await this.ReturnTransactionsToMempool(undoData.transactions);

    }


    protected async LoadUndoData(_index: number): Promise<any> {
        // TODO: Implement proper undo data - requires block hash and index
        // Undo key format: undo/<padded-index>/<blockHash>/<idx>
        // This is incomplete - need blockHash to use NSkey.undoKey(index, blockHash, idx)
        throw new AppError(ErrorCode.ERR_NOT_IMPLEMENTED, 'LoadUndoData not implemented - requires blockHash parameter', { index: _index });
    }

    protected async RevertState(undoData: any): Promise<void> {
        if (!undoData) return;

        // Revert balance changes
        const batchOps = undoData.balanceChanges.map((change: any) => ({
            type: 'put' as const,
            key: change.key,
            value: Buffer.from(change.oldValue)
        }));

        await batch(batchOps);
    }

    protected async ReturnTransactionsToMempool(txs: Transaction[]): Promise<void> {
        for (const tx of txs) {
            eventBus.emit(EVENTS.MEMPOOL_RETURN, tx);
        }
    }

    public SubscribeToEvents(): void {
        // Transactions arrive as sets from the batcher (HandleSet); inbound blocks are handled by the Synchronizer
    }

    /**
     * Consume one set from the batcher. The batcher delivers one set at a time, in cut order, and waits for the
     * set's "released" signal, so block creation is serialized. The engine mode implements the set flow
     * (InstantEngine.HandleSet); the set is released once its block is committed and queued for sending to
     * the peers, or once the set has failed. The creator never waits for the peers.
     */
    public async HandleSet(set: TransactionSet): Promise<void> {
        set.release();
        throw new AppError(ErrorCode.ERR_NOT_IMPLEMENTED, `HandleSet is not implemented by the ${this.mode} engine`, { setNumber: set.setNumber });
    }

}
