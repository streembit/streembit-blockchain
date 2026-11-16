/**
 * Verify worker - the signature checks of one chunk of transactions on a worker thread (see verifypool.ts)
 *
 * The rules are the SDK's, applied through the node's signatureValidator wrapper, the same function the main
 * thread uses. The worker holds no state and reads nothing: a chunk in, one result per transaction out, in order.
 */

import type { Transaction } from 'streembit-bc-types';
import { validateTransactionSignatures } from '../../core/transaction/validators/signatureValidator';

interface SignatureCheck {
    valid: boolean;
    error?: string;
}

function verifyChunk(transactions: Transaction[]): SignatureCheck[] {
    return transactions.map(tx => {
        const result = validateTransactionSignatures(tx);
        return result.valid ? { valid: true } : { valid: false, error: result.error?.message ?? 'Signature validation failed' };
    });
}

export = verifyChunk;
