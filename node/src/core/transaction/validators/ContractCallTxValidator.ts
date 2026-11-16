
/**
 * Contract Call Transaction Validator
 *
 * Validates ContractCallTransaction for:
 * - Correct transaction type (CONTRACT_CALL)
 * - Valid from address (user or contract for contract-to-contract calls)
 * - Valid to address (must be a contract)
 * - Amount (always '0': value moves only through the contract's parameters and the balance changes it returns)
 * - Method name (valid identifier)
 * - Data field (hex-encoded parameters, can be empty)
 * - Contract-specific fields (cid, codeHash, location)
 * - Multiple signatures support (for multi-sig contracts like treasury)
 */

import { TxValidator, type ValidateOptions } from "./TxValidator";

import {
	Transaction,
	ContractCallTransaction,
	TxType,
	ContractLocation
} from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { validateAddress, isContractAddress, isUserAddress } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../../common/errors';
import { validateTransactionAddressOwnership } from '../common/addressValidator';

/**
 * Validator for contract call transactions
 * Supports both single-sig and multi-sig contract calls
 */
export class ContractCallTxValidator extends TxValidator {

	/**
	 * Validates a contract call transaction
	 * @param tx - Transaction to validate
	 * @returns ValidationResult with valid flag and any errors
	 */
	async ValidateTx(tx: Transaction, options: ValidateOptions = {}): Promise<boolean> {

		// 1. Type validation
		if (tx.type !== TxType.CONTRACT_CALL) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid transaction type: expected ${TxType.CONTRACT_CALL}, got ${tx.type}`, { expected: TxType.CONTRACT_CALL, actual: tx.type });
		}

		// Cast to ContractCallTransaction for type safety
		const contractCallTx = tx as ContractCallTransaction;

		// 2. Address validations
		// From address must be valid (can be user 'S' or contract 'C' for contract-to-contract calls)
		if (!contractCallTx.from) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, 'Missing from address', { field: 'from' });
		} else if (!validateAddress(contractCallTx.from)) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid from address format: ${contractCallTx.from}`, { field: 'from', value: contractCallTx.from });
		} else if (!isUserAddress(contractCallTx.from) && !isContractAddress(contractCallTx.from)) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `From address must be a user (S) or contract (C) address: ${contractCallTx.from}`, { field: 'from', value: contractCallTx.from });
		}

		// To address must be a valid contract address
		if (!contractCallTx.to) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, 'Missing to address', { field: 'to' });
		} else if (!validateAddress(contractCallTx.to)) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid to address format: ${contractCallTx.to}`, { field: 'to', value: contractCallTx.to });
		} else if (!isContractAddress(contractCallTx.to)) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `To address must be a contract address (start with 'C'): ${contractCallTx.to}`, { field: 'to', value: contractCallTx.to });
		}

		// 3. Amount validation
		// On a contract call the contract moves value through the balance changes it returns, from the values in
		// its parameters; the engine moves only the fee. The transaction amount is therefore always '0'.
		if (contractCallTx.amount === undefined || contractCallTx.amount === null) {
			throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, 'Missing amount', { field: 'amount' });
		} else if (typeof contractCallTx.amount !== 'string') {
			throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, 'Amount must be a string', { field: 'amount', type: typeof contractCallTx.amount });
		} else if (contractCallTx.amount !== '0') {
			throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, `Contract call amount must be '0', got ${contractCallTx.amount}; value moves only through the contract's parameters`, { field: 'amount', value: contractCallTx.amount });
		}

		// 4. Asset validation
		// Contract calls always use SBRIT
		if (!contractCallTx.asset) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Missing asset', { field: 'asset' });
		} else if (contractCallTx.asset !== AssetId.SBRIT) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid asset: ${contractCallTx.asset}. Contract calls must use SBRIT`, { field: 'asset', value: contractCallTx.asset });
		}

		// 5. Method validation
		// Required non-empty string
		if (!contractCallTx.method) {
			throw new AppError(ErrorCode.ERR_CONTRACT_METHOD_NOT_FOUND, 'Missing method name', { field: 'method' });
		} else if (typeof contractCallTx.method !== 'string') {
			throw new AppError(ErrorCode.ERR_CONTRACT_METHOD_NOT_FOUND, 'Method must be a string', { field: 'method', type: typeof contractCallTx.method });
		} else if (contractCallTx.method.trim().length === 0) {
			throw new AppError(ErrorCode.ERR_CONTRACT_METHOD_NOT_FOUND, 'Method name cannot be empty', { field: 'method' });
		} else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(contractCallTx.method)) {
			throw new AppError(ErrorCode.ERR_CONTRACT_METHOD_NOT_FOUND, `Invalid method name format: ${contractCallTx.method}. Must be a valid identifier`, { field: 'method', value: contractCallTx.method });
		}

		// 6. Data validation
		// Must be hex-encoded string (can be empty string for methods without parameters)
		if (contractCallTx.data === undefined || contractCallTx.data === null) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Missing data field', { field: 'data' });
		} else if (typeof contractCallTx.data !== 'string') {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Data must be a string', { field: 'data', type: typeof contractCallTx.data });
		} else if (contractCallTx.data.length > 0) {
			// If not empty, must be valid hex
			if (!/^[0-9a-fA-F]*$/.test(contractCallTx.data)) {
				throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Data must be a valid hex string', { field: 'data', value: contractCallTx.data });
			}
			// Check if hex string has even length (valid hex encoding)
			if (contractCallTx.data.length % 2 !== 0) {
				throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Data hex string must have even length', { field: 'data', length: contractCallTx.data.length });
			}
		}
		// Empty string is valid for methods without parameters (like query)

		// 7. CID validation
		// Must match the to address for contract calls
		if (!contractCallTx.cid) {
			throw new AppError(ErrorCode.ERR_CONTRACT_NOT_FOUND, 'Missing contract ID (cid)', { field: 'cid' });
		} else if (contractCallTx.cid !== contractCallTx.to) {
			throw new AppError(ErrorCode.ERR_CONTRACT_NOT_FOUND, `Contract ID (cid) must match the to address. Got cid: ${contractCallTx.cid}, to: ${contractCallTx.to}`, { field: 'cid', cid: contractCallTx.cid, to: contractCallTx.to });
		}

		// 8. CodeHash validation
		// Can be empty string (will be filled during execution)
		if (contractCallTx.codeHash === undefined || contractCallTx.codeHash === null) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Missing codeHash field', { field: 'codeHash' });
		} else if (typeof contractCallTx.codeHash !== 'string') {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'CodeHash must be a string', { field: 'codeHash', type: typeof contractCallTx.codeHash });
		}
		// codeHash can be empty string, so no further validation needed

		// 9. Location validation
		if (!contractCallTx.location) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Missing location', { field: 'location' });
		} else if (contractCallTx.location !== ContractLocation.FS && contractCallTx.location !== ContractLocation.VM) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid location: ${contractCallTx.location}. Must be '${ContractLocation.FS}' or '${ContractLocation.VM}'`, { field: 'location', value: contractCallTx.location });
		}

		// 10. Sequence validation
		// Must be a positive integer
		if (contractCallTx.sequence === undefined || contractCallTx.sequence === null) {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Missing sequence', { field: 'sequence' });
		} else if (typeof contractCallTx.sequence !== 'number') {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Sequence must be a number', { field: 'sequence', type: typeof contractCallTx.sequence });
		} else if (!Number.isInteger(contractCallTx.sequence)) {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Sequence must be an integer', { field: 'sequence', value: contractCallTx.sequence });
		} else if (contractCallTx.sequence <= 0) {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Sequence must be greater than 0', { field: 'sequence', value: contractCallTx.sequence });
		}

		// 11. Signature validation
		// Contract calls can have multiple signatures (for multi-sig contracts)
		if (!contractCallTx.signature || !Array.isArray(contractCallTx.signature)) {
			throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Missing signature array', { field: 'signature' });
		} else if (contractCallTx.signature.length === 0) {
			throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Signature array cannot be empty', { field: 'signature' });
		} else {
			// Validate each signature structure
			contractCallTx.signature.forEach((sig, index) => {
				if (!sig.publickey || !sig.signature) {
					throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `Invalid signature structure at index ${index}: missing publickey or signature`, { field: 'signature', index });
				}
			});
		}

		// 12. Address ownership validation
		// Validate that signer controls the from address
		const ownershipResult = validateTransactionAddressOwnership(contractCallTx);
		if (!ownershipResult) {
			throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_ADDRESSOWNER);
		}

		// 13. Fee validation
		// Contract call transactions MUST have a fee with SBRIT asset
		const feeErrors = this.validateFee(contractCallTx.fee, AssetId.SBRIT, false);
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