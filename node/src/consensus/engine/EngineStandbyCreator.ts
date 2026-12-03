import { Engine } from './Engine';
import type { InboundBlockEnvelope } from './Engine';
import { StateBuilder } from './StateBuilder';
import { computeTxId } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { getTipHash } from '../../storage/index';

/**
 * The engine of a standby machine of the Accountable Node: it receives the batch entry of each block from the
 * active machine and writes it. It runs no transaction and interprets nothing: every key of the block's batch is
 * written under its own name, with the entry itself under batch/<height>, in one store write. Its store is then
 * what the active machine's store is.
 */
export class EngineStandbyCreator extends Engine {

    public async create(): Promise<void> {
        logger.info('[EngineStandbyCreator] Standby machine: applies the batch entries of the active machine, produces nothing');
    }

    /**
     * Apply the batch entry an envelope carries. The base class checked the block hash against the cursor and that
     * the height is this machine's height plus one; here the entry must be the one of that block and follow this
     * machine's tip.
     */
    protected async applyNextBlock(envelope: InboundBlockEnvelope): Promise<void> {
        const entry = envelope?.batch;
        const cursor = envelope?.cursor;
        if (!entry || !Array.isArray(entry.ops)) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, `block ${cursor?.height}: the envelope carries no batch entry; a standby machine applies batch entries only`, { height: cursor?.height });
        }
        if (entry.height !== cursor.height || entry.blockHash !== cursor.hash) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, `block ${cursor.height}: the batch entry is of block ${entry.height} ${entry.blockHash}, not of the envelope's block ${cursor.hash}`, { height: cursor.height });
        }
        const localTip = await getTipHash();
        if (entry.parentHash !== localTip) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, `block ${cursor.height}: the batch entry's parent ${entry.parentHash} is not this machine's tip ${localTip}`, { height: cursor.height });
        }

        const block = envelope.block;
        const txIds = block.transactions.map(tx => computeTxId(tx));
        await this.persist([...StateBuilder.blockBatchOps(entry), StateBuilder.addBlockBatch(entry)], block, cursor.hash, txIds, cursor.height);
        logger.debug(`[EngineStandbyCreator] block ${cursor.height} applied from its batch entry: ${entry.ops.length} key(s)`);
    }

}
