import type { FastifyReply, FastifyRequest } from 'fastify';

import { getTipHash, getBlockIndex } from '../../../../storage';
import { askBlockNotApplied } from '../node-state';
import type { LatestReply } from '../../messages/p2p';
import type { BlockIndex } from 'streembit-bc-types';

/**
 * POST /p2p/latest - chain tip of this node (its last written block), and on a validator the next block of the
 * Accountable Node it could not apply, while that lasts: the Accountable Node's probe reads it every probe
 * interval and shows it in its public status, so one monitor there sees which validator is out, at which block,
 * and why.
 * The height and the hash are one block's: the tip hash is read first and the height comes from the tip's own
 * index, so a block committed between two reads cannot pair one block's height with the next one's hash. An
 * empty chain reports height 0 and GENESIS_PARENT_HASH.
 * The payload is returned from the async handler (not reply.send) so Fastify performs exactly one
 * send and the response-signing hook signs the body that is actually transmitted.
 */
export async function handleGetLatest(_request: FastifyRequest, _reply: FastifyReply): Promise<LatestReply> {
    const hash = await getTipHash();
    const index = await getBlockIndex(hash) as BlockIndex | null;

    const payload: LatestReply = {
        height: index ? index.blockCount : 0,
        hash
    };

    const failure = await askBlockNotApplied();
    if (failure) {
        payload.notApplied = { height: failure.height, hash: failure.hash, reason: failure.reason };
    }

    return payload;
}
