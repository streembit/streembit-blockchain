import {
    NSkey,
    BalanceChange,
    AssetId,
    SBRIT_FEE_AMOUNT
} from 'streembit-bc-types';
import { encodeDeterministic } from 'streembit-bc-sdk';
import { dec } from '../../common/services/decimal';
import { getBalance } from '../../core/account/Account';
import { requireView } from '../../storage';

/**
 * Apply the balance changes a contract reported to the state view of the running pass. Each change is checked
 * against the balance the view holds (the block's state so far, including this transaction's earlier writes),
 * so a change built on a stale balance fails the transaction. A proposal carries at most one change per
 * address and asset.
 */
export async function handleBalanceChanges(balanceOps: BalanceChange[]): Promise<void> {
    const view = requireView();
    const seen = new Set<string>();

    for (const balanceOp of balanceOps) {
        const { address, oldBalance, newBalance, amount, asset, change } = balanceOp;

        const balanceKey = NSkey.accountBalance(address, asset as AssetId);
        if (seen.has(balanceKey)) {
            throw new Error(`Duplicate balance change for address ${address} and asset ${asset} at handleBalanceChanges()`);
        }
        seen.add(balanceKey);

        const currentBalance = await getBalance(address, asset);
        if (dec(currentBalance).eq(oldBalance) !== true) {
            throw new Error(`Balance mismatch for address ${address} and asset ${asset} at handleBalanceChanges()`);
        }

        const oldBalanceDec = dec(oldBalance);
        let newBal;
        if (change === 'credit') {
            newBal = oldBalanceDec.plus(amount);
        }
        else if (change === 'debit') {
            // Defense-in-depth: Verify sufficient balance for debit
            if (oldBalanceDec.lt(amount)) {
                throw new Error(`Insufficient balance for debit: ${oldBalance} < ${amount} for address ${address} asset ${asset}`);
            }
            newBal = oldBalanceDec.minus(amount);
        }
        else {
            throw new Error(`Invalid balance change type: ${change}`);
        }

        if (newBal.eq(newBalance) !== true) {
            throw new Error(`Contract result new balance ${newBalance} mismatch for address ${address} and asset ${asset} at handleBalanceChanges()`);
        }

        if (newBal.eq('0')) {
            await view.del(balanceKey);
        } else {
            await view.put(balanceKey, encodeDeterministic(newBal.toString()));
        }
    }
}

/**
 * Debit the fixed fee of the asset from the payer's balance in the state view; the balance read sees every
 * earlier write of the block and of this transaction. The attester's credit is accumulated by the view.
 */
export async function applyFees(from: string, asset: AssetId): Promise<void> {
    const view = requireView();
    const fromKey = NSkey.accountBalance(from, asset as AssetId);
    const feeAmount = SBRIT_FEE_AMOUNT;

    const fromBalance = dec(await getBalance(from, asset as AssetId));
    if (fromBalance.lt(feeAmount)) {
        throw new Error(`Insufficient balance to cover fee for address ${from}`);
    }
    const feeAdjustedBalance = fromBalance.minus(feeAmount);

    if (feeAdjustedBalance.eq('0')) {
        await view.del(fromKey);
    } else {
        await view.put(fromKey, encodeDeterministic(feeAdjustedBalance.toString()));
    }
}
