import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError, ErrorCode } from '../../../../common/errors';
import { get, getBlocksCount } from '../../../../storage';
import { NSkey } from 'streembit-bc-types';
import type { StateDiff } from 'streembit-bc-types';
import { decodeDeterministicJSON } from 'streembit-bc-sdk';
import type { BlockRangeRequestContext } from './blocks';
import type { StateDiffRangeResponse } from '../../messages/p2p';

/**
 * POST /p2p/statediffs - state diffs for a height range, for the read mirror.
 * Same request shape, validation and clamping as POST /p2p/blocks; diffs are returned in height order and a
 * height without a diff (a block committed before diffs existed) is left out.
 * The payload is returned from the async handler (not reply.send) so Fastify performs exactly one
 * send and the response-signing hook signs the body that is actually transmitted.
 */
export async function handleGetStateDiffs(
    request: FastifyRequest<BlockRangeRequestContext>,
    _reply: FastifyReply
): Promise<StateDiffRangeResponse> {
    const { start, end } = request.body;

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
        throw new AppError(ErrorCode.ERR_INVALID_JSON, 'Invalid state diff range request', {
            start,
            end
        });
    }

    const latestCount = await getBlocksCount();
    if (latestCount === 0 || start > latestCount) {
        return { diffs: [] };
    }

    const upperBound = Math.min(end, latestCount);
    const diffs: StateDiff[] = [];

    for (let height = start; height <= upperBound; height++) {
        const raw = await get(NSkey.stateDiff(height));
        if (!raw) {
            continue;
        }
        diffs.push(decodeDeterministicJSON<StateDiff>(raw));
    }

    return { diffs };
}
