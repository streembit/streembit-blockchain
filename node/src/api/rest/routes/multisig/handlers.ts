/**
 * Multisig route handlers
 *
 * Served by the Accountable Node on the external server. Two sets of routes use them:
 * - the public routes under /api/v1/multisig, without peer authentication: the signatures are the authorisation.
 *   A request is parked only with its sender's own signature, and every uploaded signature is verified in the
 *   pending store against the stored signing bytes and the record's authorised signers;
 * - the peer routes /multisig/list and /multisig/signature, which the bootstrap uses to collect the validators'
 *   signatures for the genesis approval. They are refused once the bootstrap is complete.
 * All state lives in the pending multisig store.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

import { createPendingSigned, listPending, getPending, addSignature, expireOverduePending, isThresholdReached, isPendingExpired, collectedSignatures, markSubmitted, markStale, markExpired } from '../../../../coordinator/pendingstore';
import { computeTxId, decodePublicKey } from 'streembit-bc-sdk';
import { submitToPool } from '../../../../core/transaction/Transaction';
import { ContractCallTxCreator } from '../../../../core/transaction/txcreators/ContractCallTxCreator';
import { getSequence } from '../../../../core/account/Account';
import { readBootstrapCompletion } from '../../../../core/utils/genesis_helper';
import { ChainId, Version } from '../../../../common/services/config';
import { AppError, ErrorCode } from '../../../../common/errors';
import { logger } from '../../../../common/util/logger';
import { TxType } from 'streembit-bc-types';
import type {
    PendingMultisigTx,
    PendingMultisigStatus,
    TransactionSignature,
    SignerPublicKey,
    MultisigCreateRequest,
    MultisigListRequest,
    MultisigSignatureRequest,
    MultisigSignatureUpload,
    MultisigRecordResponse,
    MultisigListResponse,
    MultisigSignatureResponse,
    MultisigSubmitResponse,
    MultisigSubmission
} from 'streembit-bc-types';

export interface MultisigIdParams { id: string; }
export interface MultisigListQuery { signer?: string; status?: string; }

export interface MultisigListContext { Body: MultisigListRequest; }
export interface MultisigSignatureContext { Body: MultisigSignatureRequest; }
export interface PublicMultisigCreateContext { Body: MultisigCreateRequest; }
export interface PublicMultisigListContext { Querystring: MultisigListQuery; }
export interface PublicMultisigGetContext { Params: MultisigIdParams; }
export interface PublicMultisigSignatureContext { Params: MultisigIdParams; Body: MultisigSignatureUpload; }
export interface PublicMultisigSubmitContext { Params: MultisigIdParams; }

const PENDING_STATUSES: readonly string[] = ['pending', 'submitted', 'expired', 'stale'];
const RECORD_ID_PATTERN = /^[0-9a-f]{64}$/;

function callerId(request: FastifyRequest): string {
    return request.authContext?.peer.nodeId ?? 'a public client';
}

/** The status filter of a list request, undefined when none is given */
function statusFilter(status: string | undefined): PendingMultisigStatus | undefined {
    if (status === undefined) {
        return undefined;
    }
    if (!PENDING_STATUSES.includes(status)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid status filter: ${status}`, { field: 'status' });
    }
    return status as PendingMultisigStatus;
}

/** The record id of a public route's path */
function recordId(params: MultisigIdParams): string {
    const id = String(params?.id ?? '').toLowerCase();
    if (!RECORD_ID_PATTERN.test(id)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid pending multisig transaction id: ${params?.id}`, { field: 'id' });
    }
    return id;
}

// ============= peer routes, the bootstrap only =============

/**
 * Peer routes are for the bootstrap: once it is complete, signatures are collected through the public routes
 */
export async function refuseAfterBootstrap(_request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (await readBootstrapCompletion()) {
        throw new AppError(ErrorCode.ERR_FORBIDDEN, 'The bootstrap is complete: the peer multisig routes are closed, use the public routes under /api/v1/multisig', {});
    }
}

/**
 * POST /multisig/list - list pending records, optionally by status
 */
export async function handleMultisigList(request: FastifyRequest<MultisigListContext>, _reply: FastifyReply): Promise<MultisigListResponse> {
    return listRecords(statusFilter(request.body?.status));
}

/**
 * POST /multisig/signature - upload a signer's signature for a pending record.
 * When this signature reaches the threshold the node submits the transaction immediately and reports the outcome.
 */
export async function handleMultisigSignature(request: FastifyRequest<MultisigSignatureContext>, _reply: FastifyReply): Promise<MultisigSignatureResponse> {
    const body = request.body;
    if (!body?.id || typeof body.id !== 'string') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'id is required', { field: 'id' });
    }
    return acceptSignature(body.id, body.signature, callerId(request));
}

// ============= public routes =============

/**
 * POST /api/v1/multisig - park an unsigned contract call that carries its sender's signature.
 * When the sender's signature alone reaches the threshold the node submits the transaction at once.
 */
export async function handlePublicMultisigCreate(request: FastifyRequest<PublicMultisigCreateContext>, _reply: FastifyReply): Promise<MultisigSignatureResponse> {
    const body = request.body;
    if (!body?.unsignedTx || typeof body.unsignedTx !== 'object') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'unsignedTx is required', { field: 'unsignedTx' });
    }
    if (body.unsignedTx.type !== TxType.CONTRACT_CALL) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Only a contract call can be requested here', { field: 'type' });
    }
    if (body.unsignedTx.chainId !== ChainId() || body.unsignedTx.version !== Version()) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Transaction is for chain ${body.unsignedTx.chainId} version ${body.unsignedTx.version}, this node runs chain ${ChainId()} version ${Version()}`, { field: 'chainId' });
    }

    const record = await createPendingSigned(body.unsignedTx, body.signature);
    logger.info(`[Multisig] Pending transaction ${record.id} created by ${callerId(request)} for ${record.method} at ${record.contract}`);
    return submitWhenComplete(record, callerId(request));
}

/**
 * GET /api/v1/multisig?signer=<public key string>&status=<status> - the records in which the public key is an
 * authorised signer, optionally by status. The signer is the one string of a public key, which carries its scheme.
 */
export async function handlePublicMultisigList(request: FastifyRequest<PublicMultisigListContext>, _reply: FastifyReply): Promise<MultisigListResponse> {
    let signer: SignerPublicKey;
    try {
        signer = decodePublicKey(String(request.query?.signer ?? ''));
    } catch {
        throw new AppError(ErrorCode.ERR_INVALID_PUBLIC_KEY, 'signer must be a public key string', { field: 'signer' });
    }
    return listRecords(statusFilter(request.query?.status), signer);
}

/**
 * GET /api/v1/multisig/:id - one pending record
 */
export async function handlePublicMultisigGet(request: FastifyRequest<PublicMultisigGetContext>, _reply: FastifyReply): Promise<MultisigRecordResponse> {
    const payload: MultisigRecordResponse = { record: await requireRecord(recordId(request.params)) };
    return payload;
}

/**
 * POST /api/v1/multisig/:id/signatures - upload a signer's signature for a pending record.
 * When this signature reaches the threshold the node submits the transaction immediately and reports the
 * outcome; a failed submission leaves the record pending for a retry through the submit route.
 */
export async function handlePublicMultisigSignature(request: FastifyRequest<PublicMultisigSignatureContext>, _reply: FastifyReply): Promise<MultisigSignatureResponse> {
    return acceptSignature(recordId(request.params), request.body?.signature, callerId(request));
}

/**
 * POST /api/v1/multisig/:id/submit - retry the submission of a pending record whose threshold is reached.
 * The normal flow submits automatically when the last required signature arrives; this route exists for the
 * case where that submission failed.
 */
export async function handlePublicMultisigSubmit(request: FastifyRequest<PublicMultisigSubmitContext>, _reply: FastifyReply): Promise<MultisigSubmitResponse> {
    const id = recordId(request.params);
    const record = await requireRecord(id);
    if (record.status !== 'pending') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} is ${record.status}`, { id, status: record.status });
    }
    if (isPendingExpired(record)) {
        await markExpired(id);
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} expired at ${new Date(record.expiresAt).toISOString()}`, { id, expiresAt: record.expiresAt });
    }
    if (!isThresholdReached(record)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Pending multisig transaction ${id} has ${record.signatures.length} of ${record.thresholdM} required signatures, or lacks the sender's`, { id, signatures: record.signatures.length, thresholdM: record.thresholdM });
    }

    const outcome = await submitRecord(record, callerId(request));
    const payload: MultisigSubmitResponse = { record: outcome.record, submission: outcome.submission };
    return payload;
}

// ============= shared by both sets of routes =============

async function listRecords(status: PendingMultisigStatus | undefined, signer?: SignerPublicKey): Promise<MultisigListResponse> {
    // Lazy expiry: records past their validity window are marked before listing so a stale 'pending' never shows
    await expireOverduePending();

    const payload: MultisigListResponse = { records: await listPending(status, signer) };
    return payload;
}

async function requireRecord(id: string): Promise<PendingMultisigTx> {
    const record = await getPending(id);
    if (!record) {
        throw new AppError(ErrorCode.ERR_KEY_NOT_FOUND, `Pending multisig transaction ${id} not found`, { id });
    }
    return record;
}

async function acceptSignature(id: string, signature: TransactionSignature | undefined, caller: string): Promise<MultisigSignatureResponse> {
    if (!signature || typeof signature !== 'object') {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'signature is required', { field: 'signature' });
    }

    const record = await addSignature(id, signature);
    logger.info(`[Multisig] Signature from ${caller} accepted for ${record.id} (${record.signatures.length}/${record.thresholdM})`);
    return submitWhenComplete(record, caller);
}

/** The record as it is while signatures are missing; the submission outcome once the threshold is reached */
async function submitWhenComplete(record: PendingMultisigTx, caller: string): Promise<MultisigSignatureResponse> {
    if (!isThresholdReached(record)) {
        const payload: MultisigSignatureResponse = { record };
        return payload;
    }

    const outcome = await submitRecord(record, caller);
    const payload: MultisigSignatureResponse = { record: outcome.record, submission: outcome.submission };
    return payload;
}

/**
 * Assemble and submit a record whose threshold is reached, through submitToPool.
 * The sender's sequence must still be the next one, otherwise the record is marked stale.
 * Included or still pending in the pool: the record is marked submitted. Rejected, or a submission failure:
 * the record stays pending for a retry and the outcome is reported as failed, never as submitted.
 */
export async function submitRecord(record: PendingMultisigTx, caller: string): Promise<{ record: PendingMultisigTx; submission: MultisigSubmission }> {
    const id = record.id;

    // The unsigned transaction pinned the sender's next sequence at creation; it must still be the next one
    const sender = record.unsignedTx.from;
    const expectedSequence = (await getSequence(sender)) + 1;
    if (record.unsignedTx.sequence !== expectedSequence) {
        const stale = await markStale(id);
        const reason = `Sender ${sender} sequence moved: transaction carries ${record.unsignedTx.sequence}, chain expects ${expectedSequence}; rebuild and re-sign`;
        logger.warn(`[Multisig] ${id} marked stale (submission by ${caller}): ${reason}`);
        return { record: stale, submission: { status: 'stale', reason } };
    }

    const signatures = collectedSignatures(record);
    const submission = await new ContractCallTxCreator().combineTxWithSigs(record.unsignedTx, signatures);
    const txId = computeTxId(submission.transaction);

    try {
        const result = await submitToPool(submission);
        if (result.status === 'rejected') {
            const reason = (result.errors ?? []).join('; ') || 'Transaction rejected';
            logger.error(`[Multisig] ${id} rejected (submission by ${caller}), record stays pending for retry: ${reason}`);
            return { record, submission: { status: 'failed', txId, reason } };
        }
        const submitted = await markSubmitted(id, txId);
        logger.info(`[Multisig] ${id} submitted by ${caller} as transaction ${txId}, ${result.status}`);
        return { record: submitted, submission: { status: 'submitted', txId, response: result.status } };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.error(`[Multisig] ${id} submission failed (by ${caller}), record stays pending for retry: ${reason}`);
        return { record, submission: { status: 'failed', txId, reason } };
    }
}
