import type { FastifyReply, FastifyRequest } from 'fastify';

import nodeEvents, { NODE_EVENTS } from '../../../../common/services/nodeevents';
import type { SetRequestPayload, SetReplyPayload } from '../../../../common/types/nodeTypes';
import { REQUEST_ERROR_REASON } from 'streembit-bc-events';
import { logger } from '../../../../common/util/logger';

export interface SetRequestContext {
    Body: SetRequestPayload;
}

/**
 * Hand a set to the module that checks sets and wait for its reply. The route does nothing with the set: it emits
 * the node event SET_RECEIVED and resolves with the reply that comes back through the callback.
 */
function deliverSet(request: SetRequestPayload): Promise<SetReplyPayload> {
    return new Promise<SetReplyPayload>((resolve) => {
        if (!nodeEvents.emit(NODE_EVENTS.SET_RECEIVED, request, resolve)) {
            resolve({ success: false, reason: REQUEST_ERROR_REASON.SYSTEM, error: 'Validator not initialized' });
        }
    });
}

/**
 * POST /p2p/set - transaction set endpoint served by validator nodes.
 * The caller is authenticated by the peer signature hook (role: creator).
 * Replies always carry HTTP 200; failures are expressed in the reply payload
 * (success: false) to match the set request/reply contract. The
 * handler body is fully guarded so a stray exception cannot leak through the
 * generic 500 error channel and break that contract.
 * The payload is returned from the async handler (not reply.send) so Fastify performs exactly one
 * send and the response-signing hook signs the body that is actually transmitted.
 */
export async function handleSet(
    request: FastifyRequest<SetRequestContext>,
    _reply: FastifyReply
): Promise<SetReplyPayload> {
    let result: SetReplyPayload;

    try {
        const body = request.body;

        if (!body || !Number.isInteger(body.setNumber) || typeof body.parentHash !== 'string' || !Array.isArray(body.transactions) || !body.creatorId || !body.validatorId) {
            result = {
                success: false,
                reason: REQUEST_ERROR_REASON.VALIDATION,
                error: 'Missing set request fields: setNumber, parentHash, transactions, creatorId, validatorId are required'
            };
        } else if (request.authContext && body.creatorId !== request.authContext.peer.nodeId) {
            // The creatorId in the payload must match the authenticated peer identity
            logger.warn(`[P2P] Set creatorId mismatch: payload=${body.creatorId} authenticated=${request.authContext.peer.nodeId}`);
            result = {
                success: false,
                reason: REQUEST_ERROR_REASON.VALIDATION,
                error: 'creatorId does not match authenticated peer identity'
            };
        } else {
            result = await deliverSet(body);
        }
    } catch (error) {
        // Full details go to the log; the caller receives a generic message so
        // internal implementation details are not leaked to the network
        logger.error(`[P2P] Set handler error: ${error instanceof Error ? error.message : String(error)}`);
        result = {
            success: false,
            reason: REQUEST_ERROR_REASON.SYSTEM,
            error: 'Internal set handler error'
        };
    }

    return result;
}
