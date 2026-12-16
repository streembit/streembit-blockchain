import type { Block, BlockEnvelope, BatchOp, DetachedSignatures } from 'streembit-bc-types';
import { computeBlockHash, createBlockIndex } from '../../core/block/Block';
import { logger } from '../../common/util/logger';
import { AppError, ErrorCode } from '../../common/errors';
import nodeEvents, { NODE_EVENTS } from '../../common/services/nodeevents';
import { batch, getBlocksCount, getBlockIndexByCount } from '../../storage/index';
import type { StateView, StateLogEntry } from '../../storage/index';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { StateBuilder, type BlockFee } from './StateBuilder';
import { BlockRejectedError } from './BlockPass';


/**
 * The batch entry of a block, the unit of the replication to the standby machines of the Accountable Node: every
 * key and value the block's batch wrote, in the order written, a value as hex, a deleted key with no value. It
 * is stored under batch/<height> in the same write as the block.
 */
export interface BlockBatchEntry {
    height: number;
    blockHash: string;
    parentHash: string;
    ops: Array<{ key: string; value?: string }>;
}

/**
 * What an engine receives from a peer: the block envelope. The parts only the machines of the Accountable Node
 * exchange are added here, not in the shared types: the batch entry of the block, which the active machine
 * sends to the standby machines.
 */
export interface InboundBlockEnvelope extends BlockEnvelope {
    batch?: BlockBatchEntry;
}

/**
 * The base of the engines: what every node does alike. For a block received from a peer that is the decision
 * what the block is to this node's chain (its hash, a duplicate, a conflict, a gap); for a block that is written
 * it is the per-block records and the one store write. What a node does in between is its engine:
 * EngineActiveCreator builds the block from a set, EngineValidator replays the block it received,
 * EngineStandbyCreator takes the batch the active machine wrote.
 */
export abstract class Engine {

    /**
    * Abstract create method - must be implemented by all engines
    * Called after construction to complete async initialization
    */
    public abstract create(): Promise<void>;

    /** The engine's own part of a received block: called only for the next block of this node's chain, after the checks of ApplyInboundBlock */
    protected abstract applyNextBlock(envelope: InboundBlockEnvelope): Promise<void>;

    /**
     * A block received from a peer: decide what it is to this node's chain, then apply the next block.
     * - The block's hash must be the one its cursor names.
     * - A height this node already has, with the same hash: a duplicate, answered as applied.
     * - A height this node already has, with another hash: a conflict; a written block is final.
     * - More than one ahead: blocks are missing; the gap is announced so the transport pulls them, and the block is
     *   refused with ERR_SYNC_FAILED, which tells the sender that this node is only behind.
     * - The next height: the engine's own part applies it.
     * Resolves when the block is written or was already there; rejects with the reason it was not.
     */
    public async ApplyInboundBlock(envelope: InboundBlockEnvelope): Promise<void> {
        if (!envelope?.cursor || !envelope.block) {
            throw new AppError(ErrorCode.ERR_INVALID_JSON, 'Missing block envelope payload');
        }

        const computedHash = computeBlockHash(envelope.block);
        if (computedHash !== envelope.cursor.hash) {
            throw new AppError(ErrorCode.ERR_INVALID_BLOCK, 'Block hash mismatch', { expected: envelope.cursor.hash, actual: computedHash });
        }

        const localCount = await getBlocksCount();
        const height = envelope.cursor.height;

        if (height <= localCount) {
            const existing = await getBlockIndexByCount(height);
            if (existing?.hash === envelope.cursor.hash) {
                logger.debug('[Engine] Duplicate block acknowledged', { height });
                return;
            }
            throw new AppError(ErrorCode.ERR_INVALID_BLOCK, 'Conflicting block at existing height', { height, existingHash: existing?.hash ?? '', receivedHash: envelope.cursor.hash });
        }

        if (height > localCount + 1) {
            logger.warn('[Engine] Block height gap detected, catch-up sync required', { expectedHeight: localCount + 1, receivedHeight: height });
            nodeEvents.emit(NODE_EVENTS.BLOCK_GAP);
            throw new AppError(ErrorCode.ERR_SYNC_FAILED, 'Block height gap detected', { expectedHeight: localCount + 1, receivedHeight: height });
        }

        await this.applyNextBlock(envelope);
    }

    /**
     * After the transactions: the accumulated fees credited to the attester, the public keys of the two nodes that
     * signed the header where they have no record yet, the state hash over the writes so far (compared with the
     * creator's when the block was received), the transaction index, the block data, index and chain meta, the
     * signature records and the state diff, all into the view. detached: the public keys and signatures the
     * envelopes of the block's transactions and of its header name.
     */
    protected async finishBlock(view: StateView, block: Block, detached: DetachedSignatures, blockHash: string, txIds: string[], txLogs: StateLogEntry[][], fees: BlockFee[], newCount: number, feeTo: string, expectedStateHash?: string): Promise<void> {
        await StateBuilder.creditFees(feeTo);
        await StateBuilder.addNodeKeys(block, detached);

        // The state writes of the block are complete here: the hash every node computes alike
        const stateHash = StateBuilder.stateHashOf(view.toBatchOps());
        if (expectedStateHash !== undefined && expectedStateHash !== stateHash) {
            throw new BlockRejectedError(`block ${newCount}: state hash mismatch: this node ${stateHash}, the creator ${expectedStateHash}`, { height: newCount, ours: stateHash, theirs: expectedStateHash });
        }

        // Transaction index for the public API
        await view.applyOps(StateBuilder.addTransactionIndex(block, blockHash, txIds));

        // Block data, index, chain metadata and the published marker: the block is final once its batch is written
        await view.applyOps([
            StateBuilder.addBlockData(block, blockHash),
            StateBuilder.addBlockIndex(blockHash, createBlockIndex(block, newCount, blockHash, stateHash)),
            ...StateBuilder.addChainMetadata(blockHash, newCount),
            StateBuilder.addPublishedMarker(blockHash)
        ]);

        // The signatures the block's envelopes name by hash, in the same batch as the block that names them
        await view.applyOps(StateBuilder.addSignatures(detached));

        // State diff for the read mirror, in the same batch so block and diff can never disagree
        await view.applyOps([await StateBuilder.addStateDiff(newCount, blockHash, block, txLogs, txIds, fees, feeTo)]);
    }

    /** The commit: the block's batch is the one write, then the block is announced; a committed block is final */
    protected async persist(ops: BatchOp[], block: Block, blockHash: string, txIds: string[], newCount: number): Promise<void> {
        await batch(ops);

        logger.debug('[Engine] block persisted', { hash: blockHash });

        // Notify other systems about finalized block so they can update state/mempool
        eventBus.emit(EVENTS.BLOCK_FINALIZED, block, newCount, blockHash, txIds);
    }

}
