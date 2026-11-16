
import { TxValidator } from "./TxValidator";

import {
    GenesisPolicyTx,
	GENESIS_FROM,
	GENESIS_PUBKEY,
    GENESIS_SIGNATURE,
    GENESIS_SALT,
    TxType
} from 'streembit-bc-types';

import { AssetId } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../../../common/errors';
import { matchesConfiguredPolicy } from '../../utils/genesis_helper';

export class GenesisTxValidator extends TxValidator {

    async ValidateTx(tx: GenesisPolicyTx): Promise<boolean> {
		// Validate critical base fields
		const chainIdValidation = this.validateChainId(tx.chainId);
        if (!chainIdValidation) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, ErrorCode.ERR_INVALID_TRANSACTION_CHAINID, { field: 'chainId' });
		}

		const versionValidation = this.validateVersion(tx.version);
		if (!versionValidation) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, ErrorCode.ERR_INVALID_TRANSACTION_VERSION, { field: 'version' });
		}

        if (tx.from !== GENESIS_FROM) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Field 'from' must be "${GENESIS_FROM}"`, { field: 'from', value: tx.from, expected: GENESIS_FROM });
        }

        if (!tx.signature || tx.signature.length !== 1 ||
            tx.signature[0].signature !== GENESIS_SIGNATURE ||
            tx.signature[0].publickey !== GENESIS_PUBKEY) {
            throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `Genesis transaction must have single signature with value "${GENESIS_SIGNATURE}"`, { field: 'signature' });
        }

        if (tx.sequence !== 0) {
            throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Genesis transactions must have sequence = 0', { field: 'sequence', value: tx.sequence });
        }

        if (!Number.isInteger(tx.timestamp) || tx.timestamp <= 0) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Genesis transaction timestamp must be a positive integer', { field: 'timestamp', value: tx.timestamp });
        }

        if (tx.asset !== AssetId.SBRIT) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Genesis transactions must use the SBRIT asset', { field: 'asset', value: tx.asset });
        }

        if (tx.type !== TxType.GENESIS) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Unsupported genesis transaction type', { field: 'type' });
        }
        this.validatePolicyTx(tx);

		return true;
    }

    /** The genesis policy transaction: no value, the canonical salt, and the policy of this node's config */
    private validatePolicyTx(tx: GenesisPolicyTx): void {
        if (tx.salt !== GENESIS_SALT) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The genesis transaction must use the canonical genesis salt', { field: 'salt', value: tx.salt });
        }
        if (tx.to !== GENESIS_FROM) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Field 'to' must be "${GENESIS_FROM}"`, { field: 'to', value: tx.to });
        }
        if (tx.amount !== '0') {
            throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, 'The genesis transaction creates no SBRIT: amount must be 0', { field: 'amount', value: tx.amount });
        }
        if (!tx.policy || !matchesConfiguredPolicy(tx.policy)) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The genesis bootstrap policy differs from the published policy in this node config', { field: 'policy' });
        }
    }
}
