import type { Block } from 'streembit-bc-types';
import { NSkey } from 'streembit-bc-types';
import { computeTxId, encodeDeterministicJSON } from 'streembit-bc-sdk';
import { Engine } from './Engine';
import type { InboundBlockEnvelope } from './Engine';
import { computeBlockHash, deserializeBlock, validateBlock } from '../../core/block/Block';
import { logger } from '../../common/util/logger';
import { get, getBlocksCount, getTipHash, newBlockView, runPass } from '../../storage/index';
import { AppError, ErrorCode } from '../../common/errors';
import { isEligibleAttester, attesterFeeAddress } from '../validators/ValidatorService';
import { isEligibleCreator } from '../../common/services/registry';
import { checkAndApply } from './BlockPass';
import nodeEvents, { NODE_EVENTS } from '../../common/services/nodeevents';
import { verifySignatures } from '../../common/services/verifypool';

/**
 * The engine of a validator: it receives the creator's block, checks it, replays its transactions on its own
 * state, compares the state hash with the creator's and writes the block. A block it cannot apply is announced
 * with the node event BLOCK_NOT_APPLIED at every failed try; the engine keeps no state about it and tries the
 * block again whenever it arrives again.
 */
export class EngineValidator extends Engine {

    public async create(): Promise<void> {

    }

    /**
     * Apply the next block of this node's chain, received from a peer; the base class decided that it is the
     * next one. Whatever makes the block fail (the replay, the state hash, a signature, the parent, the format),
     * the failure is logged and announced with the block's height, its hash and the reason, and the block is
     * refused. The tip stays where it is; nothing is counted and nothing is remembered here.
     */
    protected async applyNextBlock(envelope: InboundBlockEnvelope): Promise<void> {
        try {
            await this.checkAndWrite(envelope);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            logger.error(`[EngineValidator] unable to apply block ${envelope.cursor.height} ${envelope.cursor.hash}: ${reason}`);
            nodeEvents.emit(NODE_EVENTS.BLOCK_NOT_APPLIED, { height: envelope.cursor.height, hash: envelope.cursor.hash, reason });
            throw error;
        }
    }

    /**
     * Validates the block structure, its parent, creator and attester, and applies it to the chain. The
     * transactions are checked (signatures included) and applied by the pass in SubmitBlock: one failing
     * transaction rejects the block.
     *
     * @param envelope - The envelope received from the peer: its block, the height and the creator's state hash in its cursor
     */
    private async checkAndWrite(envelope: InboundBlockEnvelope): Promise<void> {

        const blockPayload: unknown = envelope?.block;
        const advertisedBlockCount: unknown = envelope?.cursor?.height;
        const expectedStateHash: string | undefined = envelope?.cursor?.stateHash;

        logger.debug('checkAndWrite() block received', { advertisedBlockCount });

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
        const localTip = await getTipHash();
        if (block.header.parentHash !== localTip) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block parentHash does not match the local tip', { parentHash: block.header.parentHash, localTip });
        }
        // validateBlock verified the creator signature under the key the header carries; here that key is bound to the state
        const creator = block.header.creatorApproval;
        if (!Array.isArray(creator.signature) || creator.signature.length === 0) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block carries no creator signature', { creatorId: creator.creatorId });
        }
        if (!(await isEligibleCreator(creator.creatorId, creator))) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block creator is not an ACTIVE Accountable Node signing with a registered key, nor the bootstrap policy Accountable Node', { creatorId: creator.creatorId });
        }
        const attestation = block.header.attestation;
        if (!(await isEligibleAttester(attestation.validatorId, attestation))) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block attester is not an ACTIVE validator or a bootstrap policy validator', { validatorId: attestation.validatorId });
        }

        // Block timestamp must not predate the genesis timestamp in chain state
        const genesisTimestampRaw = await get(NSkey.genesisTimestamp());
        if (genesisTimestampRaw) {
            const genesisTimestamp = parseInt(Buffer.from(genesisTimestampRaw).toString(), 10);
            if (block.header.timestamp < genesisTimestamp) {
                throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, 'Block timestamp predates the genesis timestamp', { timestamp: block.header.timestamp, genesisTimestamp });
            }
        }

        const hash = computeBlockHash(block);

        // The signature checks on the worker threads, then the pass with the signatures verified
        const checks = await verifySignatures(block.transactions);
        const failed = checks.findIndex(check => !check.valid);
        if (failed !== -1) {
            throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `transaction ${failed} of block ${advertisedBlockCount}: ${checks[failed].error ?? 'Signature validation failed'}`, { index: failed });
        }
        // Every block the creator builds carries the hash of its state writes; one without it comes from a
        // bug or an old node and is never applied unchecked
        if (expectedStateHash === undefined) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_VALIDATION_FAILED, `block ${advertisedBlockCount} ${hash} carries no state hash`, { height: advertisedBlockCount });
        }
        await this.SubmitBlock(block, { signaturesVerified: true, stateHash: expectedStateHash });
    }

    /**
     * Apply a block this node received and commit it: the pass over its transactions on a state view, the
     * per-block records, then the view's batch as the one write.
     */
    private async SubmitBlock(block: Block, options: { txIds?: string[]; signaturesVerified?: boolean; stateHash?: string } = {}): Promise<void> {

        const { signaturesVerified = false, stateHash: expectedStateHash } = options;

        // The transaction ids, in block order, computed once here
        const txIds = options.txIds ?? block.transactions.map(tx => computeTxId(tx));

        // Compute block hash
        const blockHash = computeBlockHash(block);

        const view = newBlockView();
        const newBlockCount = await runPass(view, async () => {
            const newCount = (await getBlocksCount()) + 1;

            if (block.transactions.length === 0) {
                throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'A block must hold at least one transaction');
            }

            // The fees of every transaction of the block go to the attester named in the header; every node derives
            // it from the header, so the states agree
            const feeTo = await attesterFeeAddress(block.header.attestation);

            const creatorId = block.header.creatorApproval.creatorId;
            const result = await checkAndApply(view, block.transactions, txIds, creatorId, { allOrNothing: true, signaturesVerified, label: `block ${newCount}` });

            await this.finishBlock(view, block, blockHash, txIds, result.txLogs, result.fees, newCount, feeTo, expectedStateHash);
            return newCount;
        });

        await this.persist(view.toBatchOps(), block, blockHash, txIds, newBlockCount);
    }

}
