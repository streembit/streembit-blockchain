/**
 * Address ownership validation
 *
 * At least one signer of a transaction must control its from address. The rule is the SDK's
 * validateTransactionAddressOwnership; this wrapper adds the node's error codes.
 */

import { Transaction } from 'streembit-bc-types';
import { validateTransactionAddressOwnership as signerControlsFrom } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../../common/errors';

/**
 * Validate that a transaction signer owns the from address.
 * Succeeds if ANY signature's public key derives to tx.from, so multi-sig signatures can be in any order.
 */
export function validateTransactionAddressOwnership(tx: Transaction): boolean {
    if (!tx.signature || !Array.isArray(tx.signature) || tx.signature.length === 0) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Cannot validate address ownership: no signatures', { field: 'signature' });
    }
    if (!signerControlsFrom(tx)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION_ADDRESSOWNER, 'None of the signers control the from address', { from: tx.from, signatureCount: tx.signature.length });
    }
    return true;
}
