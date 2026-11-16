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
import { Sets } from '../../../../common/services/config';
import { DEFAULT_MAX_TX_SIZE } from '../../../../mempool/TransactionPool';

// Headroom over the transactions of a set or a block for the envelope: the header, the ids, the state diff
const SET_BODY_HEADROOM = 1024 * 1024;

export function registerP2PRoutes(fastify: FastifyInstance): void {
    // Block production and set requests originate from creators only;
    // tip queries and range reads are available to creators, validators and read mirrors.
    const creatorAuth = createPeerAuthHook(['creator']);
    const peerAuth = createPeerAuthHook(['creator', 'validator', 'mirror']);

    // A set, and the block built from it, hold up to sets.setSize transactions of up to the pool's admission
    // cap each; the body limit of the two routes follows the set size the node started with (a reload of the
    // set size takes effect on these routes at the next start). A larger body is refused with HTTP 413, which
    // the creator counts as a failed attempt.
    const setBodyLimit = Sets().setSize * DEFAULT_MAX_TX_SIZE + SET_BODY_HEADROOM;

    fastify.post('/p2p/latest', {
        preHandler: peerAuth
    }, handleGetLatest);

    fastify.post<BlockRangeRequestContext>('/p2p/blocks', {
        preHandler: peerAuth
    }, handleGetBlocks);

    fastify.post<BlockRangeRequestContext>('/p2p/statediffs', {
        preHandler: peerAuth
    }, handleGetStateDiffs);

    fastify.post<PublishRequestContext>('/p2p/stream/publish', {
        preHandler: creatorAuth,
        bodyLimit: setBodyLimit
    }, handlePublish);

    fastify.post<SetRequestContext>('/p2p/set', {
        preHandler: creatorAuth,
        bodyLimit: setBodyLimit
    }, handleSet);
}
