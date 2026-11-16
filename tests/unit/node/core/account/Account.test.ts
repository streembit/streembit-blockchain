// node/tests/unit/core/account/Account.test.ts
import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import * as Store from '../../../../../node/src/storage/index';
import { validateAddress, isUserAddress, isContractAddress, createUserAddress, createContractAddress } from 'streembit-bc-sdk';
import { getBalance, setBalance, hasBalance, credit, debit, getSequence, setSequence, incrementSequence, verifyNewSequence, transfer, getAccountMeta, setAccountMeta, accountExists, isContract, getAllBalances } from '../../../../../node/src/core/account/Account';
import { AssetId } from 'streembit-bc-types';
import { AccountMeta, AccountType } from 'streembit-bc-types';
import { ChainId } from '../../../../../node/src/common/services/config';

describe('Account', () => {
    beforeAll(async () => {
        setupTests('account');
        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);
    });

    afterAll(() => {
        cleanupTestEnvironment('account');
    });

    describe('Balance Operations', () => {
        const pubKey = new Uint8Array(33).fill(3);
        const testAddress = createUserAddress(pubKey);

        it('getBalance returns "0" for non-existent account', async () => {
            const balance = await getBalance(testAddress, AssetId.SBRIT);
            expect(balance).toBe('0');
        });

        it('setBalance stores balance correctly', async () => {
            await setBalance(testAddress, AssetId.SBRIT, '100.5');
            const balance = await getBalance(testAddress, AssetId.SBRIT);
            expect(balance).toBe('100.5');
        });

        it('setBalance deletes key when balance is 0', async () => {
            await setBalance(testAddress, AssetId.SBRIT, '100');
            await setBalance(testAddress, AssetId.SBRIT, '0');
            const balance = await getBalance(testAddress, AssetId.SBRIT);
            expect(balance).toBe('0');
        });

        it('hasBalance checks if account has sufficient balance', async () => {
            await setBalance(testAddress, AssetId.SBRIT, '50');

            expect(await hasBalance(testAddress, AssetId.SBRIT, '30')).toBe(true);
            expect(await hasBalance(testAddress, AssetId.SBRIT, '50')).toBe(true);
            expect(await hasBalance(testAddress, AssetId.SBRIT, '51')).toBe(false);
        });

        it('credit increases balance', async () => {
            await setBalance(testAddress, AssetId.SBRIT, '100');
            await credit(testAddress, '25.5', AssetId.SBRIT);

            const balance = await getBalance(testAddress, AssetId.SBRIT);
            expect(balance).toBe('125.5');
        });

        it('debit decreases balance', async () => {
            await setBalance(testAddress, AssetId.SBRIT, '100');
            await debit(testAddress, '30.25', AssetId.SBRIT);

            const balance = await getBalance(testAddress, AssetId.SBRIT);
            expect(balance).toBe('69.75');
        });
    });

    describe('Sequence Operations', () => {
        const pubKey = new Uint8Array(33).fill(4);
        const testAddress = createUserAddress(pubKey);

        it('getSequence returns 0 for new account', async () => {
            const sequence = await getSequence(testAddress);
            expect(sequence).toBe(0);
        });

        it('setSequence stores sequence correctly', async () => {
            await setSequence(testAddress, 5);
            const sequence = await getSequence(testAddress);
            expect(sequence).toBe(5);
        });

        it('incrementSequence increments by 1', async () => {
            await setSequence(testAddress, 10);
            const newSequence = await incrementSequence(testAddress);

            expect(newSequence).toBe(11);
            expect(await getSequence(testAddress)).toBe(11);
        });

        it('verifyNewSequence validates transaction sequence', async () => {
            await setSequence(testAddress, 5);

            // New transaction sequence should be current + 1
            expect(await verifyNewSequence(testAddress, 6)).toBe(true);
            expect(await verifyNewSequence(testAddress, 5)).toBe(false);
            expect(await verifyNewSequence(testAddress, 7)).toBe(false);
        });
    });

    describe('Transfer Operations', () => {
        const fromPubKey = new Uint8Array(33).fill(5);
        const toPubKey = new Uint8Array(33).fill(6);
        const fromAddress = createUserAddress(fromPubKey);
        const toAddress = createUserAddress(toPubKey);

        it('transfer debits sender and credits receiver atomically', async () => {
            await setBalance(fromAddress, AssetId.SBRIT, '100');
            await setBalance(toAddress, AssetId.SBRIT, '50');

            await transfer(fromAddress, toAddress, '30', AssetId.SBRIT);

            expect(await getBalance(fromAddress, AssetId.SBRIT)).toBe('70');
            expect(await getBalance(toAddress, AssetId.SBRIT)).toBe('80');
        });

        it('transfer handles zero balance for sender after transfer', async () => {
            await setBalance(fromAddress, AssetId.SBRIT, '100');
            await setBalance(toAddress, AssetId.SBRIT, '0');

            await transfer(fromAddress, toAddress, '100', AssetId.SBRIT);

            expect(await getBalance(fromAddress, AssetId.SBRIT)).toBe('0');
            expect(await getBalance(toAddress, AssetId.SBRIT)).toBe('100');
        });
    });

    describe('Metadata Operations', () => {
        const pubKey = new Uint8Array(33).fill(7);
        const testAddress = createUserAddress(pubKey);

        it('getAccountMeta returns null for non-existent account', async () => {
            const meta = await getAccountMeta(testAddress);
            expect(meta).toBe(null);
        });

        it('setAccountMeta stores metadata correctly', async () => {
            const metadata: AccountMeta = {
                type: AccountType.USER,
                version: 1
            };

            await setAccountMeta(testAddress, metadata);
            const retrieved = await getAccountMeta(testAddress);

            expect(retrieved).toBeDefined();
            expect(retrieved?.type).toBe(AccountType.USER);
        });

        it('accountExists checks existence', async () => {
            // Use a fresh address not used in other tests
            const freshPubKey = new Uint8Array(33).fill(99);
            const freshAddress = createUserAddress(freshPubKey);

            expect(await accountExists(freshAddress)).toBe(false);

            await setBalance(freshAddress, AssetId.SBRIT, '1');
            expect(await accountExists(freshAddress)).toBe(true);
        });

        it('isContract identifies contracts by metadata', async () => {
            const contractMeta: AccountMeta = {
                type: AccountType.CONTRACT,
                cid: 'CContractAddress',
                codeHash: 'hash123',
                version: 1
            };

            await setAccountMeta(testAddress, contractMeta);
            expect(await isContract(testAddress)).toBe(true);
        });

        it('isContract returns false for non-contract accounts', async () => {
            const userMeta: AccountMeta = {
                type: AccountType.USER,
                version: 1
            };

            await setAccountMeta(testAddress, userMeta);
            expect(await isContract(testAddress)).toBe(false);
        });
    });

    describe('Utility Functions', () => {
        const pubKey = new Uint8Array(33).fill(8);
        const testAddress = createUserAddress(pubKey);

        it('getAllBalances returns Map of all balances', async () => {
            await setBalance(testAddress, AssetId.SBRIT, '100');

            const balances = await getAllBalances(testAddress);

            expect(balances instanceof Map).toBe(true);
            expect(balances.get(AssetId.SBRIT)).toBe('100');
        });

        it('getAllBalances returns empty Map for account with no balances', async () => {
            // Use a fresh address not used in other tests
            const freshPubKey = new Uint8Array(33).fill(100);
            const freshAddress = createUserAddress(freshPubKey);

            const balances = await getAllBalances(freshAddress);

            expect(balances instanceof Map).toBe(true);
            expect(balances.size).toBe(0);
        });

    });
});
