/**
 * processContractCall - Handles CONTRACT_CALL transaction state changes
 */

import {
    ContractCallTransaction,
    Transaction,
    TxType,
    ContractExecutionResult,
    BalanceChange,
    type BootstrapCallTx,
    type TransactionFee
} from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { Execute } from '../../core/contract/ContractEngine';
import { computeTxId } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { requireView } from '../../storage';
import { StateBuilder } from './StateBuilder';
import { handleBalanceChanges, applyFees } from './BatchOpHelper';

/** A contract call carries the fee: it is debited and accumulated for the attester */
export async function processContractCall(tx: Transaction): Promise<void> {
    // Type guard with validation
    if (tx.type !== TxType.CONTRACT_CALL) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            `Wrong processor called for transaction type: ${tx.type}`,
            { expected: TxType.CONTRACT_CALL, actual: tx.type }
        );
    }

    const contractTx = tx as ContractCallTransaction;

    if (!contractTx.fee) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            'Contract call transaction missing fee',
            { txType: contractTx.type }
        );
    }

    await applyContractCall(contractTx, contractTx.fee);
}

/** A bootstrap method call during the bootstrap: fee-free by type */
export async function processBootstrapCall(tx: Transaction): Promise<void> {
    if (tx.type !== TxType.BOOTSTRAP_CALL) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Wrong processor called for transaction type: ${tx.type}`, { expected: TxType.BOOTSTRAP_CALL, actual: tx.type });
    }
    await applyContractCall(tx as BootstrapCallTx, null);
}

/**
 * The call's state changes, shared by the ordinary and the bootstrap call: the contract run, its writes and
 * balance changes, the sequence. With no fee (a bootstrap call) nothing is debited and nothing credited.
 */
export async function applyContractCall(contractTx: ContractCallTransaction | BootstrapCallTx, fee: TransactionFee | null): Promise<void> {
    logger.debug('Processing CONTRACT_CALL', {
        from: contractTx.from,
        to: contractTx.to,
        method: contractTx.method
    });

    // Execute the contract
    const contractResult: ContractExecutionResult = await Execute(contractTx);
    if (!contractResult.success) {
        throw new AppError(ErrorCode.ERR_CONTRACT_EXECUTION_FAILED, contractResult.error || 'Contract execution failed',{ txId: computeTxId(contractTx) });
    }

    const view = requireView();

    // The contract's storage writes, then its balance changes, into the view
    await view.applyOps(contractResult.ops);
    await handleBalanceChanges(contractResult.balanceChanges as BalanceChange[]);

    // Debit the fee from the caller
    if (fee) {
        await applyFees(contractTx.from, contractTx.asset as AssetId);
    }

    // Update sender sequence
    await view.applyOps([StateBuilder.updateSequence(contractTx.from, contractTx.sequence)]);

    // The fee goes to the block's attester, credited once at commit
    if (fee) {
        view.addFee(contractTx.asset as AssetId, fee.amount);
    }
}


