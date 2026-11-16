/**
 * Contract Deployment Transaction Validator
 *
 * Validates ContractTx (TxType.CONTRACT) for deploying new contracts.
 * This is distinct from:
 * - CONTRACT_GENESIS: Genesis system contracts (e.g., Treasury)
 * - CONTRACT_CALL: Calling existing contracts
 *
 * Validates:
 * - Correct transaction type (CONTRACT)
 * - Valid from address (deployer)
 * - Valid to address (derived contract address)
 * - Contract code and sandbox (hex-encoded, non-empty)
 * - Code hashes match the provided code
 * - Contract history structure
 * - Amount is 0 (deployments don't transfer value)
 * - Asset is SBRIT
 * - Location is valid (FS or VM)
 */

import { TxValidator, type ValidateOptions } from "./TxValidator";

import {
    Transaction,
    ContractTx,
    TxType,
    ContractLocation
} from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { validateAddress, isUserAddress, isContractAddress } from 'streembit-bc-sdk';
import { blake2b256, bytesToHex } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../../common/errors';
import { validateTransactionAddressOwnership } from '../common/addressValidator';
import { verifyANSignature } from '../../../common/services/registry';

/**
 * Validator for contract deployment transactions
 */
export class ContractTxValidator extends TxValidator {

    /**
     * Validates a contract deployment transaction
     * @param tx - Transaction to validate
     * @returns ValidationResult with valid flag and any errors
     */
    async ValidateTx(tx: Transaction, options: ValidateOptions = {}): Promise<boolean> {

        // 1. Type validation
        if (tx.type !== TxType.CONTRACT) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                `Invalid transaction type: expected ${TxType.CONTRACT}, got ${tx.type}`,
                { expected: TxType.CONTRACT, actual: tx.type }
            );
        }

        // Cast to ContractTx for type safety
        const contractTx = tx as ContractTx;

        // 2. Address validations
        // From address must be a valid user address (deployer)
        if (!contractTx.from) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                'Missing from address',
                { field: 'from' }
            );
        } else if (!validateAddress(contractTx.from)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                `Invalid from address format: ${contractTx.from}`,
                { field: 'from', value: contractTx.from }
            );
        } else if (!isUserAddress(contractTx.from)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                `From address must be a user address (start with 'S'): ${contractTx.from}`,
                { field: 'from', value: contractTx.from }
            );
        }

        // To address must be a valid contract address (derived from codeHash)
        if (!contractTx.to) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                'Missing to address',
                { field: 'to' }
            );
        } else if (!validateAddress(contractTx.to)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                `Invalid to address format: ${contractTx.to}`,
                { field: 'to', value: contractTx.to }
            );
        } else if (!isContractAddress(contractTx.to)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_ADDRESS,
                `To address must be a contract address (start with 'C'): ${contractTx.to}`,
                { field: 'to', value: contractTx.to }
            );
        }

        // 3. Amount validation
        // Must be '0' for contract deployment (no value transfer during deployment)
        if (contractTx.amount === undefined || contractTx.amount === null) {
            throw new AppError(
                ErrorCode.ERR_INVALID_AMOUNT,
                'Missing amount',
                { field: 'amount' }
            );
        } else if (typeof contractTx.amount !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_AMOUNT,
                'Amount must be a string',
                { field: 'amount', type: typeof contractTx.amount }
            );
        } else if (contractTx.amount !== '0') {
            throw new AppError(
                ErrorCode.ERR_INVALID_AMOUNT,
                `Contract deployment amount must be '0', got: ${contractTx.amount}`,
                { field: 'amount', value: contractTx.amount }
            );
        }

        // 4. Asset validation
        // Contract deployments always use SBRIT
        if (!contractTx.asset) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing asset',
                { field: 'asset' }
            );
        } else if (contractTx.asset !== AssetId.SBRIT) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                `Invalid asset: ${contractTx.asset}. Contract deployment must use SBRIT`,
                { field: 'asset', value: contractTx.asset }
            );
        }

        // 5. Code validation
        // Must be hex-encoded, non-empty
        if (!contractTx.code) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing contract code',
                { field: 'code' }
            );
        } else if (typeof contractTx.code !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code must be a string',
                { field: 'code', type: typeof contractTx.code }
            );
        } else if (contractTx.code.length === 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code cannot be empty',
                { field: 'code' }
            );
        } else if (!/^[0-9a-fA-F]+$/.test(contractTx.code)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code must be valid hex string',
                { field: 'code' }
            );
        } else if (contractTx.code.length % 2 !== 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Contract code hex string must have even length',
                { field: 'code', length: contractTx.code.length }
            );
        }

        // 6. Sandbox validation
        // Must be hex-encoded, non-empty
        if (!contractTx.sandbox) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing sandbox code',
                { field: 'sandbox' }
            );
        } else if (typeof contractTx.sandbox !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code must be a string',
                { field: 'sandbox', type: typeof contractTx.sandbox }
            );
        } else if (contractTx.sandbox.length === 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code cannot be empty',
                { field: 'sandbox' }
            );
        } else if (!/^[0-9a-fA-F]+$/.test(contractTx.sandbox)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code must be valid hex string',
                { field: 'sandbox' }
            );
        } else if (contractTx.sandbox.length % 2 !== 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Sandbox code hex string must have even length',
                { field: 'sandbox', length: contractTx.sandbox.length }
            );
        }

        // 7. CodeHash validation
        // Must match hash of code
        if (!contractTx.codeHash) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing codeHash',
                { field: 'codeHash' }
            );
        } else if (typeof contractTx.codeHash !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'CodeHash must be a string',
                { field: 'codeHash', type: typeof contractTx.codeHash }
            );
        } else if (contractTx.code) {
            // Verify codeHash matches the code
            try {
                const codeBuffer = Buffer.from(contractTx.code, 'hex');
                const computedCodeHash = bytesToHex(blake2b256(codeBuffer));
                if (computedCodeHash !== contractTx.codeHash) {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_TRANSACTION,
                        `CodeHash mismatch: expected ${computedCodeHash}, got ${contractTx.codeHash}`,
                        { field: 'codeHash', expected: computedCodeHash, actual: contractTx.codeHash }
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

        // 8. SandboxHash validation
        // Must match hash of sandbox
        if (!contractTx.sandboxHash) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing sandboxHash',
                { field: 'sandboxHash' }
            );
        } else if (typeof contractTx.sandboxHash !== 'string') {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'SandboxHash must be a string',
                { field: 'sandboxHash', type: typeof contractTx.sandboxHash }
            );
        } else if (contractTx.sandbox) {
            // Verify sandboxHash matches the sandbox
            try {
                const sandboxBuffer = Buffer.from(contractTx.sandbox, 'hex');
                const computedSandboxHash = bytesToHex(blake2b256(sandboxBuffer));
                if (computedSandboxHash !== contractTx.sandboxHash) {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_TRANSACTION,
                        `SandboxHash mismatch: expected ${computedSandboxHash}, got ${contractTx.sandboxHash}`,
                        { field: 'sandboxHash', expected: computedSandboxHash, actual: contractTx.sandboxHash }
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

        // 9. CID validation
        // Must match the to address for contract deployment
        if (!contractTx.cid) {
            throw new AppError(
                ErrorCode.ERR_CONTRACT_NOT_FOUND,
                'Missing contract ID (cid)',
                { field: 'cid' }
            );
        } else if (contractTx.cid !== contractTx.to) {
            throw new AppError(
                ErrorCode.ERR_CONTRACT_NOT_FOUND,
                `Contract ID (cid) must match the to address. Got cid: ${contractTx.cid}, to: ${contractTx.to}`,
                { field: 'cid', cid: contractTx.cid, to: contractTx.to }
            );
        }

        // 10. Location validation
        if (!contractTx.location) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing location',
                { field: 'location' }
            );
        } else if (contractTx.location !== ContractLocation.FS && contractTx.location !== ContractLocation.VM) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                `Invalid location: ${contractTx.location}. Must be '${ContractLocation.FS}' or '${ContractLocation.VM}'`,
                { field: 'location', value: contractTx.location }
            );
        }

        // 11. ContractVersion validation
        if (!contractTx.contractVersion) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Missing contractVersion',
                { field: 'contractVersion' }
            );
        } else if (!Array.isArray(contractTx.contractVersion)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'ContractVersion must be an array',
                { field: 'contractVersion', type: typeof contractTx.contractVersion }
            );
        } else if (contractTx.contractVersion.length === 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'ContractVersion cannot be empty',
                { field: 'contractVersion' }
            );
        } else {
            // Validate each version entry
            contractTx.contractVersion.forEach((entry, index) => {
                if (!entry.version || (typeof entry.version !== 'string' && typeof entry.version !== 'number')) {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_TRANSACTION,
                        `ContractVersion[${index}] missing or invalid version`,
                        { field: 'contractVersion', index }
                    );
                }
                if (!entry.codeHash || typeof entry.codeHash !== 'string') {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_TRANSACTION,
                        `ContractVersion[${index}] missing or invalid codeHash`,
                        { field: 'contractVersion', index }
                    );
                }
                if (!entry.sandboxHash || typeof entry.sandboxHash !== 'string') {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_TRANSACTION,
                        `ContractVersion[${index}] missing or invalid sandboxHash`,
                        { field: 'contractVersion', index }
                    );
                }
            });
        }

        // 12. Sequence validation
        // Must be a positive integer
        if (contractTx.sequence === undefined || contractTx.sequence === null) {
            throw new AppError(
                ErrorCode.ERR_INVALID_SEQUENCE,
                'Missing sequence',
                { field: 'sequence' }
            );
        } else if (typeof contractTx.sequence !== 'number') {
            throw new AppError(
                ErrorCode.ERR_INVALID_SEQUENCE,
                'Sequence must be a number',
                { field: 'sequence', type: typeof contractTx.sequence }
            );
        } else if (!Number.isInteger(contractTx.sequence)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_SEQUENCE,
                'Sequence must be an integer',
                { field: 'sequence', value: contractTx.sequence }
            );
        } else if (contractTx.sequence <= 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_SEQUENCE,
                'Sequence must be greater than 0',
                { field: 'sequence', value: contractTx.sequence }
            );
        }

        // 13. Signature validation
        // Must have at least one signature
        if (!contractTx.signature || !Array.isArray(contractTx.signature)) {
            throw new AppError(
                ErrorCode.ERR_INVALID_SIGNATURE,
                'Missing signature array',
                { field: 'signature' }
            );
        } else if (contractTx.signature.length === 0) {
            throw new AppError(
                ErrorCode.ERR_INVALID_SIGNATURE,
                'Signature array cannot be empty',
                { field: 'signature' }
            );
        } else {
            // Validate each signature structure
            contractTx.signature.forEach((sig, index) => {
                if (!sig.publickey || !sig.signature) {
                    throw new AppError(
                        ErrorCode.ERR_INVALID_SIGNATURE,
                        `Invalid signature structure at index ${index}: missing publickey or signature`,
                        { field: 'signature', index }
                    );
                }
            });
        }

        // 14. Address ownership validation
        // Validate that signer controls the from address
        const ownershipResult = validateTransactionAddressOwnership(contractTx);
        if (!ownershipResult) {
            throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_ADDRESSOWNER);
        }

        // 14b. Only the Accountable Node deploys contracts: one signature, by the Accountable Node key
        await verifyANSignature(contractTx);

        // 15. Fee validation
        // Contract deployment transactions MUST have a fee with SBRIT asset
        const feeErrors = this.validateFee(contractTx.fee, AssetId.SBRIT, false);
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
}
