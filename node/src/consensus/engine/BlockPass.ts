/**
 * BlockPass - the one check-and-apply pass over the transactions of a set or a block
 *
 * The same code runs on the creator (its own verdicts on a set), on the validator (the verdicts it signs) and
 * on every receiving node (applying a block the creator sent): the transactions are checked and applied in
 * order, each in its own savepoint of the state view, so a transaction sees every earlier one of the same
 * block. A transaction is valid only when its check and its application both succeed; a failed one is
 * discarded without a trace. The pass reads nothing but the view and writes nothing but the view: the commit
 * is the caller's, after the pass.
 *
 * The transactions are in their compact form: their envelopes name the signers' addresses and signature hashes.
 * The checks and the state builders work on the resolved copies, which carry the public keys and signatures
 * themselves; the block and the txids are of the compact transactions. A valid transaction also stores the public
 * keys of its signers that have no record yet (StateBuilder.addTransactionSignerKeys).
 *
 * A transaction pays a fee exactly when it carries one (bootstrap transactions and mints are fee-free by type).
 * The attester is never needed inside the pass; the fees are credited once at commit.
 */

import type { DetachedSignatures, Transaction } from 'streembit-bc-types';
import { TxType } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { validateTransactionOnState } from '../../core/transaction/Transaction';
import { runPass } from '../../storage';
import type { StateView, StateLogEntry } from '../../storage';
import type { SignatureCheck } from '../../common/services/verifypool';
import { StateBuilder, type BlockFee } from './StateBuilder';
import { processTransfer } from './TransferStateBuilder';
import { processContractCall, processBootstrapCall } from './ContractCallStateBuilder';
import { processContractDeploy, processBootstrapDeploy } from './ContractDeployStateBuilder';
import { processContractUpgrade } from './ContractUpgradeStateBuilder';
import { processMint } from './MintStateBuilder';

// Transaction processor type: applies the transaction to the state view of the running pass
type StateBuildProcessor = (tx: Transaction) => Promise<void>;

// Transaction processor registry
const txProcessors: Record<TxType, StateBuildProcessor> = {
    [TxType.TRANSFER]: processTransfer,
    [TxType.CONTRACT_CALL]: processContractCall,
    [TxType.CONTRACT]: processContractDeploy,
    [TxType.CONTRACT_UPGRADE]: processContractUpgrade,
    [TxType.SBRIT_MINT]: processMint,
    [TxType.BOOTSTRAP_DEPLOY]: processBootstrapDeploy,
    [TxType.BOOTSTRAP_CALL]: processBootstrapCall,
};

/** Apply one transaction to the state view of the running pass, by its type */
export async function buildState(tx: Transaction): Promise<void> {
    const processor = txProcessors[tx.type];
    if (!processor) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Unknown transaction type: ${tx.type}`, { txType: tx.type });
    }
    await processor(tx);
}

/** The verdict on one transaction of the pass */
export interface PassVerdict {
    txid: string;
    valid: boolean;
    reason?: string;
}

export interface PassResult {
    // One verdict per transaction, in order
    verdicts: PassVerdict[];
    // The valid transactions, in order, as applied to the view
    included: Transaction[];
    includedIds: string[];
    // txLogs[i] holds every key included[i] wrote, with the value before and after it
    txLogs: StateLogEntry[][];
    // The fees the included transactions paid, for the attester's credit at commit
    fees: BlockFee[];
}

export interface PassOptions {
    // The signatures were verified already (the creator's pass over a set the pool admitted); never on a validator or a receiver
    signaturesVerified?: boolean;
    // The signature checks of the verify pool, one per transaction in order: a failed one makes the transaction
    // invalid with its reason, and the pass verifies no signature itself
    signatureChecks?: SignatureCheck[];
    // Every transaction must pass: the first failure throws (a receiving node applying the creator's block)
    allOrNothing?: boolean;
    // For the log lines: "set 12" or "block 345"
    label: string;
}

/**
 * A deterministic verdict against a block this node received: a transaction of it does not apply on this
 * node's state, or the block's state writes differ from the creator's. The same block fails the same way
 * every time on the same state, unlike a transport, signature, format or parent error. A validator that
 * cannot apply the block attests no set until it has applied it.
 */
export class BlockRejectedError extends AppError {
    constructor(message: string, context: Record<string, unknown> = {}) {
        super(ErrorCode.ERR_CONSENSUS_INVALID_BLOCK, message, context);
        this.name = 'BlockRejectedError';
    }
}

function reasonOf(error: unknown): string {
    if (error instanceof AppError) {
        return `Error ${error.code}: ${error.message}`;
    }
    return error instanceof Error ? error.message : String(error);
}

/**
 * Check and apply the transactions in order on the view, each in its own savepoint. transactions are in their
 * compact form; resolved are their resolved copies in the same order (resolveTransactions) and detached is the
 * collection they were resolved from, the public keys and signatures of the signers. txids are the ids in
 * the same order. creatorId is the node whose deposit covers the transactions. Returns the verdicts and what
 * the view now holds; with allOrNothing the first invalid transaction throws instead.
 */
export async function checkAndApply(view: StateView, transactions: Transaction[], resolved: Transaction[], detached: DetachedSignatures, txids: string[], creatorId: string, options: PassOptions): Promise<PassResult> {
    if (txids.length !== transactions.length) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `${options.label}: ${txids.length} ids for ${transactions.length} transactions`);
    }

    if (resolved.length !== transactions.length) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `${options.label}: ${resolved.length} resolved copies for ${transactions.length} transactions`);
    }

    if (options.signatureChecks && options.signatureChecks.length !== transactions.length) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `${options.label}: ${options.signatureChecks.length} signature checks for ${transactions.length} transactions`);
    }

    const result: PassResult = { verdicts: [], included: [], includedIds: [], txLogs: [], fees: [] };
    const signaturesVerified = options.signaturesVerified === true || options.signatureChecks !== undefined;

    for (let i = 0; i < transactions.length; i++) {
        const tx = transactions[i];
        const resolvedTx = resolved[i];
        const txid = txids[i];
        const savepoint = view.child();
        try {
            const check = options.signatureChecks?.[i];
            if (check && !check.valid) {
                throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, check.error ?? 'Signature validation failed', { field: 'signature' });
            }
            await runPass(savepoint, async () => {
                await validateTransactionOnState(resolvedTx, creatorId, { signaturesVerified });
                await buildState(resolvedTx);
                await StateBuilder.addTransactionSignerKeys(tx, detached);
            });
        } catch (error) {
            const reason = reasonOf(error);
            if (options.allOrNothing) {
                throw new BlockRejectedError(`${options.label}: transaction ${txid} invalid: ${reason}`, { txid, reason });
            }
            logger.debug(`[BlockPass] ${options.label} txid ${txid} invalid: ${reason}`);
            result.verdicts.push({ txid, valid: false, reason });
            continue;
        }

        const merged = view.merge(savepoint);
        result.verdicts.push({ txid, valid: true });
        result.included.push(tx);
        result.includedIds.push(txid);
        result.txLogs.push(merged.entries);
        for (const fee of merged.fees) {
            result.fees.push({ txid, asset: fee.asset, amount: fee.amount });
        }
    }

    return result;
}
