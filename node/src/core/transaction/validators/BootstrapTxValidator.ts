/**
 * Bootstrap Transaction Validator
 *
 * Validates BootstrapDeployTx (TxType.BOOTSTRAP_DEPLOY) and BootstrapCallTx (TxType.BOOTSTRAP_CALL). Both are
 * fee-free by type: no SBRIT exists while the bootstrap is open, so no bootstrap transaction can pay a fee. They are valid only
 * while the bootstrap is open, for the senders the bootstrap policy in the chain state names. This is the only
 * place that reads the bootstrap state; every other transaction is decided by its type alone.
 *
 * Both: the base validation (salt, chain id, version, timestamp, signature verification), a signer that owns the
 * sender address, and amount 0. The sequence and the contract execution are checked against state as for every
 * transaction.
 * - BOOTSTRAP_DEPLOY: one signature by the policy's Accountable Node key, a system contract file (governance,
 *   Accountable Node, validator) whose address the cid is, to equal to cid, the code and sandbox hashes matching
 *   their bytes, complete version entries, and a first, active version carrying those hashes
 * - BOOTSTRAP_CALL: a bootstrap method, and a sender that is the policy's Accountable Node or a policy validator.
 *   Which participant may call which method is checked by the contracts.
 */

import { TxValidator, type ValidateOptions } from "./TxValidator";
import { validateTransactionAddressOwnership } from '../common/addressValidator';

import { Transaction, TxType, ContractFiles, type BootstrapDeployTx, type BootstrapCallTx, type BootstrapPolicy } from 'streembit-bc-types';
import { createContractAddress, createUserAddress, blake2b256, bytesToHex } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../../common/errors';
import { ChainId } from '../../../common/services/config';
import { BOOTSTRAP_METHODS, readBootstrapPolicy, readBootstrapCompletion } from '../../utils/genesis_helper';

// The system contracts the bootstrap deploys
const SYSTEM_CONTRACT_FILES: readonly string[] = [ContractFiles.GOVERNANCE, ContractFiles.ACCOUNTABLE_NODE, ContractFiles.VALIDATOR];

export class BootstrapTxValidator extends TxValidator {

    async ValidateTx(tx: Transaction, options: ValidateOptions = {}): Promise<boolean> {

        // 1. Type and fee: fee-free by type
        if (tx.type !== TxType.BOOTSTRAP_DEPLOY && tx.type !== TxType.BOOTSTRAP_CALL) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid transaction type: expected ${TxType.BOOTSTRAP_DEPLOY} or ${TxType.BOOTSTRAP_CALL}, got ${tx.type}`, { actual: tx.type });
        }
        if (tx.fee) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'A bootstrap transaction carries no fee', { field: 'fee' });
        }

        // 2. The bootstrap is open: the policy exists in the chain state, the completion record does not
        const policy = await readBootstrapPolicy();
        if (!policy) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'No bootstrap policy is recorded: a bootstrap transaction needs the bootstrap policy', { field: 'type' });
        }
        if (await readBootstrapCompletion()) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The bootstrap is complete: bootstrap transactions are no longer accepted', { field: 'type' });
        }

        // 3. Amount 0 and a signer that owns the sender address
        if (tx.amount !== '0') {
            throw new AppError(ErrorCode.ERR_INVALID_AMOUNT, `A bootstrap transaction carries amount 0, got ${String(tx.amount)}`, { field: 'amount' });
        }
        validateTransactionAddressOwnership(tx);

        if (tx.type === TxType.BOOTSTRAP_DEPLOY) {
            this.validateDeploy(tx as BootstrapDeployTx, policy);
        } else {
            this.validateCall(tx as BootstrapCallTx, policy);
        }

        // 4. Base validation: salt, chain id, version, timestamp, signature verification
        if (!(await super.baseValidatation(tx, options))) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Base validation error');
        }
        return true;
    }

    /** A system contract deployment by the policy's Accountable Node */
    private validateDeploy(tx: BootstrapDeployTx, policy: BootstrapPolicy): void {

        if (!Array.isArray(tx.signature) || tx.signature.length !== 1 || tx.signature[0].publickey !== policy.accountableNode.publicKey) {
            throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'A bootstrap deployment carries exactly one signature, by the bootstrap policy Accountable Node key', { field: 'signature' });
        }

        const filePath = (tx as any).filePath;
        if (typeof filePath !== 'string' || !SYSTEM_CONTRACT_FILES.includes(filePath)) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `A bootstrap deployment deploys a system contract only, got ${String(filePath)}`, { field: 'filePath' });
        }
        const expectedCid = createContractAddress(filePath, policy.accountableNode.publicKey, ChainId());
        if (tx.cid !== expectedCid) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `The bootstrap deployment cid ${tx.cid} is not the address of ${filePath}`, { field: 'cid', expected: expectedCid });
        }
        if (tx.to !== tx.cid) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `The bootstrap deployment to ${tx.to} must equal its cid ${tx.cid}`, { field: 'to' });
        }

        // The code and the sandbox are stored under their hashes
        if (typeof tx.code !== 'string' || bytesToHex(blake2b256(Buffer.from(tx.code, 'hex'))) !== tx.codeHash) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The bootstrap deployment codeHash does not match its code', { field: 'codeHash' });
        }
        if (typeof tx.sandbox !== 'string' || bytesToHex(blake2b256(Buffer.from(tx.sandbox, 'hex'))) !== tx.sandboxHash) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The bootstrap deployment sandboxHash does not match its sandbox', { field: 'sandboxHash' });
        }
        // The version entries: each complete, as for every deployment; the first, active one names the stored bytes,
        // which the engine loads through it
        if (!Array.isArray(tx.contractVersion) || tx.contractVersion.length === 0) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The bootstrap deployment carries no contract version', { field: 'contractVersion' });
        }
        tx.contractVersion.forEach((entry, index) => {
            if (!entry.version || (typeof entry.version !== 'string' && typeof entry.version !== 'number')) {
                throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `ContractVersion[${index}] missing or invalid version`, { field: 'contractVersion', index });
            }
            if (!entry.codeHash || typeof entry.codeHash !== 'string') {
                throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `ContractVersion[${index}] missing or invalid codeHash`, { field: 'contractVersion', index });
            }
            if (!entry.sandboxHash || typeof entry.sandboxHash !== 'string') {
                throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `ContractVersion[${index}] missing or invalid sandboxHash`, { field: 'contractVersion', index });
            }
        });
        const first = tx.contractVersion[0];
        if (first.active !== true || first.codeHash !== tx.codeHash || first.sandboxHash !== tx.sandboxHash) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The bootstrap deployment first contract version must be active and carry the deployment codeHash and sandboxHash', { field: 'contractVersion' });
        }
    }

    /** A bootstrap method call by the policy's Accountable Node or a policy validator */
    private validateCall(tx: BootstrapCallTx, policy: BootstrapPolicy): void {

        if (!BOOTSTRAP_METHODS.includes(tx.method)) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `${tx.method} is not a bootstrap method`, { field: 'method' });
        }

        // The sender: the signature whose key owns tx.from
        const sender = tx.signature.find(sig => createUserAddress(Buffer.from(sig.publickey, 'hex')) === tx.from);
        const key = sender?.publickey;
        if (!key || (key !== policy.accountableNode.publicKey && !policy.validators.some(v => v.publicKey === key))) {
            throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'A bootstrap call is sent by the bootstrap policy Accountable Node or a bootstrap policy validator', { field: 'signature' });
        }
    }
}
