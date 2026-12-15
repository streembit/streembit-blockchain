// tests/unit/node/consensus/validators/ValidatorNode.test.ts
// Verifies the state "unable to apply block" of a validator. The validator engine announces a block it could not
// apply with the node event BLOCK_NOT_APPLIED; the validator node holds it: while it lasts every set is declined
// with the block and the reason, the tip reply (/p2p/latest) and the status route carry the failed block's
// height, hash and reason next to the last written block, and a written block clears it. The routes reach the
// validator node only through node events: the set route hands a set over with SET_RECEIVED, the tip reply and the
// status route ask with NOT_APPLIED_REQUEST. The node listens only between its start and its shutdown; a set that
// arrives when it does not listen is answered by the route itself.

import { describe, it, expect, beforeAll, afterAll, mock } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { initRegistry, getCurrentNodeIdentity } from '../../../../../node/src/common/services/registry';
import { initValidatorNode, shutdownValidatorNode } from '../../../../../node/src/consensus/validators/ValidatorNode';
import { handleSet } from '../../../../../node/src/api/rest/routes/p2p/set';
import type { SetRequestContext } from '../../../../../node/src/api/rest/routes/p2p/set';
import { askBlockNotApplied } from '../../../../../node/src/api/rest/routes/node-state';
import { handleGetLatest } from '../../../../../node/src/api/rest/routes/p2p/latest';
import { nodeStatusPayload } from '../../../../../node/src/api/rest/routes/public/handlers';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import { logger } from '../../../../../node/src/common/util/logger';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { createKeyPair, encodePublicKey } from 'streembit-bc-sdk';
import { GENESIS_PARENT_HASH, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Block } from 'streembit-bc-types';
import type { FastifyReply, FastifyRequest } from 'fastify';

// A validator's config must name an Accountable Node peer
const CREATOR_PEER = { nodeId: 'creator', name: 'Creator Node', roles: ['creator'], baseUrl: 'http://127.0.0.1:19931', publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };
const FAILURE = { height: 5, hash: 'c5'.repeat(32), reason: 'block 5: state hash mismatch: this node aa, the creator bb' };

describe('Validator node: unable to apply the next block', () => {
    const mocks: Array<ReturnType<typeof mock.method>> = [];
    let nodeId = '';

    async function setReply(setNumber: number): Promise<{ success: boolean; error?: string }> {
        const body = { setNumber, parentHash: GENESIS_PARENT_HASH, transactions: [], creatorId: 'creator', validatorId: nodeId };
        return handleSet({ body } as unknown as FastifyRequest<SetRequestContext>, {} as FastifyReply) as Promise<{ success: boolean; error?: string }>;
    }

    beforeAll(async () => {
        setupTests('validator-node', { role: 'validator', peers: [CREATOR_PEER] });
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        nodeId = (await getCurrentNodeIdentity()).nodeId;
        for (const level of ['info', 'error'] as const) {
            mocks.push(mock.method(logger, level, () => undefined));
        }
    });

    afterAll(async () => {
        await shutdownValidatorNode();
        mocks.forEach(m => m.mock.restore());
        await Store.closeStorage();
        cleanupTestEnvironment('validator-node');
    });

    it('does not listen before it is started: the set route answers itself and the routes get no block', async () => {
        expect(nodeEvents.emit(NODE_EVENTS.BLOCK_NOT_APPLIED, FAILURE)).toBe(false);
        expect(nodeEvents.listenerCount(NODE_EVENTS.SET_RECEIVED)).toBe(0);
        expect(nodeEvents.listenerCount(NODE_EVENTS.NOT_APPLIED_REQUEST)).toBe(0);
        expect(await askBlockNotApplied()).toBe(null);
        const reply = await setReply(7);
        expect(reply.success).toBe(false);
        expect(reply.error).toBe('Validator not initialized');
    });

    it('holds the block the engine announced and declines every set with the block and the reason', async () => {
        await initValidatorNode();
        expect(await askBlockNotApplied()).toBe(null);

        expect(nodeEvents.emit(NODE_EVENTS.BLOCK_NOT_APPLIED, FAILURE)).toBe(true);
        expect(await askBlockNotApplied()).toEqual(FAILURE);

        const reply = await setReply(7);
        expect(reply.success).toBe(false);
        expect(reply.error).toBe(`set 7 refused: this node is unable to apply block 5 ${FAILURE.hash}: ${FAILURE.reason}`);
    });

    it('a further failed try of the same block keeps the state, with the newer reason', async () => {
        const again = { ...FAILURE, reason: 'block 5: transaction ab invalid: Insufficient balance' };
        nodeEvents.emit(NODE_EVENTS.BLOCK_NOT_APPLIED, again);
        expect(await askBlockNotApplied()).toEqual(again);
        nodeEvents.emit(NODE_EVENTS.BLOCK_NOT_APPLIED, FAILURE);
    });

    it('the tip reply carries the last written block and the block that could not be applied', async () => {
        const reply = await handleGetLatest({} as FastifyRequest, {} as FastifyReply);
        expect(reply).toEqual({ height: 0, hash: GENESIS_PARENT_HASH, notApplied: FAILURE });
    });

    it('the status route carries the block that could not be applied', async () => {
        const status = await nodeStatusPayload();
        expect(status.height).toBe(0);
        expect(status.notApplied).toEqual(FAILURE);
    });

    it('a written block clears the state: the tip reply and the status route no longer carry it', async () => {
        eventBus.emit(EVENTS.BLOCK_FINALIZED, {} as Block, 5, FAILURE.hash, []);
        expect(await askBlockNotApplied()).toBe(null);
        expect(await handleGetLatest({} as FastifyRequest, {} as FastifyReply)).toEqual({ height: 0, hash: GENESIS_PARENT_HASH });
        expect((await nodeStatusPayload()).notApplied).toBe(undefined);
    });

    it('stops listening at its shutdown and holds nothing', async () => {
        nodeEvents.emit(NODE_EVENTS.BLOCK_NOT_APPLIED, FAILURE);
        expect(await askBlockNotApplied()).toEqual(FAILURE);
        await shutdownValidatorNode();
        expect(await askBlockNotApplied()).toBe(null);
        expect(nodeEvents.emit(NODE_EVENTS.BLOCK_NOT_APPLIED, FAILURE)).toBe(false);
        expect(nodeEvents.listenerCount(NODE_EVENTS.SET_RECEIVED)).toBe(0);
        expect(nodeEvents.listenerCount(NODE_EVENTS.NOT_APPLIED_REQUEST)).toBe(0);
    });
});
