import { EventEmitter } from 'events';
import type { Block, BlockEnvelope, BatchOp } from 'streembit-bc-types';
import { createBlockIndex } from '../../core/block/Block';
import { logger } from '../../common/util/logger';
import { batch } from '../../storage/index';
import type { StateView, StateLogEntry } from '../../storage/index';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { StateBuilder, type BlockFee } from './StateBuilder';
import { BlockRejectedError } from './BlockPass';


/** The halt of a receiving node: the creator's block at height did not apply, twice, for reason; operator action required */
export interface EngineHalt {
    height: number;
    reason: string;
}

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
 * The base of the engines: the per-block records and the one store write, which every node that writes a block
 * does alike. What a node does before the write is its engine: EngineActiveCreator builds the block from a set,
 * EngineValidator replays the block it received, EngineStandbyCreator takes the batch the active machine wrote.
 */
export abstract class Engine extends EventEmitter {

    /**
    * Abstract create method - must be implemented by all engines
    * Called after construction to complete async initialization
    */
    public abstract create(): Promise<void>;

    /** Apply what a peer sent; the envelope passed the engine service's checks (hash, duplicate, conflict, gap) */
    public abstract ApplyInboundBlock(envelope: InboundBlockEnvelope): Promise<void>;

    /** The halt of this node, null while it applies blocks; only a receiving engine halts */
    public halted(): EngineHalt | null {
        return null;
    }

    /**
     * After the transactions: the accumulated fees credited to the attester, the state hash over the writes so
     * far (compared with the creator's when the block was received), the transaction index, the block data,
     * index and chain meta, and the state diff, all into the view.
     */
    protected async finishBlock(view: StateView, block: Block, blockHash: string, txIds: string[], txLogs: StateLogEntry[][], fees: BlockFee[], newCount: number, feeTo: string, expectedStateHash?: string): Promise<void> {
        await StateBuilder.creditFees(feeTo);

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
