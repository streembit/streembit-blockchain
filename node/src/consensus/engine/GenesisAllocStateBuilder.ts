/**
 * processGenesisPolicy - Handles the GENESIS transaction: records the bootstrap policy; genesis creates no SBRIT
 */

import { GenesisPolicyTx, Transaction, TxType } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../../common/errors';
import { buildGenesisPolicyStates } from '../../core/utils/genesis_helper';
import { requireView } from '../../storage';

export async function processGenesisPolicy(tx: Transaction): Promise<void> {
    // Type guard with validation
    if (tx.type !== TxType.GENESIS) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Wrong processor called for transaction type: ${tx.type}`, { expected: TxType.GENESIS, actual: tx.type });
    }

    // The shared helper builds the policy state, so creation and replay write the same bytes on every node
    await requireView().applyOps(buildGenesisPolicyStates(tx as GenesisPolicyTx));
}
