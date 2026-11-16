
import { TxValidator, type ValidateOptions } from "./TxValidator";
import {
	Transaction,
	TransferTransaction,
	TxType
} from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { validateAddress, isUserAddress } from 'streembit-bc-sdk';
import { validateAmount } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../../common/errors';
import { validateTransactionAddressOwnership } from '../common/addressValidator';

export class TransferTxValidator extends TxValidator {
	async ValidateTx(tx: Transaction, options: ValidateOptions = {}): Promise<boolean> {
		// 1. Type validation
		if (tx.type !== TxType.TRANSFER) {
			throw new AppError(
				ErrorCode.ERR_INVALID_TRANSACTION,
				`Invalid transaction type: expected ${TxType.TRANSFER}, got ${tx.type}`,
				{ expected: TxType.TRANSFER, actual: tx.type }
			);
		}

		// Cast to TransferTransaction for type safety
		const transferTx = tx as TransferTransaction;

		// 2. Address validations
		// From address must be valid AND must be a user address (starts with 'S')
		if (!transferTx.from) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, 'Missing from address', { field: 'from' });
		} else if (!validateAddress(transferTx.from)) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid from address format: ${transferTx.from}`, { field: 'from', value: transferTx.from });
		} else if (!isUserAddress(transferTx.from)) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `From address must be a user address (start with 'S'): ${transferTx.from}`, { field: 'from', value: transferTx.from });
		}

		// To address must be valid (can be user 'S' or contract 'C')
		if (!transferTx.to) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, 'Missing to address', { field: 'to' });
		} else if (!validateAddress(transferTx.to)) {
			throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid to address format: ${transferTx.to}`, { field: 'to', value: transferTx.to });
		}

		// Optional: Check for self-transfer
		if (transferTx.from && transferTx.to && transferTx.from === transferTx.to) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Self-transfer not allowed', { from: transferTx.from, to: transferTx.to });
		}

		// 3. Amount validation
		// Must be a valid decimal string and positive
		if (!transferTx.amount) {
			throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, 'Missing amount', { field: 'amount' });
		} else if (typeof transferTx.amount !== 'string') {
			throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, 'Amount must be a string', { field: 'amount', type: typeof transferTx.amount });
		} else {
			// validateAmount checks for positive and valid decimal format
			if (!validateAmount(transferTx.amount, { minAmount: '0.00000001' })) {
				throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, `Invalid amount: ${transferTx.amount}. Must be a positive decimal with up to 8 decimal places`, { field: 'amount', value: transferTx.amount });
			}
		}

		// 4. Asset validation
		// Must be SBRIT
		if (!transferTx.asset) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Missing asset', { field: 'asset' });
		} else if (transferTx.asset !== AssetId.SBRIT) {
			throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid asset: ${transferTx.asset}. Must be SBRIT`, { field: 'asset', value: transferTx.asset });
		}

		// 5. Sequence validation
		// Must be a positive integer (0 is reserved for genesis)
		if (transferTx.sequence === undefined || transferTx.sequence === null) {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Missing sequence', { field: 'sequence' });
		} else if (typeof transferTx.sequence !== 'number') {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Sequence must be a number', { field: 'sequence', type: typeof transferTx.sequence });
		} else if (!Number.isInteger(transferTx.sequence)) {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Sequence must be an integer', { field: 'sequence', value: transferTx.sequence });
		} else if (transferTx.sequence <= 0) {
			throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Sequence must be greater than 0 (0 is reserved for genesis)', { field: 'sequence', value: transferTx.sequence });
		}

		// 6. Signature presence validation
		// Actual cryptographic verification happens elsewhere
		if (!transferTx.signature || !Array.isArray(transferTx.signature)) {
			throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Missing signature', { field: 'signature' });
		} else if (transferTx.signature.length === 0) {
			throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Signature cannot be empty', { field: 'signature' });
		} else if (transferTx.signature.length > 1) {
			// Transfer transactions should have exactly one signature
			throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Transfer transactions must have exactly one signature', { field: 'signature', count: transferTx.signature.length });
		} else {
			// Check the single signature structure
			const sig = transferTx.signature[0];
			if (!sig.publickey || !sig.signature) {
				throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Invalid signature structure: missing publickey or signature', { field: 'signature' });
			}
		}

		// 7. Address ownership validation
		// Validate that signer controls the from address
		const ownershipResult = validateTransactionAddressOwnership(transferTx);
		if (!ownershipResult) {
			throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_ADDRESSOWNER);
		}

		// 8. Fee validation
		// Transfer transactions MUST have a fee with asset matching transaction asset
		const feeErrors = this.validateFee(transferTx.fee, transferTx.asset as AssetId, true);
		if (!feeErrors) {
			throw new Error(ErrorCode.ERR_INVALID_TRANSACTION_FEES);
		}

		// Get base validation (includes salt, chainId, version, publickey, timestamp)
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

