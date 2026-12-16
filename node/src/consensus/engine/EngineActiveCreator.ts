import { Engine } from './Engine';
import type { InboundBlockEnvelope } from './Engine';
import type { Block, DetachedSignatures, SetAttestation } from "streembit-bc-types";
import { mergeDetached } from 'streembit-bc-sdk';

import { computeBlockHash, createApprovedBlock } from "../../core/block/Block";

import eventBus, { EVENTS } from 'streembit-bc-events';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { getCurrentNodeIdentity, getCurrentNodeKey } from '../../common/services/registry';
import { getTipHash, getBlocksCount, newBlockView, runPass } from '../../storage';
import type { StateView, StateLogEntry } from '../../storage';
import { attestSet, recordDisagreement, attesterFeeAddress } from '../validators/ValidatorService';
import { checkAndApply } from './BlockPass';
import { resolveTransactions } from '../../core/transaction/Transaction';
import type { PassResult } from './BlockPass';
import { StateBuilder } from './StateBuilder';
import type { BlockFee } from './StateBuilder';
import { requireActive, NotActiveError } from '../../common/services/cluster';
import type { TransactionSet } from '../../mempool/TransactionBatcher';

/**
 * The set flow: one set at a time, checked and applied by the creator on a state view and checked by the
 * selected validator on the same parent block, compared verdict by verdict, and committed as one block of
 * the transactions both found valid, from the creator's own view. The transactions are in their compact form;
 * the public keys and signatures of their signers travel beside them, one collection for the set and one for
 * the block.
 */
export class EngineActiveCreator extends Engine {

    /**
     * The engine receives the sets the batcher cuts from the engine service, one at a time in cut order: the
     * batcher waits for each set's "released" signal, so block creation is serialized.
     */
    public async create(): Promise<void> {
        logger.info('[EngineActiveCreator] Creator engine: builds the blocks from the sets while this machine is active');
    }

    /** The active machine of the Accountable Node builds the blocks; it accepts none from a peer */
    protected async applyNextBlock(envelope: InboundBlockEnvelope): Promise<void> {
        throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'The active Accountable Node accepts no inbound block', { height: envelope?.cursor?.height });
    }

    /**
     * Commit a block built from a pass that already ran on the view (the set's included transactions, in
     * order): the per-block records go into the same view, then its batch is written with the block's batch entry.
     * detached: the public keys and signatures the envelopes of the block's transactions and of its header name.
     */
    private async CommitBlock(block: Block, detached: DetachedSignatures, view: StateView, txIds: string[], txLogs: StateLogEntry[][], fees: BlockFee[]): Promise<void> {
        const blockHash = computeBlockHash(block);
        const newBlockCount = await runPass(view, async () => {
            const newCount = (await getBlocksCount()) + 1;
            const feeTo = await attesterFeeAddress(block.header.attestation);
            await this.finishBlock(view, block, detached, blockHash, txIds, txLogs, fees, newCount, feeTo);
            return newCount;
        });

        // The batch entry of the block, for the standby machines of the Accountable Node: built from the complete
        // batch and stored under batch/<height> in the same write, so the block and its entry exist together
        const ops = view.toBatchOps();
        const entry = StateBuilder.blockBatchEntry(newBlockCount, blockHash, block.header.parentHash, ops);
        await this.persist([...ops, StateBuilder.addBlockBatch(entry)], block, blockHash, txIds, newBlockCount);
    }

    /**
     * Consume one set from the batcher. The set's transactions are answered one by one on TRANSACTION_RESPONSE
     * by txid: included, rejected with the reason, or "not included, retry". The set is released at the end,
     * whatever happened; the batcher then cuts the next one. A set that arrives, or is still in work, when this
     * machine is not the active one is not written: its transactions are answered "not included, retry".
     */
    public async HandleSet(set: TransactionSet): Promise<void> {
        const answered = new Set<string>();
        try {
            await this.processSet(set, answered);
        } catch (error) {
            // The attestation or the tip is missing: nothing was included, every unanswered transaction retries.
            // A set refused because no validator is available is logged at debug: the validator manager logged
            // the transition once at error and reports a summary while it lasts; a set that failed otherwise is an error.
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof NotActiveError || (error instanceof AppError && error.code === ErrorCode.ERR_NO_VALIDATORS && error.context.noCandidate === true)) {
                logger.debug(`[EngineActiveCreator] set ${set.setNumber} refused: ${message}`);
            } else {
                logger.error(`[EngineActiveCreator] set ${set.setNumber} failed: ${message}`);
            }
            for (const txid of set.txids) {
                this.respond(answered, txid, false, [`not included, retry: ${message}`]);
            }
        } finally {
            set.release();
        }
    }

    /**
     * The creator's pass over the set runs on a state view at the same time as the validator checks the set
     * on its own state. The pass does not depend on which validator answers: the fees are accumulated and
     * credited at commit, so the view is committed as it is when every verdict agrees. The pass runs again,
     * on a fresh view, only when a transaction it applied is left out after the comparison.
     */
    private async processSet(set: TransactionSet, answered: Set<string>): Promise<void> {
        const { setNumber, transactions, txids } = set;
        logger.debug(`[EngineActiveCreator] set ${setNumber}: ${transactions.length} transaction(s)`);

        // Only the active machine works on a set; when it is not, the set is answered "not included, retry"
        requireActive();

        const identity = await getCurrentNodeIdentity();
        // On an empty chain the tip is the fixed parent of the first block
        const parentHash = await getTipHash();
        const parentHeight = await getBlocksCount();

        // The set's one collection of the public keys and signatures of its signers, and the resolved copies of
        // its transactions for the checks, the state builders and the contracts
        const setDetached = mergeDetached(...set.detached);
        const resolved = resolveTransactions(transactions, setDetached);

        // The creator's own pass and the validator's attestation, on the same parent, at the same time
        let view = newBlockView();
        const [own, { attestation, detached: attestationDetached, reasons }] = await Promise.all([
            checkAndApply(view, transactions, resolved, setDetached, txids, identity.nodeId, { signaturesVerified: true, label: `set ${setNumber}` }),
            attestSet(setNumber, parentHash, transactions, setDetached, txids)
        ]);

        const agreedIds = this.compareVerdicts(setNumber, parentHeight, own, attestation, reasons, answered);
        if (agreedIds.size === 0) {
            logger.debug(`[EngineActiveCreator] set ${setNumber}: no transaction included, no block`);
            return;
        }

        let pass: PassResult = own;
        const sameSet = own.includedIds.length === agreedIds.size && own.includedIds.every(txid => agreedIds.has(txid));
        if (!sameSet) {
            const agreed = transactions.filter((_, i) => agreedIds.has(txids[i]));
            const agreedResolved = resolved.filter((_, i) => agreedIds.has(txids[i]));
            const ids = txids.filter(txid => agreedIds.has(txid));
            logger.warn(`[EngineActiveCreator] set ${setNumber}: pass runs again on ${agreed.length} agreed transaction(s)`);
            view = newBlockView();
            pass = await checkAndApply(view, agreed, agreedResolved, setDetached, ids, identity.nodeId, { signaturesVerified: true, label: `set ${setNumber} again` });
            for (const verdict of pass.verdicts) {
                if (!verdict.valid) {
                    logger.warn(`[EngineActiveCreator] set ${setNumber}: txid ${verdict.txid} no longer applies without the excluded transactions: ${verdict.reason}`);
                    this.respond(answered, verdict.txid, false, ['not included, retry']);
                }
            }
            if (pass.included.length === 0) {
                logger.debug(`[EngineActiveCreator] set ${setNumber}: no transaction included, no block`);
                return;
            }
        }

        // Asked again directly before the block is built and written: the status may have changed while the set
        // was checked and attested
        requireActive();

        try {
            const { block, detached: creatorDetached } = await createApprovedBlock(pass.included, identity.nodeId, await getCurrentNodeKey(), parentHash, attestation);
            // The block's one collection: what the envelopes of its transactions and the two of its header name, and nothing of a transaction left out
            const includedDetached = set.detached.filter((_, i) => pass.includedIds.includes(txids[i]));
            const blockDetached = mergeDetached(...includedDetached, attestationDetached, creatorDetached);
            await this.CommitBlock(block, blockDetached, view, pass.includedIds, pass.txLogs, pass.fees);
            for (const txid of pass.includedIds) {
                this.respond(answered, txid, true);
            }
        } catch (error) {
            const message = error instanceof AppError ? `Error ${error.code}: ${error.message}` : (error instanceof Error ? error.message : 'Transaction processing failed');
            logger.error(`[EngineActiveCreator] set ${setNumber}: block failed: ${message}`);
            for (const txid of pass.includedIds) {
                this.respond(answered, txid, false, [message]);
            }
        }
    }

    /**
     * Compare the creator's verdicts with the validator's. Valid on both sides: included. Invalid on both
     * sides: answered with the creator's reason. Different, or missing from the attestation: answered "not
     * included, retry", logged as an alarm with both verdicts and both reasons (the validator's travel unsigned
     * next to its attestation), and the validator is taken out of set selection until it is back on the
     * creator's tip above the parent's height. Returns the ids valid on both sides.
     */
    private compareVerdicts(setNumber: number, parentHeight: number, own: PassResult, attestation: SetAttestation, reasons: Record<string, string>, answered: Set<string>): Set<string> {
        const validatorVerdicts = new Map(attestation.verdicts.map(v => [v.txid, v.valid]));
        const agreed = new Set<string>();

        for (const verdict of own.verdicts) {
            const validatorVerdict = validatorVerdicts.get(verdict.txid);

            if (validatorVerdict === undefined || validatorVerdict !== verdict.valid) {
                const validatorReason = reasons[verdict.txid];
                const reason = `set ${setNumber} verdict mismatch txid ${verdict.txid} creator=${verdict.valid} validator=${attestation.validatorId}:${validatorVerdict ?? 'missing'}${verdict.reason ? ` creator reason: ${verdict.reason}` : ''}${validatorReason ? ` validator reason: ${validatorReason}` : ''}`;
                logger.error(`[Set] ${reason}`);
                recordDisagreement(attestation.validatorId, reason, parentHeight);
                this.respond(answered, verdict.txid, false, ['not included, retry']);
                continue;
            }

            if (!verdict.valid) {
                this.respond(answered, verdict.txid, false, [verdict.reason ?? 'Transaction invalid']);
                continue;
            }

            agreed.add(verdict.txid);
        }

        return agreed;
    }

    /** Answer one transaction's waiter once; the txid identifies the waiter */
    private respond(answered: Set<string>, txid: string, success: boolean, errors?: string[]): void {
        if (answered.has(txid)) {
            return;
        }
        answered.add(txid);
        eventBus.emit(EVENTS.TRANSACTION_RESPONSE, success
            ? { requestId: '', success: true, txId: txid }
            : { requestId: '', success: false, txId: txid, errors });
    }
}
