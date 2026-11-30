import type { FastifyReply, FastifyRequest } from 'fastify';

import { getTipHash, getBlockIndex } from '../../../../storage';
import { engineHalt } from '../../../../consensus/engine/engine-service';
import type { LatestResponse } from '../../messages/p2p';
import type { BlockIndex } from 'streembit-bc-types';

/**
 * POST /p2p/latest - chain tip of this node, and its halt when it stopped applying the creator's blocks: the
 * creator's probe reads it every probe interval and shows it in its public status, so one monitor on the
 * creator sees which validator is out, since which block, and why.
 * The height and the hash are one block's: the tip hash is read first and the height comes from the tip's own
 * index, so a block committed between two reads cannot pair one block's height with the next one's hash. An
 * empty chain reports height 0 and GENESIS_PARENT_HASH.
 * The payload is returned from the async handler (not reply.send) so Fastify performs exactly one
 * send and the response-signing hook signs the body that is actually transmitted.
 */
export async function handleGetLatest(_request: FastifyRequest, _reply: FastifyReply): Promise<LatestResponse> {
    const hash = await getTipHash();
    const index = await getBlockIndex(hash) as BlockIndex | null;

    const payload: LatestResponse = {
        height: index ? index.blockCount : 0,
        hash
    };

    const halt = engineHalt();
    if (halt) {
        payload.halted = { height: halt.height, reason: halt.reason };
    }

    return payload;
}
