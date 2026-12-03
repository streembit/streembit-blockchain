import type { FastifyReply, FastifyRequest } from 'fastify';

import { getPeerMesh } from '../../service/PeerMesh';
import type { BlockEnvelope, BlockCursor } from '../../messages/p2p';
import { logger } from '../../../../common/util/logger';
import { AppError, ErrorCode } from '../../../../common/errors';

export interface PublishRequestContext {
    Body: BlockEnvelope;
}

export interface PublishReply {
    status: 'ack' | 'nak';
    cursor: BlockCursor | null;
    reason?: string;
    // The error code of a nak: ERR_SYNC_FAILED when this node is behind (a gap, caught up by sync), any other
    // code when the block did not apply on this node's chain
    code?: string;
}

/**
 * POST /p2p/stream/publish - inbound block from a creator. The route hands the block over through the peer mesh
 * and answers from the outcome: ack once the block is written, nak with the reason and its code otherwise.
 * The payload is returned from the async handler (not reply.send) so Fastify performs exactly one
 * send and the response-signing hook signs the body that is actually transmitted.
 */
export async function handlePublish(
    request: FastifyRequest<PublishRequestContext>,
    reply: FastifyReply
): Promise<PublishReply> {
    const mesh = getPeerMesh();
    const envelope = request.body;

    try {
        const cursor = await mesh.deliverInboundBlock(envelope);
        return { status: 'ack', cursor };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const code = error instanceof AppError ? error.code : ErrorCode.ERR_INTERNAL;
        logger.error('[P2P] Failed to process inbound block', { reason, code });
        reply.status(400);
        return {
            status: 'nak',
            cursor: envelope?.cursor ?? null,
            reason,
            code
        };
    }
}
