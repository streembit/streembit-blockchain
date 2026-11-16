/**
 * External REST Server (P2P)
 *
 * Handles peer-to-peer communication between accountable nodes.
 * Binds to configurable host:publicPort for external access.
 * All routes require peer signature authentication.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';

import { AppError, ErrorCode } from '../../../common/errors';
import { parseAndValidateCanonicalJson, emptyCanonicalBody } from '../utils/canonical-json';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { signResponsePayload } from '../auth/peer-auth';
import { RestConfig } from '../../../common/services/config';
import { logger } from '../../../common/util/logger';
import { registerP2PRoutes } from '../routes/p2p';
import { registerMultisigRoutes } from '../routes/multisig';
import { registerPublicRoutes } from '../routes/public';

let serverInstance: FastifyInstance | null = null;

function mapErrorCodeToStatus(code: ErrorCode): number {
    switch (code) {
        case ErrorCode.ERR_UNAUTHORIZED:
            return 401;
        case ErrorCode.ERR_FORBIDDEN:
            return 403;
        case ErrorCode.ERR_INVALID_JSON:
        case ErrorCode.ERR_NONCANONICAL_JSON:
        case ErrorCode.ERR_BLOCK_NOT_FOUND:
        case ErrorCode.ERR_INVALID_TRANSACTION:
        case ErrorCode.ERR_INVALID_SIGNATURE:
        case ErrorCode.ERR_INVALID_TRANSACTION_ADDRESSOWNER:
        case ErrorCode.ERR_INVALID_ADDRESS:
        case ErrorCode.ERR_INVALID_AMOUNT:
        case ErrorCode.ERR_INVALID_SEQUENCE:
        case ErrorCode.ERR_INSUFFICIENT_BALANCE:
            return 400;
        case ErrorCode.ERR_PEER_UNKNOWN:
        case ErrorCode.ERR_KEY_NOT_FOUND:
        case ErrorCode.ERR_CONTRACT_NOT_FOUND:
            return 404;
        case ErrorCode.ERR_NO_VALIDATORS:
        case ErrorCode.ERR_NOT_INITIALIZED:
        case ErrorCode.ERR_ATTESTATION_FAILED:
            return 503;
        case ErrorCode.ERR_ATTESTATION_TIMEOUT:
            return 504;
        default:
            return 500;
    }
}

/**
 * Build the external (signed peer protocol) server with all its routes, without listening.
 * startExternalServer() builds and listens; tests build and listen on an ephemeral port.
 */
export function buildExternalServer(): FastifyInstance {
    const fastify = Fastify({
        logger: false
    });

    fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, async (request: any, body: Buffer) => {
        request.rawBody = body;
        if (!body || body.length === 0) {
            const { value, canonical } = emptyCanonicalBody();
            request.canonicalBody = canonical;
            return value;
        }

        try {
            const { value, canonical } = parseAndValidateCanonicalJson(body);
            request.canonicalBody = canonical;
            return value;
        } catch (error) {
            if (error instanceof Error) {
                if (error.message === 'ERR_NONCANONICAL_JSON') {
                    throw new AppError(ErrorCode.ERR_NONCANONICAL_JSON, 'Request body must be canonical JSON');
                }
                if (error.message === 'ERR_INVALID_JSON') {
                    throw new AppError(ErrorCode.ERR_INVALID_JSON, 'Invalid JSON payload');
                }
            }
            throw error;
        }
    });

    fastify.addHook('onRequest', async (request: any) => {
        if (!request.canonicalBody) {
            request.canonicalBody = encodeDeterministicJSON({}, { asString: true });
        }
        if (!request.rawBody) {
            request.rawBody = Buffer.alloc(0);
        }
    });

    // Responses are signed on the node-to-node routes only, whose clients verify the signature (/p2p/ in the
    // peer mesh and the set provider, /multisig/ in the bootstrap validator's multisig client). The public wallet
    // routes rely on TLS and are not signed: one ECDSA signature per wallet request saved on the creator.
    fastify.addHook('onSend', async (request: any, reply: any, payload: any) => {
        const path = String(request.url ?? '').split('?')[0];
        if (path.startsWith('/p2p/') || path.startsWith('/multisig/')) {
            return signResponsePayload(request, reply, payload);
        }
        return payload;
    });

    fastify.setErrorHandler((error, request, reply) => {
        void request;
        if (reply.sent) {
            return;
        }

        if (error instanceof AppError) {
            const statusCode = mapErrorCodeToStatus(error.code);
            reply.status(statusCode).send({
                error: error.code,
                message: error.message,
                details: error.context
            });
            return;
        }

        if (Array.isArray((error as any).validation)) {
            reply.status(400).send({
                error: 'ERR_VALIDATION',
                message: 'Request validation failed',
                details: (error as any).validation
            });
            return;
        }

        logger.error('[ExternalServer] Internal error', { error: error instanceof Error ? error.message : error });
        reply.status(500).send({
            error: 'ERR_INTERNAL',
            message: 'Internal server error'
        });
    });

    // Browser wallets call the public routes from another origin; the allowed origins come from rest.corsOrigins.
    // Without any configured origin the plugin is not loaded and the server sends no CORS headers.
    const corsOrigins = RestConfig().corsOrigins;
    if (corsOrigins.length > 0) {
        fastify.register(cors, { origin: corsOrigins, methods: ['GET', 'POST'] });
    }

    registerP2PRoutes(fastify);
    registerMultisigRoutes(fastify);
    registerPublicRoutes(fastify);

    return fastify;
}

export async function startExternalServer(): Promise<void> {
    if (serverInstance) {
        return;
    }

    const fastify = buildExternalServer();

    const restConfig = RestConfig();
    await fastify.listen({ port: restConfig.publicPort, host: restConfig.host });
    serverInstance = fastify;
    logger.info('[ExternalServer] P2P server listening', { bindAddress: restConfig.host, port: restConfig.publicPort });
}

export async function stopExternalServer(): Promise<void> {
    if (!serverInstance) {
        return;
    }
    await serverInstance.close();
    serverInstance = null;
    logger.info('[ExternalServer] P2P server stopped');
}
