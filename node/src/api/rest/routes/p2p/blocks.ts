import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError, ErrorCode } from '../../../../common/errors';
import { get, getBlocksCount, getBlockIndexByCount, getBlock, getBlockDetached } from '../../../../storage';
import type { BlockRangeRequest, BlockRangeResponse, BlockEnvelope } from '../../messages/p2p';
import type { BlockBatchEntry, InboundBlockEnvelope } from '../../../../consensus/engine/Engine';
import { GetNodeIdentity } from '../../../../common/services/config';
import { decodeDeterministicJSON } from 'streembit-bc-sdk';
import { NSkey } from 'streembit-bc-types';

export interface BlockRangeRequestContext {
    Body: BlockRangeRequest;
}

/**
 * POST /p2p/blocks - block range for catch-up sync.
 * The payload is returned from the async handler (not reply.send) so Fastify performs exactly one
 * send and the response-signing hook signs the body that is actually transmitted.
 */
export async function handleGetBlocks(
    request: FastifyRequest<BlockRangeRequestContext>,
    _reply: FastifyReply
): Promise<BlockRangeResponse> {
    const { start, end } = request.body;

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
        throw new AppError(ErrorCode.ERR_INVALID_JSON, 'Invalid block range request', {
            start,
            end
        });
    }

    const latestCount = await getBlocksCount();
    if (latestCount === 0 || start > latestCount) {
        return { blocks: [] satisfies BlockEnvelope[] } as BlockRangeResponse;
    }

    const upperBound = Math.min(end, latestCount);
    const envelopes: InboundBlockEnvelope[] = [];

    // A caller that signs with this node's own id is another machine of this Accountable Node's cluster: it
    // gets each block with its batch entry, which is what a standby machine applies
    const forClusterMachine = request.authContext?.peer.nodeId === GetNodeIdentity().nodeId;

    for (let height = start; height <= upperBound; height++) {
        const index = await getBlockIndexByCount(height);
        if (!index) {
            break;
        }

        const blockHash = index.hash;
        const block = await getBlock(blockHash);
        if (!block) {
            throw new AppError(ErrorCode.ERR_BLOCK_NOT_FOUND, 'Block not found for requested height', {
                height,
                hash: blockHash
            });
        }

        const previousIndex = height > 1 ? await getBlockIndexByCount(height - 1) : null;

        const envelope: InboundBlockEnvelope = {
            cursor: index.stateHash ? { height, hash: blockHash, stateHash: index.stateHash } : { height, hash: blockHash },
            parentHash: previousIndex?.hash ?? '',
            block,
            detached: await getBlockDetached(block)
        };

        if (forClusterMachine) {
            const raw = await get(NSkey.blockBatch(height));
            if (raw) {
                envelope.batch = decodeDeterministicJSON<BlockBatchEntry>(raw);
            }
        }

        envelopes.push(envelope);
    }

    const response: BlockRangeResponse = { blocks: envelopes };
    return response;
}
