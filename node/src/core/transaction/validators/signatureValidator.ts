import { Transaction } from 'streembit-bc-types';
import { validateTransactionSignatures as sdkValidateTransactionSignatures } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../../common/errors';

export interface SignatureValidationResult {
    valid: boolean;
    error?: AppError;
}

/**
 * Validate transaction signatures: non-empty, at most MAX_ALLOWED_SIGNATURES, unique public keys,
 * every signature verifies over the signing preimage. The rules are the SDK's; this wrapper adds the
 * node's error code. Used by the consensus layer and by the contract services.
 */
export function validateTransactionSignatures(tx: Transaction): SignatureValidationResult {
    const result = sdkValidateTransactionSignatures(tx);
    if (!result.valid) {
        return { valid: false, error: new AppError(ErrorCode.ERR_INVALID_SIGNATURE, result.error ?? 'Signature validation failed', { field: 'signature' }) };
    }
    return { valid: true };
}
