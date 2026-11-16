// node/tests/unit/common/services/registry.test.ts
// Test setup: Uses runtime-generated keypairs and config file

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';

import {
    initRegistry,
    getNetwork
} from '../../../../../node/src/common/services/registry';

describe("registry service (integration with fixture config)", () => {
    // Initialize config and registry before running tests
    beforeAll(async () => {
        setupTests('registry');
        await initRegistry();
    });

    afterAll(() => {
        cleanupTestEnvironment('registry');
    });

    describe("getNetwork", () => {
        it("returns network from config", () => {
            const network = getNetwork();
            expect(network).toBe("devnet");
        });
    });

});
