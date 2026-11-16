// wallet/tests/unit/wallet/HDWallet.test.ts
import { describe, it, expect, beforeAll, afterAll } from '../../helper';
import { setupTests, cleanupTestEnvironment } from '../../setup/testEnv';
import { HDWallet } from '../../../wallet/Wallet';
import { makeStorage, configureStorage } from '../../../node/src/storage/index';

describe('HDWallet', () => {
    beforeAll(async () => {
        // Initialize config
        setupTests('hdwallet');

        // Setup in-memory storage for tests
        const db = await makeStorage('memory', { type: 'memory' });
        configureStorage(db);
    });

    afterAll(() => {
        cleanupTestEnvironment('hdwallet');
    });

    describe('Constructor', () => {
        it('should create wallet without mnemonic', () => {
            const wallet = HDWallet.__createForTesting();
            expect(wallet).toBeDefined();
        });

        it('should create wallet with valid mnemonic', () => {
            const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
            const wallet = HDWallet.__createForTesting(mnemonic);
            expect(wallet).toBeDefined();
        });

        it('should throw error for invalid mnemonic', () => {
            let didThrow = false;
            let errorMessage = '';

            try {
                HDWallet.__createForTesting('invalid mnemonic phrase');
            } catch (error: any) {
                didThrow = true;
                errorMessage = error.message;
            }

            expect(didThrow).toBe(true);
            expect(errorMessage).toBe('Invalid mnemonic phrase');
        });
    });

    describe('Core Methods', () => {
        it('getMnemonic returns string', () => {
            const wallet = HDWallet.__createForTesting();
            const mnemonic = wallet.getMnemonic();
            expect(typeof mnemonic).toBe('string');
            expect(mnemonic.split(' ').length).toBeGreaterThan(0);
        });

        it('getAccount returns object with expected properties', () => {
            const wallet = HDWallet.__createForTesting();
            const account = wallet.getAccount(0, 0);

            expect(account).toBeDefined();
            expect(account.address).toBeDefined();
            expect(account.privateKey).toBeDefined();
            expect(account.publicKey).toBeDefined();
            expect(account.path).toBeDefined();
            expect(typeof account.address).toBe('string');
            expect(typeof account.privateKey).toBe('string');
            expect(typeof account.publicKey).toBe('string');
            expect(typeof account.path).toBe('string');
        });

        it('getNetwork returns string', () => {
            const wallet = HDWallet.__createForTesting();
            const network = wallet.getNetwork();
            expect(typeof network).toBe('string');
        });
    });

    describe('HD Key Derivation', () => {
        const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

        it('should produce deterministic keys from same mnemonic', () => {
            const wallet1 = HDWallet.__createForTesting(TEST_MNEMONIC);
            const wallet2 = HDWallet.__createForTesting(TEST_MNEMONIC);

            const account1 = wallet1.getAccount(0, 0);
            const account2 = wallet2.getAccount(0, 0);

            expect(account1.privateKey).toBe(account2.privateKey);
            expect(account1.publicKey).toBe(account2.publicKey);
            expect(account1.address).toBe(account2.address);
            expect(account1.path).toBe(account2.path);
        });

        it('should produce different keys for different address indices', () => {
            const wallet = HDWallet.__createForTesting(TEST_MNEMONIC);

            const account0 = wallet.getAccount(0, 0);
            const account1 = wallet.getAccount(0, 1);

            expect(account0.privateKey).not.toBe(account1.privateKey);
            expect(account0.publicKey).not.toBe(account1.publicKey);
            expect(account0.address).not.toBe(account1.address);
        });

        it('should produce different keys for different account indices', () => {
            const wallet = HDWallet.__createForTesting(TEST_MNEMONIC);

            const account0 = wallet.getAccount(0, 0);
            const account1 = wallet.getAccount(1, 0);

            expect(account0.privateKey).not.toBe(account1.privateKey);
            expect(account0.publicKey).not.toBe(account1.publicKey);
            expect(account0.address).not.toBe(account1.address);
        });

        it('should produce valid key formats', () => {
            const wallet = HDWallet.__createForTesting(TEST_MNEMONIC);
            const account = wallet.getAccount(0, 0);

            // Private key: 32 bytes = 64 hex characters
            expect(account.privateKey.length).toBe(64);
            expect(/^[0-9a-f]{64}$/.test(account.privateKey)).toBe(true);

            // Public key: 33 bytes compressed = 66 hex characters
            expect(account.publicKey.length).toBe(66);
            expect(/^[0-9a-f]{66}$/.test(account.publicKey)).toBe(true);

            // Compressed public key starts with 02 or 03
            const prefix = account.publicKey.substring(0, 2);
            expect(prefix === '02' || prefix === '03').toBe(true);
        });

        it('should produce valid BIP-44 path format', () => {
            const wallet = HDWallet.__createForTesting(TEST_MNEMONIC);
            const account = wallet.getAccount(2, 5);

            // Path format: m/44'/19640701'/<account>'/0/<address>
            expect(account.path).toBe("m/44'/19640701'/2'/0/5");
        });

        it('should produce Streembit address starting with S', () => {
            const wallet = HDWallet.__createForTesting(TEST_MNEMONIC);
            const account = wallet.getAccount(0, 0);

            expect(account.address.startsWith('S')).toBe(true);
        });
    });
});
