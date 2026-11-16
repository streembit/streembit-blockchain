/**
 * Multisig coordination client
 *
 * The bootstrap validator's calls to the Accountable Node's peer multisig routes over the signed peer protocol:
 * list the pending records and upload a signature for the genesis approval.
 * Requests are signed with this node's identity key (createSignedRequestHeaders) and responses
 * are verified against the coordinator's configured public key (verifySignedResponse).
 * The coordinator is any configured peer, addressed by node id.
 *
 * Service pattern: direct imports, no dependency injection.
 */

import type { PendingMultisigTx, PendingMultisigStatus, TransactionSignature, MultisigListRequest, MultisigSignatureRequest, MultisigListResponse, MultisigSignatureResponse } from 'streembit-bc-types';
import { GetPeerByNodeId } from '../../../common/services/config';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { createSignedRequestHeaders, verifySignedResponse } from '../auth/peer-auth';
import { AppError, ErrorCode } from '../../../common/errors';
import { MULTISIG_ROUTES } from '../routes/multisig';

const REQUEST_TIMEOUT_MS = 5_000;

/**
 * List pending records at the coordinator, optionally by status
 */
export async function listPendingAt(coordinatorNodeId: string, status?: PendingMultisigStatus): Promise<PendingMultisigTx[]> {
    const body: MultisigListRequest = status ? { status } : {};
    const response = await signedPost<MultisigListResponse>(coordinatorNodeId, MULTISIG_ROUTES.list, body);
    return response.records;
}

/**
 * Upload this validator's signature for a pending record.
 * When the signature reaches the threshold the response also carries the coordinator's submission outcome.
 */
export async function uploadSignatureAt(coordinatorNodeId: string, id: string, signature: TransactionSignature): Promise<MultisigSignatureResponse> {
    const body: MultisigSignatureRequest = { id, signature };
    return signedPost<MultisigSignatureResponse>(coordinatorNodeId, MULTISIG_ROUTES.signature, body);
}

// ============= internal =============

async function signedPost<T>(coordinatorNodeId: string, path: string, body: unknown): Promise<T> {
    const peer = GetPeerByNodeId(coordinatorNodeId);
    if (!peer || !peer.baseUrl) {
        throw new AppError(ErrorCode.ERR_PEER_UNKNOWN, `Coordinator ${coordinatorNodeId} is not a configured peer with a baseUrl`, { coordinatorNodeId });
    }

    const canonicalBody = encodeDeterministicJSON(body, { asString: true });
    const headers = await createSignedRequestHeaders('POST', path, canonicalBody);
    const url = new URL(path, `${peer.baseUrl}/`).toString();

    let response: Response;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers,
            body: canonicalBody,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch (error) {
        throw new AppError(ErrorCode.ERR_PEER_UNREACHABLE, `Coordinator ${coordinatorNodeId} unreachable at ${url}: ${error instanceof Error ? error.message : String(error)}`, { coordinatorNodeId, url });
    }

    const text = await response.text();

    if (!response.ok) {
        let message = text;
        let code: string | undefined;
        try {
            const parsed = JSON.parse(text);
            message = parsed.message || parsed.error || text;
            code = parsed.error;
        } catch {
            // Non-JSON error body: keep the raw text
        }
        const errorCode = response.status === 401 || response.status === 403 ? ErrorCode.ERR_UNAUTHORIZED : ErrorCode.ERR_INVALID_TRANSACTION;
        throw new AppError(errorCode, `Coordinator ${coordinatorNodeId} rejected ${path} (${response.status}${code ? ` ${code}` : ''}): ${message}`, { coordinatorNodeId, path, status: response.status, code });
    }

    await verifySignedResponse('POST', path, text, response.headers, coordinatorNodeId);

    return JSON.parse(text) as T;
}
