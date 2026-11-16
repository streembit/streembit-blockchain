/**
 * processTransfer - Handles TRANSFER transaction state changes
 */

import { TransferTransaction, Transaction, TxType, NSkey } from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { getBalance } from '../../core/account/Account';
import { dec } from '../../common/services/decimal';
import { AppError, ErrorCode } from '../../common/errors';
import { requireView } from '../../storage';
import { StateBuilder } from './StateBuilder';

/**
 * A transfer always carries the fee: it is debited with the amount and accumulated for the attester. Every
 * write goes to the state view of the running pass.
 */
export async function processTransfer(tx: Transaction): Promise<void> {
    // Type guard with validation
    if (tx.type !== TxType.TRANSFER) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            `Wrong processor called for transaction type: ${tx.type}`,
            { expected: TxType.TRANSFER, actual: tx.type }
        );
    }

    const transferTx = tx as TransferTransaction;

    if (!transferTx.fee) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            'Transfer transaction missing fee',
            { txType: transferTx.type }
        );
    }

    const view = requireView();
    const asset = transferTx.asset as AssetId;

    // Debit sender (amount + fee)
    const fromBalance = await getBalance(transferTx.from, asset);
    const totalDebit = dec(transferTx.amount).plus(transferTx.fee.amount);
    const newFromBalance = dec(fromBalance).minus(totalDebit);

    if (newFromBalance.lt('0')) {
        throw new AppError(
            ErrorCode.ERR_INSUFFICIENT_BALANCE,
            `Insufficient balance: ${transferTx.from} has ${fromBalance}, needs ${totalDebit.toString()}`,
            { from: transferTx.from, balance: fromBalance, required: totalDebit.toString() }
        );
    }

    const fromKey = NSkey.accountBalance(transferTx.from, asset);
    if (newFromBalance.eq('0')) {
        await view.del(fromKey);
    } else {
        await view.put(fromKey, Buffer.from(newFromBalance.toString()));
    }

    // Credit receiver, read after the debit so the view holds the sender's new balance first
    const toBalance = await getBalance(transferTx.to, asset);
    const newToBalance = dec(toBalance).plus(transferTx.amount);
    await view.put(NSkey.accountBalance(transferTx.to, asset), Buffer.from(newToBalance.toString()));

    // Update sender sequence
    await view.applyOps([StateBuilder.updateSequence(transferTx.from, transferTx.sequence)]);

    // The fee goes to the block's attester, credited once at commit
    view.addFee(asset, transferTx.fee.amount);
}
