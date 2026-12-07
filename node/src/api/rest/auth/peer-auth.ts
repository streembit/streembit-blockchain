import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { verify, sha256, sign } from 'streembit-bc-sdk';
import { bytesToHex } from 'streembit-bc-sdk';
import { getPeer, getCurrentNodeIdentity, getCurrentNodeKey } from '../../../common/services/registry';
import type { PeerInfo, PeerRole, SignerPublicKey, SignatureEnvelope } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../../../common/errors';
import type { ErrorContext } from '../../../common/errors';
import { encodeDeterministicJSON, utf8ToBytes } from 'streembit-bc-sdk';

const MAX_SKEW_MS = 60_000;
const NONCE_TTL_MS = 5 * 60_000;
const MIN_NONCE_BYTES = 16;
// X-SB-Signature carries the signatures of the signer's scheme, joined by this character; Base32 has no comma
const SIGNATURE_HEADER_SEPARATOR = ',';

interface NonceEntry {
    expiresAt: number;
}

const nonceCache = new Map<string, NonceEntry>();

export interface PeerAuthContext {
    peer: PeerInfo;
    signingString: string;
    bodyHashHex: string;
    canonicalBody: string;
    timestamp: number;
    nonce: string;
}

declare module 'fastify' {
    interface FastifyRequest {
        rawBody?: Buffer;
        canonicalBody?: string;
        authContext?: PeerAuthContext;
    }
    interface FastifyReply {
        canonicalResponse?: string;
    }
}

function cleanupNonceCache(now: number): void {
    for (const [key, entry] of nonceCache.entries()) {
        if (entry.expiresAt <= now) {
            nonceCache.delete(key);
        }
    }
}

function raiseUnauthorized(message: string, context?: ErrorContext): never {
    throw new AppError(ErrorCode.ERR_UNAUTHORIZED, message, context);
}

function raiseForbidden(message: string, context?: ErrorContext): never {
    throw new AppError(ErrorCode.ERR_FORBIDDEN, message, context);
}

function ensureHeader(value: string | string[] | undefined, name: string): string {
    if (!value) {
        raiseUnauthorized(`${name} header is required`, { reason: 'ERR_MISSING_HEADER', header: name });
    }
    if (Array.isArray(value)) {
        if (value.length === 0) {
            raiseUnauthorized(`${name} header is invalid`, { reason: 'ERR_INVALID_HEADER', header: name });
        }
        return value[0];
    }
    return value;
}

function buildSigningString(method: string, pathWithQuery: string, bodyHashHex: string, nodeId: string, timestamp: string, nonce: string): string {
    return `${method}\n${pathWithQuery}\n${bodyHashHex}\n${nodeId}\n${timestamp}\n${nonce}`;
}

export async function authenticateRequest(request: FastifyRequest, requiredRoles: PeerRole[] = []): Promise<PeerAuthContext> {
    const method = request.method.toUpperCase();
    const pathWithQuery = request.raw.url || request.url;
    const headers = request.headers;
    const canonicalBody = request.canonicalBody ?? encodeDeterministicJSON({}, { asString: true });

    const nodeId = ensureHeader(headers['x-sb-nodeid'], 'X-SB-NodeId');
    const timestampHeader = ensureHeader(headers['x-sb-timestamp'], 'X-SB-Timestamp');
    const nonceHeader = ensureHeader(headers['x-sb-nonce'], 'X-SB-Nonce');
    const signatureHeader = ensureHeader(headers['x-sb-signature'], 'X-SB-Signature');

    const timestamp = Number(timestampHeader);
    if (!Number.isFinite(timestamp)) {
        raiseUnauthorized('Invalid timestamp header', { reason: 'ERR_INVALID_TIMESTAMP' });
    }

    const now = Date.now();
    if (Math.abs(now - timestamp) > MAX_SKEW_MS) {
        raiseUnauthorized('Timestamp skew too large', { reason: 'ERR_TIMESTAMP_SKEW', skewMs: Math.abs(now - timestamp) });
    }

    const nonceBytes = Buffer.from(nonceHeader, 'base64');
    if (nonceBytes.length < MIN_NONCE_BYTES) {
        raiseUnauthorized('Nonce must be at least 16 bytes base64', { reason: 'ERR_INVALID_NONCE' });
    }

    cleanupNonceCache(now);
    const nonceKey = `${nodeId}:${nonceHeader}`;
    if (nonceCache.has(nonceKey)) {
        raiseUnauthorized('Nonce already used', { reason: 'ERR_NONCE_REPLAY' });
    }

    const peer = await getPeer(nodeId);
    if (!peer) {
        raiseUnauthorized('Node is not registered', { reason: 'ERR_UNKNOWN_NODE', nodeId });
    }

    if (requiredRoles.length > 0) {
        const hasRole = requiredRoles.some(role => peer.roles?.includes(role));
        if (!hasRole) {
            raiseForbidden('Peer is not permitted to call this endpoint', { reason: 'ERR_FORBIDDEN_ROLE', nodeId, requiredRoles });
        }
    }

    const bodyHash = sha256(utf8ToBytes(canonicalBody));
    const bodyHashHex = bytesToHex(bodyHash);

    const signingString = buildSigningString(method, pathWithQuery, bodyHashHex, nodeId, timestampHeader, nonceHeader);
    const signingHex = Buffer.from(signingString, 'utf8').toString('hex');

    const isValid = verify(signingHex, signatureEnvelope(signatureHeader, peer.publicKey));
    if (!isValid) {
        raiseUnauthorized('Invalid request signature', { reason: 'ERR_SIGNATURE_INVALID', nodeId });
    }

    nonceCache.set(nonceKey, { expiresAt: now + NONCE_TTL_MS });

    const context: PeerAuthContext = {
        peer,
        signingString,
        bodyHashHex,
        canonicalBody,
        timestamp,
        nonce: nonceHeader
    };

    request.authContext = context;
    return context;
}

/** The X-SB-Signature header of a signature: the signatures of the scheme, in the scheme's order, joined by a comma */
function signatureHeaderOf(envelope: SignatureEnvelope): string {
    return envelope.signature.join(SIGNATURE_HEADER_SEPARATOR);
}

/** The envelope of an X-SB-Signature header under the registered key of the node that sent it */
function signatureEnvelope(signatureHeader: string, publicKey: SignerPublicKey): SignatureEnvelope {
    return { keysource: publicKey.keysource, publickey: publicKey.publickey, scheme: publicKey.scheme, signature: signatureHeader.split(SIGNATURE_HEADER_SEPARATOR), signaturesource: 'signature' };
}

export function createPeerAuthHook(requiredRoles: PeerRole[] = []) {
    return async function peerAuthHook(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
        await authenticateRequest(request, requiredRoles);
    };
}

export async function signResponsePayload(request: FastifyRequest, reply: FastifyReply, payload: any): Promise<string> {
    let bodyString: string;
    if (Buffer.isBuffer(payload)) {
        bodyString = payload.toString('utf8');
    } else if (typeof payload === 'string') {
        bodyString = payload;
    } else if (payload === undefined) {
        bodyString = encodeDeterministicJSON({}, { asString: true });
    } else {
        bodyString = encodeDeterministicJSON(payload, { asString: true });
    }

    try {
        const parsed = bodyString ? JSON.parse(bodyString) : {};
        bodyString = encodeDeterministicJSON(parsed, { asString: true });
    } catch {
        // If response is not JSON parseable, wrap into standard error object
        const fallback = { error: 'ERR_NONCANONICAL_RESPONSE', message: 'Response must be JSON serializable' };
        bodyString = encodeDeterministicJSON(fallback, { asString: true });
        reply.status(500);
    }

    reply.header('content-type', 'application/json; charset=utf-8');

    const bodyHash = sha256(utf8ToBytes(bodyString));
    const bodyHashHex = bytesToHex(bodyHash);

    const nodeIdentity = await getCurrentNodeIdentity();
    const nodeKey = await getCurrentNodeKey();

    const timestamp = Date.now().toString();
    const nonceBytes = randomBytes(MIN_NONCE_BYTES);
    const nonce = nonceBytes.toString('base64');

    const method = request.method.toUpperCase();
    const pathWithQuery = request.raw.url || request.url;

    const signingString = buildSigningString(method, pathWithQuery, bodyHashHex, nodeIdentity.nodeId, timestamp, nonce);
    const signingHex = Buffer.from(signingString, 'utf8').toString('hex');

    const responseSignature = await sign(signingHex, nodeKey);

    reply.header('X-SB-NodeId', nodeIdentity.nodeId);
    reply.header('X-SB-Timestamp', timestamp);
    reply.header('X-SB-Nonce', nonce);
    reply.header('X-SB-Signature', signatureHeaderOf(responseSignature));

    reply.canonicalResponse = bodyString;
    return bodyString;
}

/**
 * Verify the signature headers of a peer response (mutual authentication).
 * Counterpart of signResponsePayload: rebuilds the signing string from the
 * request method/path and the received response body, then verifies it
 * against the expected peer's registered public key.
 */
export async function verifySignedResponse(
    method: string,
    pathWithQuery: string,
    bodyText: string,
    headers: { get(name: string): string | null },
    expectedNodeId: string
): Promise<void> {
    const nodeId = headers.get('x-sb-nodeid');
    const timestampHeader = headers.get('x-sb-timestamp');
    const nonceHeader = headers.get('x-sb-nonce');
    const signatureHeader = headers.get('x-sb-signature');

    if (!nodeId || !timestampHeader || !nonceHeader || !signatureHeader) {
        raiseUnauthorized('Peer response is missing signature headers', { reason: 'ERR_MISSING_HEADER', expectedNodeId });
    }

    if (nodeId !== expectedNodeId) {
        raiseUnauthorized('Peer response signed by unexpected node', { reason: 'ERR_UNEXPECTED_NODE', nodeId, expectedNodeId });
    }

    const timestamp = Number(timestampHeader);
    if (!Number.isFinite(timestamp)) {
        raiseUnauthorized('Invalid timestamp header in peer response', { reason: 'ERR_INVALID_TIMESTAMP', nodeId });
    }

    const now = Date.now();
    if (Math.abs(now - timestamp) > MAX_SKEW_MS) {
        raiseUnauthorized('Peer response timestamp skew too large', { reason: 'ERR_TIMESTAMP_SKEW', nodeId, skewMs: Math.abs(now - timestamp) });
    }

    const peer = await getPeer(nodeId);
    if (!peer) {
        raiseUnauthorized('Responding node is not registered', { reason: 'ERR_UNKNOWN_NODE', nodeId });
    }

    const bodyHash = sha256(utf8ToBytes(bodyText));
    const bodyHashHex = bytesToHex(bodyHash);

    const signingString = buildSigningString(method.toUpperCase(), pathWithQuery, bodyHashHex, nodeId, timestampHeader, nonceHeader);
    const signingHex = Buffer.from(signingString, 'utf8').toString('hex');

    const isValid = verify(signingHex, signatureEnvelope(signatureHeader, peer.publicKey));
    if (!isValid) {
        raiseUnauthorized('Invalid peer response signature', { reason: 'ERR_SIGNATURE_INVALID', nodeId });
    }
}

export async function createSignedRequestHeaders(
    method: string,
    pathWithQuery: string,
    canonicalBody: string
): Promise<Record<string, string>> {
    const nodeIdentity = await getCurrentNodeIdentity();
    const nodeKey = await getCurrentNodeKey();

    const bodyHash = sha256(utf8ToBytes(canonicalBody));
    const bodyHashHex = bytesToHex(bodyHash);
    const timestamp = Date.now().toString();
    const nonceBytes = randomBytes(MIN_NONCE_BYTES);
    const nonce = nonceBytes.toString('base64');

    const signingString = buildSigningString(method, pathWithQuery, bodyHashHex, nodeIdentity.nodeId, timestamp, nonce);
    const signingHex = Buffer.from(signingString, 'utf8').toString('hex');
    const signature = await sign(signingHex, nodeKey);

    return {
        'content-type': 'application/json',
        'X-SB-NodeId': nodeIdentity.nodeId,
        'X-SB-Timestamp': timestamp,
        'X-SB-Nonce': nonce,
        'X-SB-Signature': signatureHeaderOf(signature)
    };
}
