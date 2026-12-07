/**
 * Pending multisig transaction store


 */

import { NSkey, TxType, MAX_ALLOWED_SIGNATURES } from 'streembit-bc-types';
import type {
    ContractCallTransaction,
    BootstrapCallTx,
    PendingMultisigTx,
    PendingMultisigSignature,
    PendingMultisigStatus,
    TransactionSignature,
    SignerPublicKey,
    BatchOp,
    AccountableNodeKeyChangeParams,
    ValidatorKeyChangeParams
} from 'streembit-bc-types';
import * as Store from '../storage/index';
import { serializeForSigning } from 'streembit-bc-sdk';
import { pendingTxId } from 'streembit-bc-sdk';
import { verify, publicKeyOwnsAddress, samePublicKey } from 'streembit-bc-sdk';
import { encodeDeterministic, decodeDeterministic, encodeDeterministicJSON, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../common/errors';
import { logger } from '../common/util/logger';
import { readBootstrapPolicy, readBootstrapCompletion } from '../core/utils/genesis_helper';
import { accountableNodeKeyOfAddress, validatorKeyOfAddress, readActiveValidators, readActiveAccountableNodes } from '../common/services/registry';

/** Validity window of a pending record, equal to the node's transaction validity window */
export const PENDING_MULTISIG_TTL_MS = 60 * 60 * 1000;


/**
 * True when the record's validity window has passed at the given time
 */
export function isPendingExpired(record: PendingMultisigTx, now: number = Date.now()): boolean {
    return now >= record.expiresAt;
}

/**
 * True when enough authorised signatures have been collected, the sender's among them: the transaction is
 * sent from the approval sender's address, so its signature must be present for the submission to be valid
 */
export function isThresholdReached(record: PendingMultisigTx): boolean {
    return record.signatures.length >= record.thresholdM && record.signatures.some(s => publicKeyOwnsAddress(record.unsignedTx.from, s));
}

/** The signature envelope alone, its five fields in their order: what is verified and what a transaction carries */
function envelopeOf(signature: TransactionSignature): TransactionSignature {
    return { keysource: signature.keysource, publickey: signature.publickey, scheme: signature.scheme, signature: signature.signature, signaturesource: signature.signaturesource };
}

/** True when the value has the lists of an envelope: a public key and a signature */
function hasKeyAndSignature(signature: TransactionSignature): boolean {
    return !!signature && Array.isArray(signature.publickey) && signature.publickey.length > 0 && Array.isArray(signature.signature) && signature.signature.length > 0;
}

// Updates of one record (signatures, status transitions) run one at a time, per record id
const recordQueues = new Map<string, Promise<unknown>>();

function serialized<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = recordQueues.get(id) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.then(() => undefined, () => undefined);
    recordQueues.set(id, settled);
    void settled.then(() => {
        if (recordQueues.get(id) === settled) {
            recordQueues.delete(id);
        }
    });
    return run;
}

/**
 * Park the unsigned genesis approval (a BOOTSTRAP_CALL) while the bootstrap is open, or an unsigned key change
 * of an Accountable Node (addKey, removeKey) after it.
 * The genesis approval's signers are the bootstrap policy's validators and the threshold its approvalThreshold;
 * a key change's are the node's sending key and the ACTIVE validators, with approvalThreshold validator signatures
 * and the sender's. Both are read from chain state at creation time. Rejects when the sender already has an open record.
 */
export async function createPending(unsignedTx: ContractCallTransaction | BootstrapCallTx, now: number = Date.now()): Promise<PendingMultisigTx> {
    return parkRecord(unsignedTx, null, now);
}

/**
 * Park an unsigned contract call that arrives with its sender's own signature, as the public route requires: the
 * signature must be the sender's, verify over the signing bytes and come from an authorised signer of the call.
 * The record is stored with that signature, so nobody but the sender can take the sender's one open record.
 */
export async function createPendingSigned(unsignedTx: ContractCallTransaction, signature: TransactionSignature, now: number = Date.now()): Promise<PendingMultisigTx> {
    validateUnsignedTx(unsignedTx);
    if (!hasKeyAndSignature(signature)) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Signature requires publickey and signature', { field: 'signature' });
    }
    if (!publicKeyOwnsAddress(unsignedTx.from, signature)) {
        throw new AppError(ErrorCode.ERR_UNAUTHORIZED, `The request must carry the signature of its sender ${unsignedTx.from}`, { from: unsignedTx.from, publickey: signature.publickey });
    }
    if (!verify(serializeForSigning({ ...unsignedTx, signature: [] }), envelopeOf(signature))) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `Signature from ${signature.publickey} does not verify over the unsigned transaction`, { publickey: signature.publickey });
    }
    return parkRecord(unsignedTx, signature, now);
}

/** Create and store the record of an unsigned transaction, with the sender's signature when one is given */
async function parkRecord(unsignedTx: ContractCallTransaction | BootstrapCallTx, senderSignature: TransactionSignature | null, now: number): Promise<PendingMultisigTx> {
    validateUnsignedTx(unsignedTx);

    const expiresAt = unsignedTx.timestamp + PENDING_MULTISIG_TTL_MS;
    if (now >= expiresAt) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Unsigned transaction timestamp ${unsignedTx.timestamp} is already outside the validity window`, { timestamp: unsignedTx.timestamp, now });
    }

    // The genesis approval is signed by the bootstrap policy validators; a key change of an Accountable Node by the
    // node's sending key and the ACTIVE validators; a key change of a validator by the validator's sending key and
    // an ACTIVE Accountable Node; any other contract call by the target contract's signers
    let policy: { authorizedSigners: SignerPublicKey[]; thresholdM: number };
    if (unsignedTx.type === TxType.BOOTSTRAP_CALL) {
        policy = await readApprovalPolicy(unsignedTx);
    } else {
        const keyChange = await keyChangeContract(unsignedTx);
        if (keyChange === ACCOUNTABLE_NODE_CONTRACT) {
            policy = await readKeyChangePolicy(unsignedTx);
        } else if (keyChange === VALIDATOR_CONTRACT) {
            policy = await readValidatorKeyChangePolicy(unsignedTx);
        } else {
            policy = await readContractPolicy(unsignedTx.to);
        }
    }
    const { authorizedSigners, thresholdM } = policy;
    if (senderSignature && !authorizedSigners.some(key => samePublicKey(key, senderSignature))) {
        throw new AppError(ErrorCode.ERR_UNAUTHORIZED, `Signer ${senderSignature.publickey} is not an authorised signer of ${unsignedTx.to}`, { publickey: senderSignature.publickey });
    }

    const id = pendingTxId(unsignedTx);
    const existing = await getPending(id);
    if (existing) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} already exists`, { id });
    }

    const openId = await getOpenIdForSender(unsignedTx.from, now);
    if (openId) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Sender ${unsignedTx.from} already has an open pending multisig transaction ${openId}`, { from: unsignedTx.from, openId });
    }

    const record: PendingMultisigTx = {
        id,
        unsignedTx: { ...unsignedTx, signature: [] },
        contract: unsignedTx.to,
        method: unsignedTx.method,
        thresholdM,
        authorizedSigners,
        signatures: senderSignature ? [{ ...envelopeOf(senderSignature), receivedAt: now }] : [],
        status: 'pending',
        createdAt: now,
        expiresAt
    };

    const ops: BatchOp[] = [
        { type: 'put', key: NSkey.multisigPending(id), value: encodeDeterministicJSON(record) },
        { type: 'put', key: NSkey.multisigSender(unsignedTx.from), value: encodeDeterministic(id) }
    ];
    await Store.batch(ops);

    logger.info(`[PendingStore] Created pending multisig transaction ${id} for ${unsignedTx.method} at ${unsignedTx.to}, threshold ${thresholdM}, expires ${new Date(expiresAt).toISOString()}`);
    return record;
}

/**
 * Load a pending record by id
 */
export async function getPending(id: string): Promise<PendingMultisigTx | null> {
    const raw = await Store.get(NSkey.multisigPending(id));
    if (!raw) {
        return null;
    }
    return decodeDeterministicJSON<PendingMultisigTx>(raw);
}

/**
 * List pending records, optionally filtered by status and by a public key that is an authorised signer of the record
 */
export async function listPending(status?: PendingMultisigStatus, signer?: SignerPublicKey): Promise<PendingMultisigTx[]> {
    const prefix = NSkey.multisigPending('');
    const records: PendingMultisigTx[] = [];
    const iterator = await Store.iterate({ gte: prefix, lt: `${prefix}￿` });
    for await (const [, value] of iterator) {
        const record = decodeDeterministicJSON<PendingMultisigTx>(value);
        if ((!status || record.status === status) && (!signer || record.authorizedSigners.some(key => samePublicKey(key, signer)))) {
            records.push(record);
        }
    }
    records.sort((a, b) => a.createdAt - b.createdAt);
    return records;
}

/**
 * Mark every pending record whose validity window has passed as expired.
 * Returns the ids that were expired. Used by listings so a stale `pending` never shows.
 */
export async function expireOverduePending(now: number = Date.now()): Promise<string[]> {
    const expired: string[] = [];
    for (const record of await listPending('pending')) {
        if (isPendingExpired(record, now)) {
            await markExpired(record.id);
            expired.push(record.id);
        }
    }
    return expired;
}

/**
 * Add a validator's signature to a pending record.
 * The signature must verify over the stored signing bytes, come from an authorised key,
 * and not duplicate an earlier one. An expired record is marked expired and the signature rejected.
 * Runs in the record's queue, so concurrent uploads each see the signatures stored before them.
 */
export async function addSignature(id: string, signature: TransactionSignature, now: number = Date.now()): Promise<PendingMultisigTx> {
    return serialized(id, () => addSignatureNow(id, signature, now));
}

async function addSignatureNow(id: string, signature: TransactionSignature, now: number): Promise<PendingMultisigTx> {
    const record = await requirePending(id);

    if (record.status !== 'pending') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} is ${record.status}, signatures are no longer accepted`, { id, status: record.status });
    }

    if (isPendingExpired(record, now)) {
        await transitionNow(id, 'expired');
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} expired at ${new Date(record.expiresAt).toISOString()}`, { id, expiresAt: record.expiresAt });
    }

    if (!hasKeyAndSignature(signature)) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'Signature requires publickey and signature', { id });
    }

    if (!record.authorizedSigners.some(key => samePublicKey(key, signature))) {
        throw new AppError(ErrorCode.ERR_UNAUTHORIZED, `Signer ${signature.publickey} is not an authorised signer of ${record.contract}`, { id, publickey: signature.publickey });
    }

    // A submission carries exactly thresholdM signatures, the approval sender's among them: no signature is
    // stored once the threshold is reached, and the last place is kept for the sender
    if (isThresholdReached(record)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} already holds its ${record.thresholdM} required signatures`, { id, thresholdM: record.thresholdM });
    }
    const isSender = publicKeyOwnsAddress(record.unsignedTx.from, signature);
    const senderSigned = record.signatures.some(s => publicKeyOwnsAddress(record.unsignedTx.from, s));
    if (!isSender && !senderSigned && record.signatures.length >= record.thresholdM - 1) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id}: the last signature is reserved for the approval sender`, { id, thresholdM: record.thresholdM });
    }

    if (record.signatures.some(s => samePublicKey(s, signature))) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `Signer ${signature.publickey} has already signed ${id}`, { id, publickey: signature.publickey });
    }

    const signingHex = serializeForSigning(record.unsignedTx);
    if (!verify(signingHex, envelopeOf(signature))) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `Signature from ${signature.publickey} does not verify over pending multisig transaction ${id}`, { id, publickey: signature.publickey });
    }

    const stored: PendingMultisigSignature = { ...envelopeOf(signature), receivedAt: now };
    record.signatures.push(stored);

    await Store.put(NSkey.multisigPending(id), encodeDeterministicJSON(record));
    logger.info(`[PendingStore] Signature ${record.signatures.length}/${record.thresholdM} received for ${id} from ${signature.publickey}`);
    return record;
}

/**
 * Signatures of a record in the shape combineTxWithSigs expects
 */
export function collectedSignatures(record: PendingMultisigTx): TransactionSignature[] {
    return record.signatures.map(envelopeOf);
}

export async function markSubmitted(id: string, submittedTxId: string): Promise<PendingMultisigTx> {
    return transition(id, 'submitted', submittedTxId);
}

export async function markStale(id: string): Promise<PendingMultisigTx> {
    return transition(id, 'stale');
}

export async function markExpired(id: string): Promise<PendingMultisigTx> {
    return transition(id, 'expired');
}

// ============= internal helpers =============

function validateUnsignedTx(tx: ContractCallTransaction | BootstrapCallTx): void {
    if (!tx || (tx.type !== TxType.CONTRACT_CALL && tx.type !== TxType.BOOTSTRAP_CALL)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Pending multisig transaction must be a contract call or a bootstrap call', { type: tx?.type });
    }
    if (!tx.from || !tx.to || !tx.method || typeof tx.data !== 'string') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Pending multisig transaction requires from, to, method and data', { from: tx.from, to: tx.to, method: tx.method });
    }
    if (!Number.isInteger(tx.timestamp) || tx.timestamp <= 0) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Pending multisig transaction requires a positive integer timestamp', { timestamp: tx.timestamp });
    }
    if (!Number.isInteger(tx.sequence) || tx.sequence <= 0) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Pending multisig transaction requires a positive integer sequence', { sequence: tx.sequence });
    }
}

/** A contract call's signers and threshold: policy/authorizedSigners and policy/thresholdM in the target contract's state */
async function readContractPolicy(contract: string): Promise<{ authorizedSigners: SignerPublicKey[]; thresholdM: number }> {
    const [signersRaw, thresholdRaw] = await Promise.all([
        Store.get(NSkey.contractState(contract, 'policy/authorizedSigners')),
        Store.get(NSkey.contractState(contract, 'policy/thresholdM'))
    ]);

    if (!signersRaw || !thresholdRaw) {
        throw new AppError(ErrorCode.ERR_CONTRACT_NOT_FOUND, `Contract ${contract} has no multisig policy (authorizedSigners/thresholdM) in state`, { contract });
    }

    const authorizedSigners = JSON.parse(decodeDeterministic(signersRaw)) as SignerPublicKey[];
    const thresholdM = parseInt(decodeDeterministic(thresholdRaw), 10);

    if (!Array.isArray(authorizedSigners) || authorizedSigners.length === 0 || !Number.isInteger(thresholdM) || thresholdM < 1 || thresholdM > authorizedSigners.length) {
        throw new AppError(ErrorCode.ERR_CONTRACT_NOT_FOUND, `Contract ${contract} has an invalid multisig policy: ${authorizedSigners?.length ?? 0} signers, threshold ${thresholdM}`, { contract });
    }

    return { authorizedSigners, thresholdM };
}

const ACCOUNTABLE_NODE_CONTRACT = 'accountable_node_v1';
const VALIDATOR_CONTRACT = 'validator_v1';
const KEY_CHANGE_CONTRACTS = [ACCOUNTABLE_NODE_CONTRACT, VALIDATOR_CONTRACT] as const;
const KEY_CHANGE_METHODS: readonly string[] = ['addKey', 'removeKey'];

/** The contract an addKey or removeKey call is sent to, the Accountable Node contract or the validator contract; null for any other call */
async function keyChangeContract(tx: ContractCallTransaction | BootstrapCallTx): Promise<typeof KEY_CHANGE_CONTRACTS[number] | null> {
    if (!KEY_CHANGE_METHODS.includes(tx.method)) {
        return null;
    }
    for (const name of KEY_CHANGE_CONTRACTS) {
        const addressRaw = await Store.get(NSkey.contractByName(name));
        if (addressRaw !== undefined && decodeDeterministic(addressRaw) === tx.to) {
            return name;
        }
    }
    return null;
}

/**
 * A key change's signers and threshold, as accountable_node_v1 verifies them: the registered key of the node that
 * owns the sender address, and the ACTIVE validators; approvalThreshold (the bootstrap policy's) validator
 * signatures and the sender's. Refused when that is more signatures than a transaction may carry.
 */
async function readKeyChangePolicy(tx: ContractCallTransaction | BootstrapCallTx): Promise<{ authorizedSigners: SignerPublicKey[]; thresholdM: number }> {
    const policy = await readBootstrapPolicy();
    if (!policy) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'No bootstrap policy is recorded', { method: tx.method });
    }
    const thresholdM = policy.approvalThreshold + 1;
    if (thresholdM > MAX_ALLOWED_SIGNATURES) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `A key change needs ${policy.approvalThreshold} validator signatures and the sender's, ${thresholdM} in all, above the ${MAX_ALLOWED_SIGNATURES} a transaction may carry`, { thresholdM });
    }

    let params: Partial<AccountableNodeKeyChangeParams>;
    try {
        params = JSON.parse(Buffer.from(tx.data, 'hex').toString('utf-8')) as Partial<AccountableNodeKeyChangeParams>;
    } catch {
        params = {};
    }
    const nodeId = params.nodeId;
    if (typeof nodeId !== 'string' || !nodeId) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `${tx.method} requires a nodeId in its parameters`, { method: tx.method });
    }
    const senderKey = await accountableNodeKeyOfAddress(nodeId, tx.from);
    if (!senderKey) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Sender ${tx.from} is not the address of a registered key of Accountable Node ${nodeId}`, { from: tx.from, nodeId });
    }

    const validatorKeys = (await readActiveValidators()).flatMap(validator => validator.publicKeys);

    return { authorizedSigners: [senderKey, ...validatorKeys], thresholdM };
}

/**
 * A validator key change's signers and threshold, as validator_v1 verifies them: the registered key of the validator
 * that owns the sender address, and the registered keys of the ACTIVE Accountable Nodes; the sender's signature and
 * one Accountable Node signature.
 */
async function readValidatorKeyChangePolicy(tx: ContractCallTransaction | BootstrapCallTx): Promise<{ authorizedSigners: SignerPublicKey[]; thresholdM: number }> {
    let params: Partial<ValidatorKeyChangeParams>;
    try {
        params = JSON.parse(Buffer.from(tx.data, 'hex').toString('utf-8')) as Partial<ValidatorKeyChangeParams>;
    } catch {
        params = {};
    }
    const validatorId = params.validatorId;
    if (typeof validatorId !== 'string' || !validatorId) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `${tx.method} requires a validatorId in its parameters`, { method: tx.method });
    }
    const senderKey = await validatorKeyOfAddress(validatorId, tx.from);
    if (!senderKey) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Sender ${tx.from} is not the address of a registered key of validator ${validatorId}`, { from: tx.from, validatorId });
    }

    const accountableNodeKeys = (await readActiveAccountableNodes()).flatMap(node => Array.isArray(node.publicKeys) ? node.publicKeys : []);

    return { authorizedSigners: [senderKey, ...accountableNodeKeys], thresholdM: 2 };
}

/** The genesis approval's signers and threshold: the bootstrap policy's validators and approvalThreshold, while the bootstrap is open */
async function readApprovalPolicy(tx: ContractCallTransaction | BootstrapCallTx): Promise<{ authorizedSigners: SignerPublicKey[]; thresholdM: number }> {
    if (tx.type !== TxType.BOOTSTRAP_CALL) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The coordinator collects signatures for the genesis approval only, a bootstrap call', { type: tx.type });
    }
    const policy = await readBootstrapPolicy();
    if (!policy) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'No bootstrap policy is recorded', { type: tx.type });
    }
    if (await readBootstrapCompletion()) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'The bootstrap is complete: no genesis approval is collected', { type: tx.type });
    }
    return { authorizedSigners: policy.validators.map(v => v.publicKey), thresholdM: policy.approvalThreshold };
}

async function getOpenIdForSender(from: string, now: number): Promise<string | null> {
    const raw = await Store.get(NSkey.multisigSender(from));
    if (!raw) {
        return null;
    }
    const id = decodeDeterministic(raw);
    const record = await getPending(id);
    if (!record || record.status !== 'pending') {
        return null;
    }
    if (isPendingExpired(record, now)) {
        await markExpired(id);
        return null;
    }
    return id;
}

async function requirePending(id: string): Promise<PendingMultisigTx> {
    const record = await getPending(id);
    if (!record) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} not found`, { id });
    }
    return record;
}

/** A status transition, in the record's queue */
async function transition(id: string, status: PendingMultisigStatus, submittedTxId?: string): Promise<PendingMultisigTx> {
    return serialized(id, () => transitionNow(id, status, submittedTxId));
}

async function transitionNow(id: string, status: PendingMultisigStatus, submittedTxId?: string): Promise<PendingMultisigTx> {
    const record = await requirePending(id);

    if (record.status !== 'pending') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} is already ${record.status}`, { id, status: record.status });
    }

    record.status = status;
    if (submittedTxId) {
        record.submittedTxId = submittedTxId;
    }

    const ops: BatchOp[] = [
        { type: 'put', key: NSkey.multisigPending(id), value: encodeDeterministicJSON(record) }
    ];

    // Release the sender slot if it still points at this record
    const senderRaw = await Store.get(NSkey.multisigSender(record.unsignedTx.from));
    if (senderRaw && decodeDeterministic(senderRaw) === id) {
        ops.push({ type: 'del', key: NSkey.multisigSender(record.unsignedTx.from) });
    }

    await Store.batch(ops);
    logger.info(`[PendingStore] Pending multisig transaction ${id} marked ${status}`);
    return record;
}
