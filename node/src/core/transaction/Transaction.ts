// node/src/core/transaction/Transaction.ts


import {
    Transaction,
    TransferTransaction,
    ContractCallTransaction,
    TxType,
    ContractTx,
    AssetId,
    MintTx,
    ContractUpgradeTx,
    BootstrapDeployTx,
    BootstrapCallTx,
    NSkey
} from 'streembit-bc-types';
import type { DetachedSignatures, SignatureEnvelope, TransactionSubmission } from 'streembit-bc-types';

import eventBus, { BlockchainEvents, EVENTS } from 'streembit-bc-events';

import { computeTxId, randomBytes, bytesToHex, requireExactDetached, resolveTransaction } from 'streembit-bc-sdk';
import nodeEvents, { NODE_EVENTS } from '../../common/services/nodeevents';
import { AppError, ErrorCode } from '../../common/errors';
import { hasBalance, verifyNewSequence } from '../account/Account';
import { readAccountableNode } from '../../common/services/registry';
import { dec } from '../../common/services/decimal';

// Import validators
import { TransferTxValidator } from './validators/TransferTxValidator';
import { ContractCallTxValidator } from './validators/ContractCallTxValidator';
import { ContractTxValidator } from './validators/ContractTxValidator';
import { ContractUpgradeTxValidator } from './validators/ContractUpgradeTxValidator';
import { MintTxValidator } from './validators/MintTxValidator';
import { BootstrapTxValidator } from './validators/BootstrapTxValidator';
// Import transaction creators
import { TransferTxCreator } from './txcreators/TransferTxCreator';
import { ContractCallTxCreator } from './txcreators/ContractCallTxCreator';
import { ContractTxCreator } from './txcreators/ContractTxCreator';
import { ContractUpgradeTxCreator } from './txcreators/ContractUpgradeTxCreator';
import { MintTxCreator } from './txcreators/MintTxCreator';
import { BootstrapDeployTxCreator } from './txcreators/BootstrapDeployTxCreator';
import { BootstrapCallTxCreator } from './txcreators/BootstrapCallTxCreator';
import { TxCreator } from './txcreators/TxCreator';
import type { TxValidator, ValidateOptions } from './validators/TxValidator';

const RESPONSE_TIMEOUT_MS = 2_000;
const RESPONSE_TIMEOUT_MESSAGE = 'Timed out waiting for transaction response';

type TransactionResponse = Parameters<BlockchainEvents[typeof EVENTS.TRANSACTION_RESPONSE]>[0];

/** Outcome of a submission to the pool: included by the engine, still pending when the wait ended, or rejected */
export interface SubmitToPoolResult {
    txid: string;
    status: 'included' | 'pending' | 'rejected';
    errors?: string[];
}


// Transaction creator registry - singleton instances for high TPS
const txCreators: Record<TxType, TxCreator> = {
    [TxType.TRANSFER]: new TransferTxCreator(),
    [TxType.CONTRACT_CALL]: new ContractCallTxCreator(),
    [TxType.CONTRACT]: new ContractTxCreator(),
    [TxType.CONTRACT_UPGRADE]: new ContractUpgradeTxCreator(),
    [TxType.SBRIT_MINT]: new MintTxCreator(),
    [TxType.BOOTSTRAP_DEPLOY]: new BootstrapDeployTxCreator(),
    [TxType.BOOTSTRAP_CALL]: new BootstrapCallTxCreator()
};

// Transaction validator registry - singleton instances for performance
const txValidators: Record<TxType, TxValidator> = {
    [TxType.TRANSFER]: new TransferTxValidator(),
    [TxType.CONTRACT_CALL]: new ContractCallTxValidator(),
    [TxType.CONTRACT]: new ContractTxValidator(),
    [TxType.CONTRACT_UPGRADE]: new ContractUpgradeTxValidator(),
    [TxType.SBRIT_MINT]: new MintTxValidator(),
    [TxType.BOOTSTRAP_DEPLOY]: new BootstrapTxValidator(),
    [TxType.BOOTSTRAP_CALL]: new BootstrapTxValidator()
};

// Normalize transaction type (handle string or enum)
function normalizeTxType(type: string): TxType {
    // Map string representations to enum
    const typeMap: Record<string, TxType> = {
        'transfer': TxType.TRANSFER,
        'contract_call': TxType.CONTRACT_CALL,
        'contract': TxType.CONTRACT,
        'contract_upgrade': TxType.CONTRACT_UPGRADE,
        'mint': TxType.SBRIT_MINT,
        'bootstrap_deploy': TxType.BOOTSTRAP_DEPLOY,
        'bootstrap_call': TxType.BOOTSTRAP_CALL,
    };

    // Check if it's already a valid enum value
    if (Object.values(TxType).includes(type as TxType)) {
        return type as TxType;
    }

    // Try to map from string
    const mapped = typeMap[type];
    if (mapped) {
        return mapped;
    }

    throw new Error(`Unknown transaction type: ${type}`);
}

function getTxCreator(params: any): { creator: TxCreator, txParams: any } {
    // Parse if it's a string, otherwise assume it's an object
    const txParams = typeof params === 'string'
        ? JSON.parse(params)
        : params;

    // Basic validation - just check we have an object with a type field
    if (!txParams || typeof txParams !== 'object' || !('type' in txParams)) {
        throw new Error('Invalid parameters: missing transaction type');
    }

    // Normalize transaction type (handles both string and enum)
    const txType = normalizeTxType(txParams.type);

    // Get creator from registry
    const creator = txCreators[txType];
    return { creator, txParams };
}

function getTxValidator(tx: Transaction): TxValidator {
    const validator = txValidators[tx.type];
    return validator;
}

/**
 * Type parsed JSON as the transaction of its type field. Checks nothing else: the validators check the content.
 */
export function txFromJSON(json: any): Transaction {
    // Type assertion based on the type field
    switch (json.type) {
        case TxType.TRANSFER:
            return json as TransferTransaction;
        case TxType.CONTRACT_CALL:
            return json as ContractCallTransaction;
        case TxType.CONTRACT:
            return json as ContractTx;
        case TxType.SBRIT_MINT:
            return json as MintTx;
        case TxType.CONTRACT_UPGRADE:
            return json as ContractUpgradeTx;
        case TxType.BOOTSTRAP_DEPLOY:
            return json as BootstrapDeployTx;
        case TxType.BOOTSTRAP_CALL:
            return json as BootstrapCallTx;
        default:
            throw new Error(`Unknown transaction type: ${json.type}`);
    }
}

/**
 * The resolved copies of transactions that arrive in their compact form: each with the public keys and signatures
 * its envelopes stand for, taken from the detached collection, ready for the signature and ownership checks. The
 * collection must hold exactly what the envelopes name, no key and no signature list beyond them, so that nothing
 * a sender adds rides along with a transaction. otherEnvelopes: the envelopes the same collection also serves,
 * a block's attestation and creator approval. Throws with the reason; the given transactions are not changed
 * and the txid is always that of the compact transaction.
 */
export function resolveTransactions(transactions: Transaction[], detached: DetachedSignatures, otherEnvelopes: SignatureEnvelope[] = []): Transaction[] {
    const envelopes: SignatureEnvelope[] = [...otherEnvelopes];
    for (const tx of transactions) {
        if (!tx || !Array.isArray(tx.signature)) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Missing or invalid signature array');
        }
        envelopes.push(...tx.signature);
    }
    requireExactDetached(detached, envelopes);
    return transactions.map(tx => resolveTransaction(tx, detached));
}


/**
* Validate transaction structure and essential values
* This function is a router that delegates to the appropriate validator class
*/
export async function validateTransaction(tx: Transaction, options: ValidateOptions = {}): Promise<boolean> {
    const validator = getTxValidator(tx);
    if (!validator) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Validator not implemented for type: ${tx.type}`);
    }

    await validator.validateTx(tx, options);
    return true
}

/**
 * The accountable node's deposit must cover twice the transaction amount (D >= 2 x TV). Not checked for mint
 * transactions, which carry no amount, nor for a bootstrap transaction, which runs before the Accountable Node is admitted.
 */
async function creatorDepositCovers(tx: Transaction, creatorId: string): Promise<boolean> {
    if (tx.type === TxType.SBRIT_MINT || tx.type === TxType.BOOTSTRAP_DEPLOY || tx.type === TxType.BOOTSTRAP_CALL) {
        return true;
    }
    const nodeData = await readAccountableNode(creatorId);
    if (!nodeData) {
        throw new AppError(ErrorCode.ERR_VALIDATE_TRANSACTION, `Accountable node data at ${NSkey.accountableNodeData(creatorId)} not found for creatorId: ${creatorId}`, { creatorId });
    }
    const depositAmount = dec(nodeData.deposit.amount);
    const requiredDeposit = dec(tx.amount).mul('2');
    return depositAmount.gte(requiredDeposit);
}

/**
 * The verdict check of a set: the transaction's structure and signatures (validateTransaction), the creator's
 * deposit, and for every non-mint transaction its sequence and its balance for amount plus fee, all against
 * this node's committed state. Nothing here reads a clock: the timestamp window is an admission rule of the
 * pool. The creator and the selected validator run this same check on the same parent block, so their
 * verdicts differ only when their state differs. The creator passes signaturesVerified for a transaction the
 * pool admitted (verified at the public route, or built and signed by this node); the validator never does.
 * Throws with the reason.
 */
export async function validateTransactionOnState(tx: Transaction, creatorId: string, options: ValidateOptions = {}): Promise<void> {
    await validateTransaction(tx, options);

    if (!(await creatorDepositCovers(tx, creatorId))) {
        throw new AppError(ErrorCode.ERR_INSUFFICIENT_DEPOSIT, `Insufficient deposit for creatorId: ${creatorId} to create transaction`, { creatorId, amount: tx.amount });
    }

    // Mint transactions carry no sequence and no amount
    if (tx.type === TxType.SBRIT_MINT) {
        return;
    }

    const sequenceValid = await verifyNewSequence(tx.from, tx.sequence);
    if (!sequenceValid) {
        throw new AppError(ErrorCode.ERR_VALIDATE_TRANSACTION, 'Invalid sequence number. The new transaction sequence must increase the existing sequence by 1', { from: tx.from, sequence: tx.sequence });
    }

    // Balance for the amount plus the fee; a fee in another asset is checked on its own
    const asset = tx.asset as AssetId;
    const feeInSameAsset = tx.fee && tx.fee.asset === asset;
    const required = feeInSameAsset ? dec(tx.amount).plus(tx.fee!.amount).toString() : tx.amount;
    if (!(await hasBalance(tx.from, asset, required))) {
        throw new AppError(ErrorCode.ERR_VALIDATE_TRANSACTION, 'Insufficient balance', { from: tx.from, amount: tx.amount, asset: tx.asset, required });
    }
    if (tx.fee && !feeInSameAsset && !(await hasBalance(tx.from, tx.fee.asset, tx.fee.amount))) {
        throw new AppError(ErrorCode.ERR_VALIDATE_TRANSACTION, 'Insufficient balance for the fee', { from: tx.from, fee: tx.fee.amount, asset: tx.fee.asset });
    }
}

/** Build and sign a transaction of this node: the transaction in its compact form with the public keys and signatures of its signers beside it */
export async function createTransaction(params: unknown): Promise<TransactionSubmission> {
    try {
        const { creator, txParams } = getTxCreator(params);
        if (!creator) {
            throw new Error(`Transaction creator not implemented for type: ${txParams && txParams.type ? txParams.type : 'unknown' }`);
        }

        return await creator.createTx(txParams);
    }
    catch (error) {
        throw new Error(`Transaction creation failed: ${(error as Error).message}`);
    }
}


/**
 * Submit the transaction with its detached material to the mempool and wait for the response to that transaction: the engine
 * answers with the txId, the pool's failure answers with the requestId, so concurrent submissions do not receive
 * each other's result.
 */
async function waitForTransactionResponse(submission: TransactionSubmission, txId: string): Promise<TransactionResponse> {
    const requestId = bytesToHex(randomBytes(16));
    try {
        return await new Promise<TransactionResponse>((resolve, reject) => {
            let timeoutId: NodeJS.Timeout | null = null;

            const onResponse = (result: TransactionResponse) => {
                if (result.txId !== txId && result.requestId !== requestId) {
                    return;
                }
                if (timeoutId) {
                    clearTimeout(timeoutId);
                }
                eventBus.off(EVENTS.TRANSACTION_RESPONSE, onResponse);
                resolve(result);
            };

            eventBus.on(EVENTS.TRANSACTION_RESPONSE, onResponse);

            timeoutId = setTimeout(() => {
                eventBus.off(EVENTS.TRANSACTION_RESPONSE, onResponse);
                reject(new Error(RESPONSE_TIMEOUT_MESSAGE));
            }, RESPONSE_TIMEOUT_MS);

            try {
                nodeEvents.emit(NODE_EVENTS.TRANSACTION_SUBMIT, requestId, submission, txId);
            } catch (error) {
                if (timeoutId) {
                    clearTimeout(timeoutId);
                }
                eventBus.off(EVENTS.TRANSACTION_RESPONSE, onResponse);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { requestId, success: false, errors: [message] };
    }
}

/**
 * Submit a signed transaction to this node's mempool and report whether the engine included it, is still
 * processing it when the wait ends, or rejected it. The submission is the transaction in its compact form with
 * the public keys and signatures of its signers beside it. The transaction is signed by a wallet (the public route
 * resolved it and verified the signature, the address ownership, the sequence and the balance) or built and signed
 * by this node (faucet, lookup callback, mint, multisig record, bootstrap); the set flow attests it.
 */
export async function submitToPool(submission: TransactionSubmission): Promise<SubmitToPoolResult> {
    const txId = computeTxId(submission.transaction);

    const response = await waitForTransactionResponse(submission, txId);
    if (response.success) {
        return { txid: txId, status: 'included' };
    }
    if (response.errors?.[0] === RESPONSE_TIMEOUT_MESSAGE) {
        return { txid: txId, status: 'pending' };
    }
    return { txid: txId, status: 'rejected', errors: response.errors ?? ['Transaction rejected'] };
}
