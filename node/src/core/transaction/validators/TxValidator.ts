

import { Transaction, TransactionFee, NSkey } from 'streembit-bc-types';
import { get as storageGet } from '../../../storage/index';
import { ChainId, Version } from '../../../common/services/config';
import { validateTransactionSignatures } from './signatureValidator';
import { AppError, ErrorCode } from '../../../common/errors';
import { validateAmount } from 'streembit-bc-sdk';
import { AssetId, SBRIT_FEE_AMOUNT } from 'streembit-bc-types';


/**
 * signaturesVerified: the caller verified the signatures already (the creator's verdict on a transaction the pool
 * admitted: every pool entry was verified at the public route or built and signed by this node), so the base
 * validation does not verify them again. A validator never sets it: it checks what the creator sent.
 */
export interface ValidateOptions {
    signaturesVerified?: boolean;
}

export abstract class TxValidator  {

    constructor() {
    }

    abstract ValidateTx(tx: Transaction, options?: ValidateOptions): Promise<boolean>;

    public async baseValidatation(tx: Transaction, options: ValidateOptions = {}): Promise<boolean> {
        // First check if we have a valid transaction object
        if (!tx || typeof tx !== 'object') {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION,'Invalid transaction object');
        }

        // Validate salt
        const saltValidation = this.validateSalt(tx.salt);
        if(!saltValidation ) {
            throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_SALT);
        }

        // Validate chain ID
        const chainIdValidation = this.validateChainId(tx.chainId);
        if(!chainIdValidation) {
            throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_CHAINID);
        }

        // Validate version
        const versionValidation = this.validateVersion(tx.version);
        if(!versionValidation) {
            throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_VERSION);
        }

        // Validate timestamp
        const timestampValidation = await this.validateTimestamp(tx.timestamp);
        if(!timestampValidation) {
            throw new Error(
                ErrorCode.ERR_INVALID_TRANSACTION_TIMESTAMP,
            );
        }

        if (!options.signaturesVerified) {
            const signatureValidation = this.validateSignatures(tx);
            if (!signatureValidation) {
                throw new Error( ErrorCode.ERR_INVALID_SIGNATURE);
            }
        }

        return true;
    }

    public validateSignatures(tx: Transaction): boolean {
        // The signature rules are the SDK's, applied through the node's signatureValidator wrapper
        const result = validateTransactionSignatures(tx);
        if (!result.valid) {
            throw new Error(result.error?.message ?? 'Signature validation failed');
        }
        return true;
    }

    /**
     * Validate chain ID
     * Must match the network's configured chainId
     */
    protected validateChainId(chainId: number): boolean {
        let error: string = '';

        // First check basic format
        if (chainId === undefined || chainId === null) {
            error = 'Missing chainId';
        } else if (typeof chainId !== 'number') {
            error = 'ChainId must be a number';
        } else if (!Number.isInteger(chainId)) {
            error = 'ChainId must be an integer';
        } else if (chainId <= 0) {
            error = 'ChainId must be positive';
        } else {
            // Now check it matches the network's chainId
            const expectedChainId = ChainId();
            if (chainId !== expectedChainId) {
                throw new Error( `Invalid chainId: expected ${expectedChainId}, got ${chainId}`);
            }
        }

        if (error.length > 0) {
            throw new Error(error);
        }

        return true;
    }

    /**
     * Validate version
     * Currently must be 1
     */
    protected validateVersion(version: number): boolean {
        if (version === undefined || version === null) {
            throw new Error('Missing version');
        } else if (typeof version !== 'number') {
            throw new Error( 'Version must be a number');
        } else if (version !== Version()) {
            throw new Error( `Version must be ${Version()}`);
        }
        return true;
    }

    /**
     * Validate public key format
     * Must be hex string, either 33 bytes (compressed) or 65 bytes (uncompressed)
     */
    protected validatePublicKey(publickey: string): boolean {
        let error: string = '';

        if (publickey === undefined || publickey === null) {
            error = 'Missing publickey';
        } else if (typeof publickey !== 'string') {
            error = 'Public key must be a string';
        } else if (!/^[0-9a-fA-F]+$/.test(publickey)) {
            error = 'Public key must be a hex string';
        } else if (publickey.length !== 66 && publickey.length !== 130) {
            // 33 bytes = 66 hex chars (compressed), 65 bytes = 130 hex chars (uncompressed)
            error = 'Public key must be 33 bytes (compressed) or 65 bytes (uncompressed)';
        }

        if (error) {
            throw new Error(error);
        }

        return true
    }

    /**
     * Validate timestamp
     */
    protected async validateTimestamp(timestamp: number): Promise<boolean> {
        let error: string = '';

        if (timestamp === undefined || timestamp === null) {
            error = 'Missing timestamp';
        } else if (typeof timestamp !== 'number') {
            error = 'Timestamp must be a number';
        } else if (!Number.isInteger(timestamp) || timestamp < 0) {
            error = 'Timestamp must be a positive integer';
        } else {
            const genesisTimestampRaw = await storageGet(NSkey.genesisTimestamp());
            if (!genesisTimestampRaw) {
                error = 'Genesis timestamp not found in chain state';
            } else {
                const genesisTimestamp = parseInt(Buffer.from(genesisTimestampRaw).toString(), 10);
                if (timestamp < genesisTimestamp) {
                    error = `Timestamp must be at or after the genesis timestamp (${genesisTimestamp})`;
                }
            }
        }

        if (error) {
            throw new Error(error);
        }

        return true;
    }

    /**
     * Validate salt format
     * Salt must be 16 bytes (32 hex characters) for uniqueness
     *
     * @param salt - Salt string to validate
     * @returns Object with valid flag and optional error message
     */
    protected validateSalt(salt: string): boolean {
        let error: string = '';

        if (salt === undefined || salt === null) {
            error = 'Missing salt';
        } else if (typeof salt !== 'string') {
            error = 'Salt must be a string';
        } else if (!/^[0-9a-fA-F]+$/.test(salt)) {
            error = 'Salt must be a hex string';
        } else if (salt.length !== 32 && salt.length !== 64) {
            // 32 chars = 16 bytes, 64 chars = 32 bytes
            error = 'Salt must be 16 or 32 bytes (32 or 64 hex characters)';
        }

        if (error) {
            throw new Error(error);
        }

        return true;
    }

    /**
     * Validate transaction fee
     * Checks fee object structure, asset, and that the amount is the fixed protocol fee of the fee asset. The
     * recipient is not on the transaction: the fee goes to the attester named in the block header.
     *
     * @param fee - Transaction fee to validate
     * @param txAsset - Transaction asset (fee.asset must match for transfers, must be SBRIT for contracts)
     * @param requireAssetMatch - If true, fee.asset must match txAsset. If false, fee.asset must be SBRIT
     * @returns Array of validation errors (empty if valid)
     */
    protected validateFee(fee: TransactionFee | undefined, txAsset: AssetId, requireAssetMatch: boolean = true): boolean {

        // Fee must exist
        if (!fee) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Transaction missing mandatory fee', { field: 'fee' });
        }

        // Fee must be an object
        if (typeof fee !== 'object') {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Fee must be an object', { field: 'fee', type: typeof fee });
        }

        // Validate fee amount
        if (!validateAmount(fee.amount, { minAmount: '0.00000001' })) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid fee amount: ${fee.amount}. Must be a positive decimal with up to 8 decimal places`, { field: 'fee.amount', value: fee.amount });
        }

        // Validate fee asset
        if (requireAssetMatch) {
            // For transfers: fee.asset must match transaction asset
            if (fee.asset !== txAsset) {
                throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Fee asset must match transaction asset', { field: 'fee.asset', feeAsset: fee.asset, txAsset });
            }
        } else {
            // For contracts: fee.asset must be SBRIT
            if (fee.asset !== AssetId.SBRIT) {
                throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Fee asset must be SBRIT for contract transactions', { field: 'fee.asset', feeAsset: fee.asset });
            }
        }

        // The fee is fixed by the protocol; any other amount is refused
        const fixedAmount = SBRIT_FEE_AMOUNT;
        if (fee.amount !== fixedAmount) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Fee amount ${fee.amount} is not the protocol fee ${fixedAmount} ${fee.asset}`, { field: 'fee.amount', value: fee.amount, expected: fixedAmount });
        }

        return true;
    }

}