/**
 * Contract Upgrade Transaction Validator
 *
 * Validates ContractUpgradeTx (TxType.CONTRACT_UPGRADE) for upgrading existing contracts.
 *
 * Key validations:
 * - Correct transaction type (CONTRACT_UPGRADE)
 * - Valid contract CID (to field)
 * - Contract exists and is upgradeable
 * - New code and sandbox hashes are valid
 * - Version number is incremented correctly
 * - Signed by the Accountable Node: one signature, by the Accountable Node key
 * - Amount is 0
 * - Asset is SBRIT
 */

import { TxValidator, type ValidateOptions } from "./TxValidator";

import {
    Transaction,
    ContractUpgradeTx,
    TxType,
    ContractVersion,
    ContractMetadata
} from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { validateAddress, isContractAddress } from 'streembit-bc-sdk';
import { blake2b256, bytesToHex } from 'streembit-bc-sdk';
import { verifyANSignature } from '../../../common/services/registry';
import { get as storageGet } from '../../../storage/index';
import { NSkey } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../../../common/errors';
import { validateTransactionAddressOwnership } from '../common/addressValidator';

/**
 * Validator for contract upgrade transactions
 */
export class ContractUpgradeTxValidator extends TxValidator {

    /**
     * Validates a contract upgrade transaction
     * @param tx - Transaction to validate
     * @returns ValidationResult with valid flag and any errors
     */
    async ValidateTx(tx: Transaction, options: ValidateOptions = {}): Promise<boolean> {

        // 1. Type validation
        if (tx.type !== TxType.CONTRACT_UPGRADE) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                `Invalid transaction type: expected ${TxType.CONTRACT_UPGRADE}, got ${tx.type}`,
                { expected: TxType.CONTRACT_UPGRADE, actual: tx.type }
            );
        }

        // Cast to ContractUpgradeTx for type safety
        const upgradeTx = tx as ContractUpgradeTx;

        // 2. Contract CID (to field) validation
        if (!upgradeTx.to) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                'Missing contract CID (to address)',
                { field: 'to' }
            );
        } else if (!validateAddress(upgradeTx.to)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                `Invalid contract CID format: ${upgradeTx.to}`,
                { field: 'to', value: upgradeTx.to }
            );
        } else if (!isContractAddress(upgradeTx.to)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                `To address must be a contract address (start with 'C'): ${upgradeTx.to}`,
                { field: 'to', value: upgradeTx.to }
            );
        } else {
            // 3. Verify contract exists
            await this.validateContractExists(upgradeTx.to);
        }

        // 4. Amount validation - must be '0'
        if (upgradeTx.amount === undefined || upgradeTx.amount === null) {
            throw new AppError(
                ErrorCode.ERR_INVALID_AMOUNT,
                'Missing amount',
                { field: 'amount' }
           );
        } else if (typeof upgradeTx.amount !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_AMOUNT,
                'Amount must be a string',
                { field: 'amount', type: typeof upgradeTx.amount }
           );
        } else if (upgradeTx.amount !== '0') {
            throw new AppError(
                ErrorCode.ERR_INVALID_AMOUNT,
                `Contract upgrade amount must be '0', got: ${upgradeTx.amount}`,
                { field: 'amount', value: upgradeTx.amount }
           );
        }

        // 5. Asset validation - must be SBRIT
        if (!upgradeTx.asset) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing asset',
                { field: 'asset' }
           );
        } else if (upgradeTx.asset !== AssetId.SBRIT) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                `Invalid asset: ${upgradeTx.asset}. Contract upgrade must use SBRIT`,
                { field: 'asset', value: upgradeTx.asset }
           );
        }

        // 6. New code validation - must be hex-encoded, non-empty
        if (!upgradeTx.code) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing new contract code',
                { field: 'code' }
           );
        } else if (typeof upgradeTx.code !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code must be a string',
                { field: 'code', type: typeof upgradeTx.code }
           );
        } else if (upgradeTx.code.length === 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code cannot be empty',
                { field: 'code' }
           );
        } else if (!/^[0-9a-fA-F]+$/.test(upgradeTx.code)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code must be valid hex string',
                { field: 'code' }
           );
        } else if (upgradeTx.code.length % 2 !== 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code hex string must have even length',
                { field: 'code', length: upgradeTx.code.length }
           );
        }

        // 7. Sandbox validation - must be hex-encoded, non-empty
        if (!upgradeTx.sandbox) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing new sandbox code',
                { field: 'sandbox' }
           );
        } else if (typeof upgradeTx.sandbox !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code must be a string',
                { field: 'sandbox', type: typeof upgradeTx.sandbox }
           );
        } else if (upgradeTx.sandbox.length === 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code cannot be empty',
                { field: 'sandbox' }
           );
        } else if (!/^[0-9a-fA-F]+$/.test(upgradeTx.sandbox)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code must be valid hex string',
                { field: 'sandbox' }
           );
        } else if (upgradeTx.sandbox.length % 2 !== 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code hex string must have even length',
                { field: 'sandbox', length: upgradeTx.sandbox.length }
           );
        }

        // 8. CodeHash validation - must match hash of new code
        if (!upgradeTx.codeHash) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing codeHash',
                { field: 'codeHash' }
           );
        } else if (typeof upgradeTx.codeHash !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'CodeHash must be a string',
                { field: 'codeHash', type: typeof upgradeTx.codeHash }
           );
        } else if (upgradeTx.code) {
            // Verify codeHash matches the new code
            try {
                const codeBuffer = Buffer.from(upgradeTx.code, 'hex');
                const computedCodeHash = bytesToHex(blake2b256(codeBuffer));
                if (computedCodeHash !== upgradeTx.codeHash) {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_TRANSACTION,
                        `CodeHash mismatch: expected ${computedCodeHash}, got ${upgradeTx.codeHash}`,
                        { field: 'codeHash', expected: computedCodeHash, actual: upgradeTx.codeHash }
                   );
                }
            } catch (error) {
                throw new AppError(
                    ErrorCode.ERR_INVALID_TRANSACTION,
                    `Failed to compute codeHash: ${(error as Error).message}`,
                    { field: 'codeHash' }
               );
            }
        }

        // 9. SandboxHash validation - must match hash of new sandbox
        if (!upgradeTx.sandboxHash) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing sandboxHash',
                { field: 'sandboxHash' }
           );
        } else if (typeof upgradeTx.sandboxHash !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'SandboxHash must be a string',
                { field: 'sandboxHash', type: typeof upgradeTx.sandboxHash }
           );
        } else if (upgradeTx.sandbox) {
            // Verify sandboxHash matches the new sandbox
            try {
                const sandboxBuffer = Buffer.from(upgradeTx.sandbox, 'hex');
                const computedSandboxHash = bytesToHex(blake2b256(sandboxBuffer));
                if (computedSandboxHash !== upgradeTx.sandboxHash) {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_TRANSACTION,
                        `SandboxHash mismatch: expected ${computedSandboxHash}, got ${upgradeTx.sandboxHash}`,
                        { field: 'sandboxHash', expected: computedSandboxHash, actual: upgradeTx.sandboxHash }
                   );
                }
            } catch (error) {
                throw new AppError(
                    ErrorCode.ERR_INVALID_TRANSACTION,
                    `Failed to compute sandboxHash: ${(error as Error).message}`,
                    { field: 'sandboxHash' }
                );
            }
        }

        // 10. Version validation
        if (upgradeTx.version === undefined || upgradeTx.version === null) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing version number',
                { field: 'version' }
            );
        } else if (typeof upgradeTx.version !== 'number') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Version must be a number',
                { field: 'version', type: typeof upgradeTx.version }
            );
        } else if (!Number.isInteger(upgradeTx.version)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Version must be an integer',
                { field: 'version', value: upgradeTx.version }
            );
        } else if (upgradeTx.version < 2) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Version must be >= 2 (version 1 is initial deployment)',
                { field: 'version', value: upgradeTx.version }
            );
        } else if (upgradeTx.to) {
            // Validate version is incremented correctly
            await this.validateVersionIncrement(upgradeTx.to, upgradeTx.version);
        }

        // 11. Only the Accountable Node upgrades contracts: one signature, by the Accountable Node key
        await verifyANSignature(upgradeTx);

        // 12. Address ownership validation
        // Validate that first signer controls the from address
        const ownershipResult = validateTransactionAddressOwnership(upgradeTx);
        if (!ownershipResult) {
            throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_ADDRESSOWNER);
        }

        // 13. Fee validation
        const feeErrors = this.validateFee(upgradeTx.fee, AssetId.SBRIT, false);
        if (!feeErrors) {
            throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_FEES);
        }

        // Get base validation (includes salt, chainId, version, timestamp, signature verification)
        const baseValidation = await super.baseValidatation(tx, options);
        if (!baseValidation) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Base validation error',
            );
        }

        return true;
    }

    /**
     * Validate that contract exists
     */
    private async validateContractExists(contractCID: string): Promise<void> {
        try {
            const metaKey = NSkey.accountMeta(contractCID);
            const metaBytes = await storageGet(metaKey);

            if (!metaBytes) {
                throw new AppError(
                    ErrorCode.ERR_CONTRACT_NOT_FOUND,
                    `Contract not found at CID: ${contractCID}`,
                    { field: 'to', value: contractCID }
                );
            }

            const metadata: ContractMetadata = JSON.parse(new TextDecoder().decode(metaBytes));

            if (metadata.type !== 'contract') {
                throw new AppError(
                    ErrorCode.ERR_INVALID_TRANSACTION,
                    `Address ${contractCID} is not a contract (type: ${metadata.type})`,
                    { field: 'to', value: contractCID, actualType: metadata.type }
                );
            }

            if (!metadata.versions || !Array.isArray(metadata.versions)) {
                throw new AppError(
                    ErrorCode.ERR_INVALID_TRANSACTION,
                    `Contract ${contractCID} has invalid version history`,
                    { field: 'to', value: contractCID }
                );
            }
        } catch (error) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                `Failed to validate contract existence: ${(error as Error).message}`,
                { field: 'to', value: contractCID }
            );
        }
    }

    /**
     * Validate version increment
     */
    private async validateVersionIncrement(contractCID: string, newVersion: number): Promise<void> {
        try {
            const metaKey = NSkey.accountMeta(contractCID);
            const metaBytes = await storageGet(metaKey);

            if (!metaBytes) {
                throw new AppError(
                    ErrorCode.ERR_INVALID_TRANSACTION,
                    `Meta bytes for ${contractCID} does not exist`,
                );
            }

            const metadata: ContractMetadata = JSON.parse(new TextDecoder().decode(metaBytes));
            const versions: ContractVersion[] = metadata.versions || [];

            // Get current version (highest version number)
            const currentVersion = Math.max(...versions.map(v =>
                typeof v.version === 'number' ? v.version : parseInt(v.version.toString(), 10)
            ));

            // New version must be current + 1
            if (newVersion !== currentVersion + 1) {
                throw new AppError(
                    ErrorCode.ERR_INVALID_TRANSACTION,
                    `Version must be ${currentVersion + 1}, got ${newVersion}`,
                    { field: 'version', expected: currentVersion + 1, actual: newVersion }
                );
            }
        } catch (error) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                `Failed to validate version: ${(error as Error).message}`,
                { field: 'version' }
            );
        }
    }
}
