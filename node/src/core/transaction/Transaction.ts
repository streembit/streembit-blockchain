// node/src/core/Transaction.ts


import {
    Transaction,
    TransferTransaction,
    ContractCallTransaction,
    TxType,
    ContractTx,
    AssetId,
    SYSTEM_MINT_ADDRESS,
    MintTx,
    ContractUpgradeTx,
    BootstrapDeployTx,
    BootstrapCallTx,
    NSkey
} from 'streembit-bc-types';

import eventBus, { BlockchainEvents, EVENTS } from 'streembit-bc-events';

import { computeTxId, txToString, randomBytes, bytesToHex } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../common/errors';
import { hasBalance, verifyNewSequence } from '../account/Account';
import { readAccountableNode } from '../../common/services/registry';
import { dec } from '../../common/services/decimal';

// Import validators
import { TransferTxValidator } from './validators/TransferTxValidator';
import { GenesisTxValidator } from './validators/GenesisTxValidator';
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
import type { ValidateOptions } from './validators/TxValidator';

import { logger } from '../../common/util/logger';

const RESPONSE_TIMEOUT_MS = 2_000;
const RESPONSE_TIMEOUT_MESSAGE = 'Timed out waiting for transaction response';

type TxSendResponse = Parameters<BlockchainEvents[typeof EVENTS.TRANSACTION_RESPONSE]>[0];

/** Outcome of a public API submission: included by the engine, still pending when the wait ended, or rejected */
export interface SubmitSignedTxResult {
    txid: string;
    status: 'included' | 'pending' | 'rejected';
    errors?: string[];
}


// Transaction creator registry - singleton instances for high TPS
const txCreators: Record<TxType, TxCreator> = {
    [TxType.GENESIS]: null as any, // Genesis transactions not created via API
    [TxType.TRANSFER]: new TransferTxCreator(),
    [TxType.CONTRACT_CALL]: new ContractCallTxCreator(),
    [TxType.CONTRACT]: new ContractTxCreator(),
    [TxType.CONTRACT_UPGRADE]: new ContractUpgradeTxCreator(),
    [TxType.SBRIT_MINT]: new MintTxCreator(),
    [TxType.BOOTSTRAP_DEPLOY]: new BootstrapDeployTxCreator(),
    [TxType.BOOTSTRAP_CALL]: new BootstrapCallTxCreator()
};

// Transaction validator registry - singleton instances for performance
const txValidators: Record<TxType, any> = {
    [TxType.GENESIS]: new GenesisTxValidator(),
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
        'genesis': TxType.GENESIS,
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

function getTxcreators(params: any): { creator: TxCreator, txParams: any } {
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

function getTxValidator(tx: Transaction): any {
    const validator = txValidators[tx.type];
    return validator;
}

/**
    * Clone a transaction
    */
export function cloneTX(tx: Transaction): Transaction {
    return JSON.parse(JSON.stringify(tx));
}

/**
    * Check if two transactions are equal
    */
export function equalsTX(tx1: Transaction, tx2: Transaction): boolean {
    return JSON.stringify(tx1) === JSON.stringify(tx2);
}


/**
    * Create transaction from JSON (RPC/API/network messages)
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

export function deserializeTransaction(jsonString: string): Transaction {
    try {
        const json = JSON.parse(jsonString);
        return txFromJSON(json);
    } catch (error) {
        throw new Error(`Failed to deserialize transaction: ${error}`);
    }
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

    await validator.ValidateTx(tx, options);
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
        throw new AppError(ErrorCode.ERR_VALIDATE_TRANSACTION, 'Invalid sequence number. The new transaction sequence must incease the existing sequence by 1', { from: tx.from, sequence: tx.sequence });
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

export async function createTransaction(params: unknown): Promise<Transaction> {
    try {
        const { creator, txParams } = getTxcreators(params);
        if (!creator) {
            throw new Error(`Transaction creator not implemented for type: ${txParams && txParams.type ? txParams.type : 'unknown' }`);
        }

        return await creator.createTx(txParams);
    }
    catch (error) {
        throw new Error(`Transaction creation failed: ${(error as Error).message}`);
    }
}


function formatResponse(txRepsonse: TxSendResponse, transaction: Transaction): string {
    let responsemsg: string = '';
    if (txRepsonse.success) {
        const txIdMessage = txRepsonse.txId ? ` txid: ${txRepsonse.txId}` : '';
        responsemsg = `Transaction accepted. ${txIdMessage}`;
    } else {
        const errors = txRepsonse.errors && txRepsonse.errors.length > 0 ? txRepsonse.errors.join('; ') : 'Unknown error';
        responsemsg = `Transaction rejected. TX type: ${transaction.type}, error: ${errors}`;
    }
    return responsemsg
}

/**
 * Submit the serialized transaction to the mempool and wait for the engine's response.
 * With a txId the wait resolves only on the response for that transaction (the engine answers with the
 * txId, the pool's failure answers with the requestId), so concurrent public API submissions do not
 * receive each other's result; without one the first response resolves it, as the CLI callers expect.
 */
async function waitForTransactionResponse(serializedTx: string, txId?: string): Promise<TxSendResponse> {
    const requestId = bytesToHex(randomBytes(16));
    try {
        return await new Promise<TxSendResponse>((resolve, reject) => {
            let timeoutId: NodeJS.Timeout | null = null;

            const onResponse = (result: TxSendResponse) => {
                if (txId && result.txId !== txId && result.requestId !== requestId) {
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
                eventBus.emit(EVENTS.TRANSACTION_SUBMIT, { requestId, txJson: serializedTx });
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
 * Submit a transaction signed elsewhere (public API): submit to the mempool and report whether the engine
 * included it, is still processing it when the wait ends, or rejected it. The caller has verified the
 * signature, the address ownership, the sequence and the balance; the set flow attests it.
 */
export async function SubmitSignedTx(tx: Transaction): Promise<SubmitSignedTxResult> {
    const txId = computeTxId(tx);

    const response = await waitForTransactionResponse(txToString(tx), txId);
    if (response.success) {
        return { txid: txId, status: 'included' };
    }
    if (response.errors?.[0] === RESPONSE_TIMEOUT_MESSAGE) {
        return { txid: txId, status: 'pending' };
    }
    return { txid: txId, status: 'rejected', errors: response.errors ?? ['Transaction rejected'] };
}

export async function SendTx(
    from: string,
    to: string,
    asset: string,
    amount: string,
    publickey: string,
    privatekey: string): Promise<string> {

    if (!from || !to || !asset || !amount || !publickey || !privatekey) {
        throw new Error('Missing required parameters: from, to, asset, amount, publickey, privatekey');
    }

    const params = {
        type: TxType.TRANSFER,
        from: from,
        to: to,
        asset: asset,
        amount: amount,
        publickey: publickey,
        privatekey: privatekey
    };

    // call the Transaction layer to create the transaction
    const transaction = await createTransaction(params);
    const txId = computeTxId(transaction);

    // serialize transaction to string
    const serializedTx = txToString(transaction);

    // submit to the mempool and wait for the response to this transaction
    const response = await waitForTransactionResponse(serializedTx, txId);
    const responsemsg: string = formatResponse(response, transaction);
    return responsemsg;
}

export async function DeployContractTx(
    from: string,
    to: string,
    publickey: string,
    privatekey: string,
    contractCodePath: string
): Promise<string> {

    if (!from || !to || !publickey || !privatekey || !contractCodePath) {
        throw new Error('Missing required deployment parameters');
    }

    const txParams = {
        type: TxType.CONTRACT,
        from,
        to,
        publickey,
        privatekey,
        contractCodePath
    } as const;

    const transaction = await createTransaction(txParams);
    const txId = computeTxId(transaction);

    const serializedTx = txToString(transaction);

    const response = await waitForTransactionResponse(serializedTx, txId);
    const responsemsg: string = formatResponse(response, transaction);
    return responsemsg;
}

export async function SendContractCallTx(
    from: string,
    to: string,
    asset: string,
    method: string,
    data: any,
    publickey: string,
    privatekey: string
): Promise<string> {

    if (!from || !to || !asset || !method || !publickey || !privatekey) {
        throw new Error('Missing required parameters: from, to, asset, method, publickey, privatekey');
    }

    const transaction = await createTransaction({
        type: TxType.CONTRACT_CALL,
        from: from,
        to: to,
        amount: '0',
        asset: asset,
        method: method,
        data: data,
        publickey: publickey,
        privatekey: privatekey
    });

    const txId = computeTxId(transaction);

    const serializedTx = txToString(transaction);
    const response = await waitForTransactionResponse(serializedTx, txId);

    const responsemsg: string = formatResponse(response, transaction);
    return responsemsg;
}

/**
 * Build the unsigned contract call transaction of a multisig (governance) call.
 * The sender's sequence, the contract metadata and the fee placeholder are resolved from state.
 * Signatures are collected separately, signer by signer through the pending store.
 */
export async function CreateUnsignedMultisigTx(
    from: string,
    to: string,
    asset: string,
    method: string,
    data: any
): Promise<ContractCallTransaction> {

    if (!from || !to || !method) {
        throw new Error('Missing required parameters: from, to, method');
    }

    logger.debug('Creating unsigned contract call transaction', { from, to, method });

    const tx = await createTransaction({
        type: TxType.CONTRACT_CALL,
        from: from,
        to: to,
        amount: '0',
        asset: asset,
        data: data,
        method: method,
        isMultisig: true
    });

    return tx as ContractCallTransaction;
}

/**
 * Send system mint transaction
 * Used by MintEpochScheduler to create and submit scheduled mint transactions
 *
 * @param epochId - The epoch number being minted
 * @param policyVersion - The mint policy version to use
 * @param rules - The mint rules from governance
 * @returns Response message indicating success or failure
 */
export async function SendMintTx(publickey: string, privatekey: string): Promise<string> {

    try {

        logger.debug('[SendMintTx] Creating mint transaction');

        const params = {
            type: TxType.SBRIT_MINT,
            asset: AssetId.SBRIT,
            from: SYSTEM_MINT_ADDRESS,
            to: SYSTEM_MINT_ADDRESS,
            amount: '0',
            publickey: publickey,
            privatekey: privatekey
        };
        const transaction = await createTransaction(params);

        // Compute transaction ID
        const txId = computeTxId(transaction);

        // Serialize complete transaction
        const serializedTx = txToString(transaction);

        logger.debug('[SendMintTx] Waiting for mempool reply...', { txId });

        // Submit to mempool and wait for the response to this transaction
        const response = await waitForTransactionResponse(serializedTx, txId);

        const responsemsg: string = formatResponse(response, transaction);
        return responsemsg;

    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('[SendMintTx] Failed to submit mint transaction', { error: message });
        throw new Error(`Failed to submit mint transaction: ${message}`);
    }
}

