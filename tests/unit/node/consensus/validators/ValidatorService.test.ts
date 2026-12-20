// tests/unit/node/consensus/validators/ValidatorService.test.ts
// Verifies how the validator service reacts to the node event BLOCK_REFUSED_BY_PEER, which the peer mesh emits
// when a peer refuses a block of this Accountable Node: a refusal with an error code of the block takes the
// validator out of set selection; a refusal for a gap (the peer is only behind) and one without a code (an HTTP
// error) exclude nothing; the service listens only between its start and its shutdown. The status route asks for
// the validators' availability with the node event VALIDATOR_AVAILABILITY_REQUEST: the service answers it while it
// runs, and the route gets null when it does not.
// The validators are the two of the bootstrap policy; one has a peer entry with an address nothing listens on, the
// other has no peer entry: both are in the list, since a validator's address is asked of the config at every request.

import { describe, it, expect, beforeAll, afterAll, mock } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { createKeyPair, encodePublicKey } from 'streembit-bc-sdk';
import { SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import * as Store from '../../../../../node/src/storage/index';
import { initRegistry } from '../../../../../node/src/common/services/registry';
import { writeBootstrapPolicy } from '../../../../../node/src/core/utils/genesis_helper';
import { initValidatorSrvc, shutdownValidatorSrvc, getValidatorAvailability } from '../../../../../node/src/consensus/validators/ValidatorService';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import { askValidatorAvailability } from '../../../../../node/src/api/rest/routes/node-state';
import { logger } from '../../../../../node/src/common/util/logger';

const VALIDATOR = 'validator-0001';
const VALIDATOR_PEER = { nodeId: VALIDATOR, name: VALIDATOR, roles: ['validator'], baseUrl: 'http://127.0.0.1:1', publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };

describe('Validator service: a peer refused a block', () => {
    const mocks: Array<ReturnType<typeof mock.method>> = [];

    beforeAll(async () => {
        setupTests('validator-service', { peers: [VALIDATOR_PEER] });
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await initRegistry();
        // The candidates are the validators of the bootstrap policy while the bootstrap is open
        await writeBootstrapPolicy();
        // The validator's address answers nothing: its probes fail, which the manager logs
        for (const level of ['info', 'warn', 'error'] as const) {
            mocks.push(mock.method(logger, level, () => undefined));
        }
    });

    afterAll(async () => {
        await shutdownValidatorSrvc();
        mocks.forEach(m => m.mock.restore());
        await Store.closeStorage();
        cleanupTestEnvironment('validator-service');
    });

    it('does not listen before it is started', () => {
        expect(nodeEvents.emit(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, VALIDATOR, 5, 'conflicting block', 'ERR_INVALID_BLOCK')).toBe(false);
    });

    it('the availability request is not answered before the start: the route gets null', async () => {
        expect(await askValidatorAvailability()).toBe(null);
    });

    it('a refusal for a gap or without a code excludes nothing', async () => {
        await initValidatorSrvc();
        expect(getValidatorAvailability()!.total).toBe(2);
        expect(nodeEvents.emit(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, VALIDATOR, 5, 'Block height gap detected', 'ERR_SYNC_FAILED')).toBe(true);
        nodeEvents.emit(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, VALIDATOR, 5, 'HTTP 500', undefined);
        expect(getValidatorAvailability()!.disagreed).toEqual([]);
    });

    it('a refusal with the code of a block that did not apply takes the validator out of set selection', () => {
        nodeEvents.emit(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, VALIDATOR, 5, 'Conflicting block at existing height', 'ERR_INVALID_BLOCK');
        expect(getValidatorAvailability()!.disagreed).toEqual([VALIDATOR]);
    });

    it('the availability request is answered with the availability the service holds', async () => {
        const asked = await askValidatorAvailability();
        expect(asked).toEqual(getValidatorAvailability());
        expect(asked!.disagreed).toEqual([VALIDATOR]);
    });

    it('a refusal by a peer that is not a validator of the list changes nothing', () => {
        nodeEvents.emit(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, 'mirror1', 5, 'refused', 'ERR_INVALID_BLOCK');
        expect(getValidatorAvailability()!.disagreed).toEqual([VALIDATOR]);
    });

    it('stops listening at its shutdown, and listens again once after a new start', async () => {
        await shutdownValidatorSrvc();
        expect(nodeEvents.emit(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, VALIDATOR, 6, 'conflicting block', 'ERR_INVALID_BLOCK')).toBe(false);
        expect(await askValidatorAvailability()).toBe(null);
        await initValidatorSrvc();
        expect(nodeEvents.listenerCount(NODE_EVENTS.BLOCK_REFUSED_BY_PEER)).toBe(1);
        expect(nodeEvents.listenerCount(NODE_EVENTS.VALIDATOR_AVAILABILITY_REQUEST)).toBe(1);
        // a new service starts with nobody excluded
        expect(getValidatorAvailability()!.disagreed).toEqual([]);
    });
});
