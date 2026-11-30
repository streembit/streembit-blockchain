// tests/unit/node/core/utils/genesis_helper.test.ts
// writeBootstrapPolicy: a store without a policy gets the bootstrap policy and the genesis timestamp of the policy
// file the config names; a store that holds a policy is not written; a stored policy that differs stops the node.

import { describe, it, expect, beforeEach, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment, TEST_GENESIS_TIMESTAMP } from '../../../../setup/testEnv';
import * as Store from '../../../../../node/src/storage/index';
import { NSkey } from 'streembit-bc-types';
import { blake2b256, bytesToHex } from 'streembit-bc-sdk';
import { GetBootstrapPolicy } from '../../../../../node/src/common/services/config';
import { writeBootstrapPolicy, readBootstrapPolicy, bootstrapPolicyBytes, bootstrapPolicyHash } from '../../../../../node/src/core/utils/genesis_helper';

const SUITE = 'genesis-helper';

async function storedTimestamp(): Promise<string | null> {
    const raw = await Store.get(NSkey.genesisTimestamp());
    return raw ? Buffer.from(raw).toString() : null;
}

describe('writeBootstrapPolicy', () => {
    beforeEach(async () => {
        setupTests(SUITE);
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
    });

    afterAll(() => {
        cleanupTestEnvironment(SUITE);
    });

    it('writes the policy and the genesis timestamp of the policy file into a store without a policy', async () => {
        expect(await readBootstrapPolicy()).toBe(null);
        expect(await storedTimestamp()).toBe(null);

        await writeBootstrapPolicy();

        expect(await readBootstrapPolicy()).toEqual(GetBootstrapPolicy());
        expect(await storedTimestamp()).toBe(String(TEST_GENESIS_TIMESTAMP));
        const stored = await Store.get(NSkey.bootstrapPolicy());
        expect(Buffer.compare(Buffer.from(stored!), Buffer.from(bootstrapPolicyBytes(GetBootstrapPolicy())))).toBe(0);
    });

    it('writes nothing into a store that holds the same policy', async () => {
        await writeBootstrapPolicy();
        // The timestamp key is changed by hand: a second call must leave it as it is
        await Store.put(NSkey.genesisTimestamp(), Buffer.from('1'));

        await writeBootstrapPolicy();

        expect(await storedTimestamp()).toBe('1');
        expect(await readBootstrapPolicy()).toEqual(GetBootstrapPolicy());
    });

    it('refuses a store whose policy differs from the policy file and leaves it unchanged', async () => {
        const other = { ...GetBootstrapPolicy(), approvalThreshold: 1 };
        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(bootstrapPolicyBytes(other)));

        await expect(writeBootstrapPolicy()).rejects.toThrow('differs from the policy file');

        expect(await readBootstrapPolicy()).toEqual(other);
        expect(await storedTimestamp()).toBe(null);
    });

    it('the policy hash is the hex of blake2b256 over the canonical policy bytes', () => {
        const policy = GetBootstrapPolicy();
        expect(bootstrapPolicyHash(policy)).toBe(bytesToHex(blake2b256(bootstrapPolicyBytes(policy))));
        expect(bootstrapPolicyHash(policy)).toMatch(/^[0-9a-f]{64}$/);
    });
});
