/**
 * The error answer of the node's HTTP servers: an AppError is answered with the HTTP status of its code and its
 * code, message and context; a failed request validation with 400; anything else with 500 and no detail.
 * Used by the external server (NodeServer) and by the operator command channel (CommandChannel).
 */

import type { FastifyInstance } from 'fastify';

import { AppError, ErrorCode } from '../../../common/errors';
import { logger } from '../../../common/util/logger';

export function mapErrorCodeToStatus(code: ErrorCode): number {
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

/** Set the error answer on a server; label names the server in the log line of an unexpected error */
export function registerErrorAnswer(fastify: FastifyInstance, label: string): void {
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

        logger.error(`[${label}] Internal error`, { error: error instanceof Error ? error.message : error });
        reply.status(500).send({
            error: 'ERR_INTERNAL',
            message: 'Internal server error'
        });
    });
}
