import { Engine } from './Engine';
import type { Transaction, Block, SetAttestation } from "streembit-bc-types";

import { computeTxId } from 'streembit-bc-sdk';

import { createApprovedBlock } from "../../core/block/Block";

import eventBus, { EVENTS } from 'streembit-bc-events';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { getCurrentNodeIdentity } from '../../common/services/registry';
import { getTipHash, getBlocksCount, newBlockView } from '../../storage';
import { attestSet, recordDisagreement } from '../validators/ValidatorService';
import { checkAndApply } from './BlockPass';
import type { PassResult } from './BlockPass';
import type { TransactionSet } from '../../mempool/TransactionBatcher';

/**
 * The set flow: one set at a time, checked and applied by the creator on a state view and checked by the
 * selected validator on the same parent block, compared verdict by verdict, and committed as one block of
 * the transactions both found valid, from the creator's own view.
 */
export class InstantEngine extends Engine {

    constructor() {
        super('instant');
    }

    /**
     * Complete async initialization
     */
    public async create(): Promise<void> {
        // Call base initialization (loads nodeIdentity and accountableNodes)
        await this.initialize();
    }

    /**
     * Transactions reach the engine as sets from the batcher (HandleSet); there is no single-transaction path
     */
    public async HandleTransaction(transaction: Transaction): Promise<void> {
        throw new AppError(ErrorCode.ERR_NOT_IMPLEMENTED, 'InstantEngine handles transactions as sets, see HandleSet', { txId: computeTxId(transaction) });
    }

    /**
     * Consume one set from the batcher. The set's transactions are answered one by one on TRANSACTION_RESPONSE
     * by txid: included, rejected with the reason, or "not included, retry". The set is released at the end,
     * whatever happened; the batcher then cuts the next one.
     */
    public override async HandleSet(set: TransactionSet): Promise<void> {
        const answered = new Set<string>();
        try {
            await this.processSet(set, answered);
        } catch (error) {
            // The attestation or the tip is missing: nothing was included, every unanswered transaction retries.
            // A set refused because no validator is available is logged at debug: the validator manager logged
            // the transition once at error and reports a summary while it lasts; a set that failed otherwise is an error.
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof AppError && error.code === ErrorCode.ERR_NO_VALIDATORS && error.context.noCandidate === true) {
                logger.debug(`[InstantEngine] set ${set.setNumber} refused: ${message}`);
            } else {
                logger.error(`[InstantEngine] set ${set.setNumber} failed: ${message}`);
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
     * on a fresh view, only when a transaction it applied is left out after the comparison, or when the
     * attestation's kind (validator or genesis key, fee or no fee) differs from what the pass assumed.
     */
    private async processSet(set: TransactionSet, answered: Set<string>): Promise<void> {
        const { setNumber, transactions, txids } = set;
        logger.debug(`[InstantEngine] set ${setNumber}: ${transactions.length} transaction(s)`);

        const identity = await getCurrentNodeIdentity();
        const parentHash = await getTipHash();
        if (!parentHash) {
            throw new AppError(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, 'No tip block: the chain has no genesis block');
        }
        const parentHeight = await getBlocksCount();

        // The creator's own pass and the validator's attestation, on the same parent, at the same time
        let view = newBlockView();
        const [own, { attestation, reasons }] = await Promise.all([
            checkAndApply(view, transactions, txids, identity.nodeId, { signaturesVerified: true, label: `set ${setNumber}` }),
            attestSet(setNumber, parentHash, transactions, txids)
        ]);

        const agreedIds = this.compareVerdicts(setNumber, parentHeight, own, attestation, reasons, answered);
        if (agreedIds.size === 0) {
            logger.debug(`[InstantEngine] set ${setNumber}: no transaction included, no block`);
            return;
        }

        let pass: PassResult = own;
        const sameSet = own.includedIds.length === agreedIds.size && own.includedIds.every(txid => agreedIds.has(txid));
        if (!sameSet) {
            const agreed = transactions.filter((_, i) => agreedIds.has(txids[i]));
            const ids = txids.filter(txid => agreedIds.has(txid));
            logger.warn(`[InstantEngine] set ${setNumber}: pass runs again on ${agreed.length} agreed transaction(s)`);
            view = newBlockView();
            pass = await checkAndApply(view, agreed, ids, identity.nodeId, { signaturesVerified: true, label: `set ${setNumber} again` });
            for (const verdict of pass.verdicts) {
                if (!verdict.valid) {
                    logger.warn(`[InstantEngine] set ${setNumber}: txid ${verdict.txid} no longer applies without the excluded transactions: ${verdict.reason}`);
                    this.respond(answered, verdict.txid, false, ['not included, retry']);
                }
            }
            if (pass.included.length === 0) {
                logger.debug(`[InstantEngine] set ${setNumber}: no transaction included, no block`);
                return;
            }
        }

        try {
            const block = createApprovedBlock(pass.included, identity, parentHash, attestation);
            await this.CommitBlock(block, view, pass.includedIds, pass.txLogs, pass.fees);
            for (const txid of pass.includedIds) {
                this.respond(answered, txid, true);
            }
        } catch (error) {
            const message = error instanceof AppError ? `Error ${error.code}: ${error.message}` : (error instanceof Error ? error.message : 'Transaction processing failed');
            logger.error(`[InstantEngine] set ${setNumber}: block failed: ${message}`);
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
     * creator's tip above the parent's height (not for a Foundation key, whose state is this node's own:
     * genesisAttester). Returns the ids valid on both sides.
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

    /**
     * Build block - blocks are built inside the set flow with the parent hash and the set attestation
     */
    public async BuildBlock(transactions?: Transaction[]): Promise<Block> {
        throw new AppError(ErrorCode.ERR_NOT_IMPLEMENTED, 'InstantEngine builds blocks inside HandleSet', { count: transactions?.length ?? 0 });
    }

    // ============= EVENT HANDLING =============

    public OnExtendedEvents(): void {
    }

    /**
     * Nothing to clear: the set flow keeps no per-transaction state between blocks
     */
    protected ClearProcessedTransactions(): void {
    }

    // ============= CLEANUP =============

    public async Shutdown(): Promise<void> {
        logger.info('[InstantEngine] Shutting down...');

        // Clear all event listeners
        this.removeAllListeners();

        logger.info('[InstantEngine] Shutdown complete');
    }
}
