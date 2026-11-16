
// Streembit HD Wallet
//
// The node's wallet: an HD wallet (BIP-39 + BIP-32 + BIP-44) whose keys, addresses, file format and
// metadata rules come from streembit-bc-sdk. This class adds what is specific to a node process:
// the wallet file under the data directory, the singleton session, and balances read from the
// node's own storage.
//
// BIP-44 Path: m/44'/19640701'/<account>'/0/<address>
//   - 19640701: Streembit coin type (unregistered)
//   - change is always 0 (no change addresses in account model)
//

import {
    generateMnemonic, validateMnemonic, normalizeMnemonic, seedFromMnemonic, deriveFromSeed,
    createWalletFile, openWalletFile, changeWalletPassword, validatePassword,
    trackedAccounts, knownAddressIndexes, addressSearchBound, withNextAddress, withAddressLabel, addressLabel
} from 'streembit-bc-sdk';
import type { WalletData, WalletMetadata } from 'streembit-bc-sdk';
import { getBalance, getAllBalances } from '../node/src/core/account/Account';
import { Network, DataDir } from '../node/src/common/services/config';
import { AssetId } from 'streembit-bc-types';
import { logger } from '../node/src/common/util/logger';
import { dec, type Dec } from '../node/src/common/services/decimal';
import {
    writeJsonToFile,
    readJsonFromFile,
    fileExists,
    ensureDir,
    deleteFile
} from '../node/src/common/services/filesrvc';
import * as path from 'path';

export class HDWallet {
    // Singleton instance
    private static instance: HDWallet | null = null;
    private static currentPassword: string | null = null;

    private readonly mnemonic: string;
    private readonly seed: Uint8Array;
    private walletPath?: string;  // Store the wallet file path
    private walletMetadata?: WalletMetadata;  // Cache metadata

    // Make constructor private to enforce singleton pattern
    private constructor(mnemonic?: string, passphrase: string = '') {
        if (mnemonic) {
            if (!validateMnemonic(mnemonic)) {
                throw new Error('Invalid mnemonic phrase');
            }
            // the canonical form, as the wallet file stores it
            this.mnemonic = normalizeMnemonic(mnemonic);
        } else {
            this.mnemonic = generateMnemonic(); // 12 words
        }

        this.seed = seedFromMnemonic(this.mnemonic, passphrase); // 64 bytes
    }

    /**
     * Initialize wallet singleton (load from file or create new)
     * @param password Password to decrypt the wallet
     * @param filepath Optional custom filepath (defaults to DataDir/wallet/wallet.json)
     * @param passphrase Optional BIP39 passphrase for seed generation
     * @returns HDWallet singleton instance
     */
    static async initialize(
        password: string,
        filepath?: string,
        passphrase: string = ''
    ): Promise<HDWallet> {
        // If already initialized, return existing instance
        if (HDWallet.instance && HDWallet.currentPassword) {
            logger.debug('Wallet already initialized, returning existing instance');
            return HDWallet.instance;
        }

        logger.debug('Initializing wallet singleton');

        // Load wallet from file
        const wallet = await HDWallet.loadFromFileInternal(password, filepath, passphrase);

        // Store instance and password
        HDWallet.instance = wallet;
        HDWallet.currentPassword = password;

        logger.debug('Wallet singleton initialized successfully');
        return wallet;
    }

    /**
     * Create a new wallet singleton
     * Used for wallet-create command
     * @param password Password to encrypt the wallet
     * @param mnemonic Optional mnemonic (if not provided, generates new one)
     * @param passphrase Optional BIP39 passphrase
     * @returns HDWallet singleton instance
     */
    static async createNew(
        password: string,
        mnemonic?: string,
        passphrase: string = ''
    ): Promise<HDWallet> {
        logger.debug('Creating new wallet singleton');

        const validation = validatePassword(password);
        if (!validation.isValid) {
            throw new Error(validation.error);
        }

        // Create new wallet instance
        const wallet = new HDWallet(mnemonic, passphrase);

        // Store instance and password
        HDWallet.instance = wallet;
        HDWallet.currentPassword = password;

        logger.info('New wallet singleton created successfully');
        return wallet;
    }

    /**
     * Get the current wallet singleton instance
     * @throws Error if wallet is not initialized
     * @returns HDWallet instance
     */
    static getInstance(): HDWallet {
        if (!HDWallet.instance) {
            throw new Error('Wallet not initialized. Call HDWallet.initialize() or HDWallet.createNew() first.');
        }
        return HDWallet.instance;
    }

    /**
     * Check if wallet is authenticated (instance exists with password)
     * @returns True if wallet is initialized and authenticated
     */
    static isAuthenticated(): boolean {
        return HDWallet.instance !== null && HDWallet.currentPassword !== null && HDWallet.currentPassword.length > 0;
    }

    /**
     * Get the stored password (for singleton operations)
     * @returns Password or null if not authenticated
     */
    static getPassword(): string | null {
        return HDWallet.currentPassword;
    }

    /**
     * Clear the wallet singleton session
     * Removes instance and password from memory
     */
    static clearSession(): void {
        logger.info('Clearing wallet session');
        HDWallet.instance = null;
        HDWallet.currentPassword = null;
    }

    getMnemonic(): string {
        return this.mnemonic;
    }

    getAccount(
        accountIndex: number = 0,
        addressIndex: number = 0
    ): {
        path: string;
        privateKey: string;   // hex
        publicKey: string;    // compressed hex
        address: string;      // Streembit address (Base58Check with 'S' prefix)
    } {
        try {
            return deriveFromSeed(this.seed, accountIndex, addressIndex);
        } catch (error) {
            logger.error('Failed to derive account', { accountIndex, addressIndex, error });
            throw error;
        }
    }

    /**
     * Get all balances for an account
     * @param accountIndex HD account index
     * @param addressIndex HD address index
     * @returns Map of asset to balance
     */
    async getAccountBalances(
        accountIndex: number,
        addressIndex: number
    ): Promise<Map<string, string>> {
        try {
            logger.debug('Fetching all balances for account', { accountIndex, addressIndex });

            const account = this.getAccount(accountIndex, addressIndex);
            const balances = await getAllBalances(account.address);

            logger.debug('Account balances retrieved', {
                address: account.address,
                numAssets: balances.size
            });

            return balances;
        } catch (error) {
            logger.error('Failed to fetch account balances', {
                accountIndex,
                addressIndex,
                error
            });
            throw error;
        }
    }

    /**
     * Check balance for specific asset
     * @param accountIndex HD account index
     * @param addressIndex HD address index
     * @param asset Asset to check (SBRIT)
     * @returns Balance as decimal string
     */
    async checkBalance(
        accountIndex: number,
        addressIndex: number,
        asset: 'SBRIT'
    ): Promise<string> {
        try {
            logger.debug('Checking balance for specific asset', {
                accountIndex,
                addressIndex,
                asset
            });

            const account = this.getAccount(accountIndex, addressIndex);
            const balance = await getBalance(account.address, asset as AssetId);

            logger.debug('Balance retrieved', {
                address: account.address,
                asset,
                balance
            });

            return balance;
        } catch (error) {
            logger.error('Failed to check balance', {
                accountIndex,
                addressIndex,
                asset,
                error
            });
            throw error;
        }
    }

    /**
     * List all known addresses tracked in wallet metadata
     * @returns Array of derived addresses with indices and optional labels
     */
    async listKnownAddresses(): Promise<Array<{
        accountIndex: number;
        addressIndex: number;
        address: string;
        path: string;
        label?: string;
    }>> {
        const metadata = await this.loadMetadata();

        const addresses: Array<{
            accountIndex: number;
            addressIndex: number;
            address: string;
            path: string;
            label?: string;
        }> = [];

        for (const { accountIndex, addressIndex } of knownAddressIndexes(metadata)) {
            const account = this.getAccount(accountIndex, addressIndex);
            addresses.push({
                accountIndex,
                addressIndex,
                address: account.address,
                path: account.path,
                label: addressLabel(metadata, account.address)
            });
        }

        return addresses;
    }

    /**
     * Aggregate balances across all known addresses
     * @returns Totals per asset and per-address breakdown
     */
    async aggregateBalances(): Promise<{
        totals: Map<string, string>;
        addresses: Array<{
            accountIndex: number;
            addressIndex: number;
            address: string;
            path: string;
            label?: string;
            balances: Map<string, string>;
        }>;
    }> {
        const knownAddresses = await this.listKnownAddresses();
        const totals = new Map<string, Dec>();
        const addressSummaries: Array<{
            accountIndex: number;
            addressIndex: number;
            address: string;
            path: string;
            label?: string;
            balances: Map<string, string>;
        }> = [];

        for (const entry of knownAddresses) {
            const balances = await getAllBalances(entry.address);
            addressSummaries.push({
                ...entry,
                balances
            });

            for (const [asset, balance] of balances) {
                try {
                    const current = totals.get(asset) ?? dec('0');
                    totals.set(asset, current.plus(balance));
                } catch (error) {
                    logger.error('Failed to aggregate balance', {
                        asset,
                        balance,
                        address: entry.address,
                        error
                    });
                }
            }
        }

        const totalsString = new Map<string, string>();
        totals.forEach((value, asset) => {
            totalsString.set(asset, value.toString());
        });

        return {
            totals: totalsString,
            addresses: addressSummaries
        };
    }

    /**
     * Discover accounts with balances
     * Scans HD addresses to find ones with non-zero balances
     * @param startIndex Starting address index
     * @param limit Maximum number of addresses to check
     * @returns Array of accounts with balances
     */
    async discoverAccounts(
        startIndex: number = 0,
        limit: number = 20
    ): Promise<Array<{
        index: number;
        address: string;
        balances: Map<string, string>;
    }>> {
        try {
            logger.debug('Starting account discovery', { startIndex, limit });

            const accounts = [];

            for (let i = startIndex; i < startIndex + limit; i++) {
                const account = this.getAccount(0, i); // Account 0, address index i
                const balances = await getAllBalances(account.address);

                // Only include if account has any balance
                if (balances.size > 0) {
                    logger.debug('Found account with balance', {
                        index: i,
                        address: account.address,
                        numAssets: balances.size
                    });

                    accounts.push({
                        index: i,
                        address: account.address,
                        balances: balances
                    });
                }
            }

            logger.debug('Account discovery completed', {
                startIndex,
                limit,
                foundAccounts: accounts.length
            });

            return accounts;
        } catch (error) {
            logger.error('Failed to discover accounts', {
                startIndex,
                limit,
                error
            });
            throw error;
        }
    }

    /**
     * Get current network from config
     * @returns Network name (devnet, testnet, or mainnet)
     */
    getNetwork(): 'devnet' | 'testnet' | 'mainnet' {
        try {
            return Network();
        } catch (error) {
            logger.error('Failed to get network configuration', { error });
            throw error;
        }
    }

    /**
     * Get default wallet file path
     * @returns Path to wallet.json in data directory
     */
    private static getDefaultWalletPath(): string {
        const dataDir = DataDir();
        const walletDir = path.join(dataDir, 'wallet');
        return path.join(walletDir, 'wallet.json');
    }

    /**
     * Save wallet to encrypted file
     * @param password Password to encrypt the wallet
     * @param filepath Optional custom filepath (defaults to DataDir/wallet/wallet.json)
     */
    async saveToFile(password: string, filepath?: string): Promise<void> {
        try {
            const walletPath = filepath || HDWallet.getDefaultWalletPath();
            const walletDir = path.dirname(walletPath);

            logger.debug('Saving wallet to file', { path: walletPath });

            // Ensure wallet directory exists
            await ensureDir(walletDir);

            // The SDK validates the password and the phrase and seals the file
            const walletData = await createWalletFile(this.mnemonic, password, { network: Network(), metadata: {} });

            // Write to file
            await writeJsonToFile(walletPath, walletData);

            // Store the path for future operations
            this.walletPath = walletPath;

            logger.info('Wallet saved successfully', { path: walletPath });
        } catch (error) {
            logger.debug('Failed to save wallet', { error });
            throw error;
        }
    }

    /**
     * Internal method to load wallet from encrypted file (does not set singleton)
     * @param password Password to decrypt the wallet
     * @param filepath Optional custom filepath (defaults to DataDir/wallet/wallet.json)
     * @param passphrase Optional BIP39 passphrase for seed generation
     * @returns HDWallet instance
     */
    private static async loadFromFileInternal(
        password: string,
        filepath?: string,
        passphrase: string = ''
    ): Promise<HDWallet> {
        const walletPath = filepath || HDWallet.getDefaultWalletPath();

        logger.debug('Loading wallet from file', { path: walletPath });

        // Read wallet file; the SDK checks the password policy, the version and the key derivation
        const walletData: WalletData = await readJsonFromFile(walletPath);
        const mnemonic = await openWalletFile(walletData, password);

        // Create wallet instance
        const wallet = new HDWallet(mnemonic, passphrase);

        // Set the wallet path for future operations
        wallet.setWalletPath(walletPath);

        logger.info('Wallet loaded successfully', {
            network: walletData.network,
            createdAt: walletData.createdAt
        });

        return wallet;
    }

    /**
     * Change the password used to encrypt the wallet file
     * @param currentPassword Existing password
     * @param newPassword New password
     * @param filepath Optional custom filepath
     */
    static async changePassword(
        currentPassword: string,
        newPassword: string,
        filepath?: string
    ): Promise<void> {
        const walletPath = filepath || HDWallet.getDefaultWalletPath();
        const walletData: WalletData = await readJsonFromFile(walletPath);

        let updated: WalletData;
        try {
            updated = await changeWalletPassword(walletData, currentPassword, newPassword);
        } catch (error) {
            if (error instanceof Error && error.message.includes('Decryption failed')) {
                logger.error('Failed to decrypt wallet with current password', { error });
                throw new Error('Invalid current password');
            }
            throw error;
        }

        await writeJsonToFile(walletPath, updated);

        logger.info('Wallet password changed successfully', { path: walletPath });
    }

    /**
     * Check if wallet file exists
     * @param filepath Optional custom filepath
     * @returns True if wallet file exists
     */
    static async exists(filepath?: string): Promise<boolean> {
        try {
            const walletPath = filepath || HDWallet.getDefaultWalletPath();
            return await fileExists(walletPath);
        } catch {
            return false;
        }
    }

    /**
     * Delete wallet file (use with caution!)
     * @param filepath Optional custom filepath
     */
    static async deleteWallet(filepath?: string): Promise<void> {
        try {
            const walletPath = filepath || HDWallet.getDefaultWalletPath();
            logger.warn('Deleting wallet file', { path: walletPath });
            await deleteFile(walletPath);
            logger.info('Wallet file deleted');
        } catch (error) {
            logger.error('Failed to delete wallet file', { error });
            throw error;
        }
    }

    /**
     * Export wallet data for backup (still encrypted)
     * @returns Encrypted wallet data as JSON string
     */
    async exportEncrypted(password: string): Promise<string> {
        try {
            const exportData = await createWalletFile(this.mnemonic, password, { network: Network() });
            return JSON.stringify(exportData, null, 2);
        } catch (error) {
            logger.error('Failed to export wallet', { error });
            throw error;
        }
    }

    /**
     * Import wallet from encrypted backup
     * @param encryptedData Encrypted wallet data as JSON string
     * @param password Password to decrypt
     * @param passphrase Optional BIP39 passphrase
     * @returns HDWallet instance
     */
    static async importEncrypted(
        encryptedData: string,
        password: string,
        passphrase: string = ''
    ): Promise<HDWallet> {
        try {
            const walletData: WalletData = JSON.parse(encryptedData);
            const mnemonic = await openWalletFile(walletData, password);
            return new HDWallet(mnemonic, passphrase);
        } catch (error) {
            logger.error('Failed to import wallet', { error });
            throw error;
        }
    }

    /**
     * Export mnemonic phrase (requires password verification)
     * This is a security-sensitive operation that returns the wallet's seed phrase
     * @param password Password to verify wallet ownership
     * @param filepath Optional custom filepath (defaults to loaded wallet path)
     * @returns Array of mnemonic words
     */
    async exportMnemonic(password: string, filepath?: string): Promise<string[]> {
        try {
            const walletPath = filepath || this.walletPath || HDWallet.getDefaultWalletPath();

            logger.warn('Exporting mnemonic phrase - handle with extreme care', { path: walletPath });

            // Read and decrypt wallet to verify password
            const walletData: WalletData = await readJsonFromFile(walletPath);
            const mnemonic = await openWalletFile(walletData, password);

            // Verify the decrypted mnemonic matches this wallet's mnemonic
            if (mnemonic !== this.mnemonic) {
                throw new Error('Password verification failed');
            }

            // Return mnemonic as array of words
            return this.mnemonic.split(' ');
        } catch (error) {
            logger.error('Failed to export mnemonic', { error });
            if (error instanceof Error && error.message.includes('Decryption failed')) {
                throw new Error('Invalid password');
            }
            throw error;
        }
    }

    /**
     * Load metadata from wallet file
     * @param filepath Optional custom filepath
     * @returns Wallet metadata
     */
    private async loadMetadata(filepath?: string): Promise<WalletMetadata> {
        try {
            const walletPath = filepath || this.walletPath || HDWallet.getDefaultWalletPath();
            const walletData: WalletData = await readJsonFromFile(walletPath);
            this.walletMetadata = walletData.metadata || {};
            return this.walletMetadata;
        } catch (error) {
            logger.error('Failed to load metadata', { error });
            // Return empty metadata if file doesn't exist or error
            return {};
        }
    }

    /**
     * Update metadata in wallet file while preserving encrypted data
     * @param metadata New metadata to save
     * @param filepath Optional custom filepath
     */
    private async updateMetadata(metadata: WalletMetadata, filepath?: string): Promise<void> {
        try {
            const walletPath = filepath || this.walletPath || HDWallet.getDefaultWalletPath();

            // Read current wallet data
            const walletData: WalletData = await readJsonFromFile(walletPath);

            // Update metadata
            walletData.metadata = metadata || {};
            this.walletMetadata = metadata || {};

            // Write back to file
            await writeJsonToFile(walletPath, walletData);

            logger.debug('Metadata updated successfully', { metadata });
        } catch (error) {
            logger.error('Failed to update metadata', { error });
            throw error;
        }
    }

    /**
     * Set or clear a label for a specific address
     * @param address Wallet address
     * @param label Optional label (omit or empty to remove)
     * @param accountIndex Optional account index to ensure metadata tracking
     * @param addressIndex Optional address index to ensure metadata tracking
     */
    async setAddressLabel(
        address: string,
        label?: string,
        accountIndex?: number,
        addressIndex?: number
    ): Promise<void> {
        const metadata = await this.loadMetadata();
        await this.updateMetadata(withAddressLabel(metadata, address, label, accountIndex, addressIndex));
    }

    /**
     * Get the next available address for an account
     * Automatically tracks the last used index to prevent address reuse
     * @param accountIndex HD account index (default: 0)
     * @param label Optional label for the address
     * @returns Object containing the new address, its index, and account details
     */
    async getNextAddress(
        accountIndex: number = 0,
        label?: string
    ): Promise<{
        address: string;
        index: number;
        path: string;
        accountIndex: number;
        label?: string;
    }> {
        try {
            logger.debug('Getting next address for account', { accountIndex, hasLabel: !!label });

            // Load current metadata and take the next index for this account
            const metadata = await this.loadMetadata();
            const next = withNextAddress(metadata, accountIndex);

            // Generate the address
            const account = this.getAccount(accountIndex, next.addressIndex);

            // Add label if provided
            const updatedMetadata = label ? withAddressLabel(next.metadata, account.address, label) : next.metadata;

            // Save updated metadata
            await this.updateMetadata(updatedMetadata);

            logger.info('New address generated', {
                accountIndex,
                addressIndex: next.addressIndex,
                address: account.address,
                label
            });

            const result: {
                address: string;
                index: number;
                path: string;
                accountIndex: number;
                label?: string;
            } = {
                address: account.address,
                index: next.addressIndex,
                path: account.path,
                accountIndex
            };

            if (label) {
                result.label = label;
            }

            return result;
        } catch (error) {
            logger.error('Failed to get next address', { accountIndex, error });
            throw error;
        }
    }

    /**
     * Get label for an address
     * @param address The address to get the label for
     * @returns The label or undefined if not set
     */
    async getAddressLabel(address: string): Promise<string | undefined> {
        try {
            const metadata = await this.loadMetadata();
            return addressLabel(metadata, address);
        } catch (error) {
            logger.error('Failed to get address label', { address, error });
            return undefined;
        }
    }

    /**
     * Get account details by address
     * Searches each tracked account up to its last tracked index plus the gap limit
     * @param targetAddress The address to search for
     * @returns Account details or null if not found
     */
    async getAccountByAddress(targetAddress: string): Promise<{
        path: string;
        privateKey: string;
        publicKey: string;
        address: string;
        accountIndex: number;
        addressIndex: number;
    } | null> {
        try {
            logger.debug('Searching for account by address', { targetAddress });

            const metadata = await this.loadMetadata();

            for (const accountIndex of trackedAccounts(metadata)) {
                const maxIndex = addressSearchBound(metadata, accountIndex);

                for (let addressIndex = 0; addressIndex <= maxIndex; addressIndex++) {
                    const account = this.getAccount(accountIndex, addressIndex);

                    if (account.address === targetAddress) {
                        logger.debug('Address found', {
                            accountIndex,
                            addressIndex,
                            path: account.path
                        });

                        return {
                            ...account,
                            accountIndex,
                            addressIndex
                        };
                    }
                }
            }

            logger.debug('Address not found in wallet', { targetAddress });
            return null;

        } catch (error) {
            logger.error('Failed to get account by address', { targetAddress, error });
            throw new Error(`Failed to get account by address for ${targetAddress} error: ${(error as Error).message}`);
        }
    }

    /**
     * Set the wallet file path (used after loading from file)
     * @param filepath The wallet file path
     */
    private setWalletPath(filepath: string): void {
        this.walletPath = filepath;
    }

    /**
     * Create a temporary wallet instance for testing purposes ONLY
     * This bypasses the singleton pattern and should NEVER be used in production
     * @internal
     */
    static __createForTesting(mnemonic?: string, passphrase: string = ''): HDWallet {
        return new HDWallet(mnemonic, passphrase);
    }
}
