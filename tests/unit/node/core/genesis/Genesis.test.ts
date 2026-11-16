// node/tests/unit/core/genesis/Genesis.test.ts
// Test setup: Uses runtime-generated keypairs and config file

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import * as Store from '../../../../../node/src/storage/index';
import {
    CreateGenesis,
    GetGenesisInfo
} from '../../../../../node/src/core/genesis/Genesis';
import { ChainId, Version, GetBootstrapPolicy } from '../../../../../node/src/common/services/config';
import { initRegistry } from '../../../../../node/src/common/services/registry';
import { NSkey, TxType } from 'streembit-bc-types';

describe('Genesis module', () => {
    beforeAll(async () => {
        // Initialize config
        setupTests('genesis');

        // Initialize registry
        await initRegistry();

        // Create in-memory storage for tests
        const db = await Store.makeStorage('memory', {
            type: 'memory'
        });
        Store.configureStorage(db);
    });

    afterAll(() => {
        cleanupTestEnvironment('genesis');
    });

    describe('GetGenesisInfo - Before Genesis', () => {
        it('should return isExists: false when genesis has not been created', async () => {
            const result = await GetGenesisInfo();
            const parsed = JSON.parse(result);

            expect(parsed.isExists).toBe(false);
            expect(parsed.error).toBe(null);
        });
    });

    describe('CreateGenesis - Idempotency Check', () => {
        it('should throw error when called twice', async () => {
            // First call should succeed (if not already done in previous test)
            try {
                await CreateGenesis();
            } catch (e) {
                // Might already exist from previous test
            }

            // Second call should fail
            await expect(CreateGenesis()).rejects.toThrow('duplicated Genesis is not allowed');
        });
    });

    describe('GetGenesisInfo - After Genesis', () => {
        it('should return complete genesis information with all fields populated', async () => {
            // Ensure genesis exists
            const processedFlag = await Store.get(NSkey.genesisProcessed());
            if (!processedFlag) {
                await CreateGenesis();
            }

            // Call GetGenesisInfo
            const result = await GetGenesisInfo();
            const info = JSON.parse(result);

            // Verify top-level fields
            expect(info.error).toBe(null);
            expect(info.isExists).toBe(true);

            // Verify config fields
            expect(info.config).toBeDefined();
            expect(info.config.chainId).toBe(ChainId().toString());
            expect(info.config.timestamp).toBe(info.block.header.timestamp.toString());

            // Verify the single genesis transaction: the bootstrap policy, no SBRIT
            expect(info.transactions).toBeDefined();
            expect(info.transactions.length).toBe(1);
            const policyTx = info.transactions[0];
            expect(policyTx.type).toBe(TxType.GENESIS);
            expect(policyTx.amount).toBe('0');
            expect(policyTx.policy).toEqual(GetBootstrapPolicy());

            // The recorded policy is the config's, and genesis created no treasury
            expect(info.policy).toEqual(GetBootstrapPolicy());
            expect(info.treasury).toBeUndefined();
            expect((await Store.get(NSkey.treasuryCID())) ?? null).toBeNull();

            // Verify genesis block
            expect(info.block).toBeDefined();
            expect(info.block.header).toBeDefined();
            expect(info.block.header.chainId).toBe(ChainId());
            expect(info.block.header.version).toBe(Version());
            expect(Number.isInteger(info.block.header.timestamp)).toBe(true);
            expect(info.block.header.txRoot).toBeDefined();
            expect(info.block.header.creatorApproval).toBeDefined();
            expect(info.block.header.creatorApproval.creatorId).toBeDefined();
            expect(info.block.header.creatorApproval.creatorPubKey).toBeDefined();
            expect(info.block.header.creatorApproval.signature).toBeDefined();
            expect(info.block.transactions).toBeDefined();
            expect(Array.isArray(info.block.transactions)).toBe(true);
            expect(info.block.transactions.length).toBe(info.transactions.length);
        });
    });
});
