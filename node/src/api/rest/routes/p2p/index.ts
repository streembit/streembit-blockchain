import type { FastifyInstance } from 'fastify';

import { createPeerAuthHook } from '../../auth/peer-auth';
import { handleGetLatest } from './latest';
import { handleGetBlocks } from './blocks';
import type { BlockRangeRequestContext } from './blocks';
import { handlePublish } from './publish';
import type { PublishRequestContext } from './publish';
import { handleSet } from './set';
import type { SetRequestContext } from './set';
import { handleGetStateDiffs } from './statediffs';
import { Sets, ClusterMachines } from '../../../../common/services/config';
import { MAX_TX_SIZE } from '../../../../mempool/TransactionPool';

// Headroom over the transactions of a set or a block for the envelope: the header, the ids, the state diff
const SET_BODY_HEADROOM = 1024 * 1024;
// An envelope with its batch entry, against the bytes of the block's transactions: once in the block, and as hex
// (two characters per byte) in the entry's copy of the block and of a deployed contract's code
const BATCH_ENVELOPE_FACTOR = 6;

// Block production and set requests originate from creators only; tip queries and range reads are available to
// creators, validators and read mirrors. The servers by role (api/rest/external) register the routes a role serves.

/**
 * A set, and the block built from it, hold up to sets.setSize transactions of up to the pool's admission cap each;
 * the body limit of the set and publish routes follows the config's set size. A larger body is refused with
 * HTTP 413, which the creator counts as a failed attempt.
 */
function setBodyLimit(): number {
    return Sets().setSize * MAX_TX_SIZE + SET_BODY_HEADROOM;
}

/** POST /p2p/latest - the tip of this node; served by every node */
export function registerLatestRoute(fastify: FastifyInstance): void {
    fastify.post('/p2p/latest', {
        preHandler: createPeerAuthHook(['creator', 'validator', 'mirror'])
    }, handleGetLatest);
}

/**
 * POST /p2p/stream/publish - a block pushed by the active machine of the Accountable Node; served by every node.
 * A machine of the Accountable Node's cluster receives the envelope with the block's batch entry. The entry lists
 * every value of the batch as hex: the block again, the code of a deployment, the indexes and the state diff, so
 * the envelope is several times the block's transactions.
 */
export function registerPublishRoute(fastify: FastifyInstance): void {
    const bodyLimit = ClusterMachines().length > 0
        ? Sets().setSize * MAX_TX_SIZE * BATCH_ENVELOPE_FACTOR + SET_BODY_HEADROOM
        : setBodyLimit();

    fastify.post<PublishRequestContext>('/p2p/stream/publish', {
        preHandler: createPeerAuthHook(['creator']),
        bodyLimit
    }, handlePublish);
}

/** POST /p2p/blocks and POST /p2p/statediffs - blocks and state diffs by range; served by the Accountable Node */
export function registerBlockRoutes(fastify: FastifyInstance): void {
    const peerAuth = createPeerAuthHook(['creator', 'validator', 'mirror']);

    fastify.post<BlockRangeRequestContext>('/p2p/blocks', {
        preHandler: peerAuth
    }, handleGetBlocks);

    fastify.post<BlockRangeRequestContext>('/p2p/statediffs', {
        preHandler: peerAuth
    }, handleGetStateDiffs);
}

/** POST /p2p/set - a set to check and attest; served by a validator */
export function registerSetRoute(fastify: FastifyInstance): void {
    fastify.post<SetRequestContext>('/p2p/set', {
        preHandler: createPeerAuthHook(['creator']),
        bodyLimit: setBodyLimit()
    }, handleSet);
}
