import { TxValidator, type ValidateOptions } from "./TxValidator";
import { MintTx, TxType, SYSTEM_MINT_ADDRESS, MintReward, MintRuleset } from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../../../common/errors';
import { validateAddress } from 'streembit-bc-sdk';
import { validateAmount } from 'streembit-bc-sdk';
import { dec } from '../../../common/services/decimal';
import { get } from '../../../storage';
import { NSkey } from 'streembit-bc-types';
import { decodeDeterministic, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { getGenesisTimestamp, getMintedTotal, loadMintRecipients, verifyMintSchedule } from '../../mint/util';
import { isActiveAccountableNodeKey } from '../../../common/services/registry';

export class MintTxValidator extends TxValidator {

    async validateTx(mintTx: MintTx, options: ValidateOptions = {}): Promise<boolean> {

        if (mintTx.type !== TxType.SBRIT_MINT) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `MintTxValidator received non SBRIT_MINT tx type ${mintTx.type}`);
        }

        const tx = mintTx as MintTx;

        // 3. Validate from address (must be SYSTEM_MINT_ADDRESS)
        if (tx.from !== SYSTEM_MINT_ADDRESS) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Mint transactions must have from="${SYSTEM_MINT_ADDRESS}"`, { field: 'from', value: tx.from, expected: SYSTEM_MINT_ADDRESS });
        }

        // 4. Validate asset (must be SBRIT)
        if (tx.asset !== AssetId.SBRIT) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Mint transactions must use SBRIT asset', { field: 'asset', value: tx.asset });
        }

        // 5. Validate sequence (must be 0 for system TX)
        if (tx.sequence !== 0) {
            throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, 'Mint transactions must have sequence = 0', { field: 'sequence', value: tx.sequence });
        }

        // 5a. Scheduled mints are fee-free (spec)
        if (tx.fee) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Mint transactions carry no fee', { field: 'fee' });
        }

        // 6. Signature presence validation
        // The mint is signed by the creating Accountable Node
        // Actual cryptographic verification happens in the base validation below
        if (!tx.signature || !Array.isArray(tx.signature)) {
            throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Missing signature', { field: 'signature' });
        } else if (tx.signature.length === 0) {
            throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Signature cannot be empty', { field: 'signature' });
        } else if (tx.signature.length > 1) {
            throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Mint transactions must have exactly one signature', { field: 'signature', count: tx.signature.length });
        } else {
            const sig = tx.signature[0];
            if (!sig.publickey || !sig.signature) {
                throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Invalid signature structure: missing publickey or signature', { field: 'signature' });
            }
        }

        // 6a. Signer validation
        // The signer must be a registered key of an ACTIVE Accountable Node
        const signer = tx.signature[0];
        if (!(await isActiveAccountableNodeKey(signer))) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Mint transaction signer ${signer.publickey.join(',')} is not a registered key of an ACTIVE Accountable Node`, { field: 'signature', signer: signer.publickey });
        }

        // 7. Validate policyVersion
        if (!Number.isInteger(tx.policyVersion) || tx.policyVersion < 1) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'policyVersion must be a positive integer', { field: 'policyVersion', value: tx.policyVersion });
        }

        // 8. Validate epochId and check monotonicity
        if (!Number.isInteger(tx.epochId) || tx.epochId < 1) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'epochId must be a positive integer', { field: 'epochId', value: tx.epochId });
        } else {
            // Check epochId monotonicity (not already processed)
            const lastEpochData = await get(NSkey.mintLastProcessedEpoch());
            if (lastEpochData) {
                const lastEpoch = parseInt(decodeDeterministic(lastEpochData), 10);
                if (tx.epochId <= lastEpoch) {
                    throw new AppError(ErrorCode.ERR_DOUBLE_MINT, `Epoch ${tx.epochId} already processed (last: ${lastEpoch})`, { field: 'epochId', value: tx.epochId, lastProcessed: lastEpoch });
                }
            }
        }

        // 9. Validate issuedTotal (supports decimals)
        if (!validateAmount(tx.issuedTotal)) {
            throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, 'issuedTotal must be a valid positive decimal string with up to 8 decimals', { field: 'issuedTotal', value: tx.issuedTotal });
        }

        // 10. Validate allocations array and verify sum
        if (!Array.isArray(tx.allocations)) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'allocations must be an array', { field: 'allocations' });
        } else if (tx.allocations.length === 0) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'allocations cannot be empty', { field: 'allocations' });
        } else {
            let totalAllocated = dec('0');

            for (let i = 0; i < tx.allocations.length; i++) {
                const alloc = tx.allocations[i];

                // Validate address
                if (!alloc.address || !validateAddress(alloc.address)) {
                    throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid address in allocation ${i}: ${alloc.address}`, { field: `allocations[${i}].address`, value: alloc.address });
                }

                // Validate amount (supports decimals)
                if (!validateAmount(alloc.amount)) {
                    throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, `Invalid amount in allocation ${i}: ${alloc.amount}. Must be positive decimal with up to 8 decimals`, { field: `allocations[${i}].amount`, value: alloc.amount });
                } else {
                    totalAllocated = totalAllocated.plus(alloc.amount);
                }

                // Validate reason (use enum values)
                const validReasons = [MintReward.VALIDATOR, MintReward.CREATOR];
                if (!validReasons.includes(alloc.reason)) {
                    throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid reason in allocation ${i}: ${alloc.reason}`, { field: `allocations[${i}].reason`, value: alloc.reason, valid: validReasons });
                }
            }

            // CRITICAL: Verify allocations sum equals issuedTotal
            if (!totalAllocated.eq(tx.issuedTotal)) {
                throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Allocations sum (${totalAllocated.toString()}) does not match issuedTotal (${tx.issuedTotal})`, { totalAllocated: totalAllocated.toString(), issuedTotal: tx.issuedTotal });
            }

            // CRITICAL: Verify the mint against the published schedule and the ACTIVE participants in chain state
            // Slot (epochId) must have ended at tx.timestamp, the allocations must be exactly one per ACTIVE participant
            // with the exact piece of its role, and the mint must not take the minted total above the maximum supply
            const rulesData = await get(NSkey.governanceMintRules(tx.policyVersion));
            if (!rulesData) {
                throw new AppError(ErrorCode.ERR_MINT_RULES_NOT_FOUND, `Mint rules version ${tx.policyVersion} not found`, { policyVersion: tx.policyVersion });
            }
            const rules = decodeDeterministicJSON<MintRuleset>(rulesData);
            const genesisTimestamp = await getGenesisTimestamp();
            verifyMintSchedule(tx, rules, genesisTimestamp, await loadMintRecipients(), await getMintedTotal());
        }

        // Get base validation (includes salt, chainId, version, signatures, timestamp)
        const baseValidation = await super.baseValidation(tx, options);
        if (!baseValidation) {
            throw new AppError(
                ErrorCode.ERR_INVALID_TRANSACTION,
                'Base validation error',
            );
        }

        return true
    }
}
