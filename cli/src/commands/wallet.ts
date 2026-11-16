/**
 * Wallet CLI Commands
 *
 * Provides command-line interface for HD wallet operations:
 * - Create new wallet
 * - Restore from mnemonic
 * - Show addresses
 * - Check balances
 * - Send transactions
 */

import { CommandDef } from './index';
import { logger } from '../../../node/src/common/util/logger';
import { HDWallet } from '../../../wallet/Wallet';
import { parseArgs } from '../utils/args';
import {
    promptText,
    promptPassword,
    promptPasswordWithRequirements,
    promptConfirm
} from '../utils/input';
import { validatePassword } from 'streembit-bc-sdk';
import { printLine, printError, toErrorMessage } from '../utils/output';

// Input utilities are now imported from common module

/**
 * Create new wallet
 */
export const walletCreateCmd: CommandDef = {
    name: 'wallet-create',
    summary: 'Create a new HD wallet',
    usage: 'wallet-create',
    handler: async () => {
        try {
            // Check if wallet already exists
            if (await HDWallet.exists()) {
                if (!await promptConfirm('Wallet already exists. Overwrite?')) {
                    logger.info('Wallet creation cancelled');
                    return;
                }
                // Clear existing session if any
                HDWallet.clearSession();
            }

            // Get password with complexity requirements
            const password = await promptPasswordWithRequirements();

            // Create wallet singleton
            logger.info('Creating new wallet...');
            const wallet = await HDWallet.createNew(password);

            // Save to file
            await wallet.saveToFile(password);

            // Display mnemonic
            printLine('\n' + '='.repeat(60));
            printLine('IMPORTANT: Write down these words in order!');
            printLine('This is your wallet recovery phrase.');
            printLine('Keep it secret and safe!');
            printLine('='.repeat(60));
            printLine('\nMnemonic phrase:');
            printLine(wallet.getMnemonic());
            printLine('\n' + '='.repeat(60));

            // Show first address
            const account = wallet.getAccount(0, 0);
            logger.info('Wallet created successfully!');
            logger.info(`Your first address: ${account.address}`);

        } catch (error) {
            printError(`Failed to create wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Restore wallet from mnemonic
 */
export const walletRestoreCmd: CommandDef = {
    name: 'wallet-restore',
    summary: 'Restore wallet from mnemonic phrase',
    usage: 'wallet-restore',
    handler: async () => {
        try {
            // Check if wallet already exists
            if (await HDWallet.exists()) {
                const overwrite = await promptText('Wallet already exists. Overwrite? (yes/no): ');
                if (overwrite.toLowerCase() !== 'yes') {
                    logger.info('Wallet restoration cancelled');
                    return;
                }
            }

            // Get mnemonic
            const mnemonic = await promptText('Enter your mnemonic phrase: ');
            if (!mnemonic || mnemonic.split(' ').length < 12) {
                printError('Invalid mnemonic phrase');
                return;
            }

            // Get password with complexity requirements
            printLine('\nPassword requirements:');
            printLine('  - Minimum 12 characters');
            printLine('  - At least one lowercase letter (a-z)');
            printLine('  - At least one uppercase letter (A-Z)');
            printLine('  - At least one number (0-9)');
            printLine('  - At least one special character (!@#$%^&*() etc.)\n');

            let password: string = '';
            let passwordValid = false;

            // Loop until valid password is entered
            while (!passwordValid) {
                password = await promptPassword('Enter password for wallet: ');
                const validation = validatePassword(password);

                if (!validation.isValid) {
                    printError(validation.error || 'Invalid password');
                    printLine('Please try again.\n');
                    continue;
                }

                const confirmPassword = await promptPassword('Confirm password: ');
                if (password !== confirmPassword) {
                    printError('Passwords do not match');
                    printLine('Please try again.\n');
                    continue;
                }

                passwordValid = true;
            }

            // Clear existing session if any
            HDWallet.clearSession();

            // Restore wallet singleton
            logger.info('Restoring wallet...');
            const wallet = await HDWallet.createNew(password, mnemonic);

            // Save to file
            await wallet.saveToFile(password);

            // Show first address
            const account = wallet.getAccount(0, 0);
            logger.info('Wallet restored successfully!');
            logger.info(`Your first address: ${account.address}`);

        } catch (error) {
            printError(`Failed to restore wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Generate new address
 */
export const walletNewAddressCmd: CommandDef = {
    name: 'wallet-new-address',
    summary: 'Generate a new address in your wallet',
    usage: 'wallet-new-address [account_index] [--label <label>]',
    handler: async (args: string[]) => {
        try {
            // Check if wallet exists
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            // Parse arguments - support both positional and optional label
            let accountIndex = 0;
            let label: string | undefined;

            // Check if first arg is a number (account index) or starts with --label
            if (args.length > 0 && !args[0].startsWith('--')) {
                accountIndex = parseInt(args[0]) || 0;
                // Check for label in remaining args
                for (let i = 1; i < args.length; i++) {
                    if (args[i] === '--label' && args[i + 1]) {
                        label = args[i + 1];
                        break;
                    }
                }
            } else {
                // Check for label in all args
                for (let i = 0; i < args.length; i++) {
                    if (args[i] === '--label' && args[i + 1]) {
                        label = args[i + 1];
                        break;
                    }
                }
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();

            // Generate next address
            logger.info('Generating new address...');
            const result = await wallet.getNextAddress(accountIndex, label);

            // Display the new address
            printLine('\n' + '='.repeat(60));
            printLine('New address generated successfully!');
            printLine('='.repeat(60));
            printLine(`Address:  ${result.address}`);
            printLine(`Index:    ${result.index}`);
            printLine(`Path:     ${result.path}`);
            printLine(`Account:  ${result.accountIndex}`);
            if (result.label) {
                printLine(`Label:    ${result.label}`);
            }
            printLine('='.repeat(60));
            printLine('\nYou can now share this address to receive funds.');
            printLine('The private key is securely stored in your wallet.');

        } catch (error) {
            printError(`Failed to generate new address: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Show wallet addresses
 */
export const walletShowCmd: CommandDef = {
    name: 'wallet-show',
    summary: 'Show wallet addresses',
    usage: 'wallet-show [account_index] [address_count]',
    handler: async (args: string[]) => {
        try {
            // Check if wallet exists
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();

            // Parse arguments
            const accountIndex = parseInt(args[0] || '0');
            const addressCount = parseInt(args[1] || '10');

            printLine('\nWallet Addresses:');
            printLine('='.repeat(80));
            printLine(`Account ${accountIndex}:`);

            for (let i = 0; i < addressCount; i++) {
                const account = wallet.getAccount(accountIndex, i);
                printLine(`[${i}]Address: ${account.address}`);                
                printLine(`      Public key: ${account.publicKey}`);
                printLine(`      Private key: ${account.privateKey}`);
                printLine(`      Path: ${account.path}`);
            }

            printLine('='.repeat(80));

        } catch (error) {
            printError(`Failed to show addresses: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Check wallet balances
 */
export const walletBalanceCmd: CommandDef = {
    name: 'wallet-balance',
    summary: 'Check wallet balances',
    usage: 'wallet-balance [account_index] [address_index] [--all]',
    handler: async (args: string[]) => {
        try {
            // Check if wallet exists
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            const { positional, options } = parseArgs(args);

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();

            if (options.has('all')) {
                const summary = await wallet.aggregateBalances();

                printLine('\nAggregate Balances:');
                printLine('='.repeat(40));
                if (summary.totals.size === 0) {
                    printLine('No balances found');
                } else {
                    for (const [asset, amount] of summary.totals) {
                        printLine(`${asset}: ${amount}`);
                    }
                }
                printLine('='.repeat(40));

                if (summary.addresses.length > 0) {
                    printLine('\nAddress Breakdown:');
                    printLine('='.repeat(80));
                    for (const entry of summary.addresses) {
                        const labelText = entry.label ? ` (${entry.label})` : '';
                        printLine(`Account ${entry.accountIndex} / Index ${entry.addressIndex}: ${entry.address}${labelText}`);
                        printLine(`  Path: ${entry.path}`);
                        if (entry.balances.size === 0) {
                            printLine('  No balances');
                        } else {
                            for (const [asset, amount] of entry.balances) {
                                printLine(`  ${asset}: ${amount}`);
                            }
                        }
                        printLine('-'.repeat(80));
                    }
                }

                return;
            }

            const accountIndex = parseInt(positional[0] || '0');
            const addressIndex = parseInt(positional[1] || '0');

            const account = wallet.getAccount(accountIndex, addressIndex);
            logger.info(`Checking balance for: ${account.address}`);

            const balances = await wallet.getAccountBalances(accountIndex, addressIndex);

            printLine('\nBalances:');
            printLine('='.repeat(40));

            if (balances.size === 0) {
                printLine('No balances found');
            } else {
                for (const [asset, balance] of balances) {
                    printLine(`${asset}: ${balance}`);
                }
            }

            printLine('='.repeat(40));

        } catch (error) {
            printError(`Failed to check balance: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * List known wallet addresses with optional labels
 */
export const walletAddressesCmd: CommandDef = {
    name: 'wallet-addresses',
    summary: 'List tracked wallet addresses and labels',
    usage: 'wallet-addresses',
    handler: async () => {
        try {
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();
            const addresses = await wallet.listKnownAddresses();

            if (addresses.length === 0) {
                printLine('No addresses have been generated yet.');
                return;
            }

            printLine('\nTracked Addresses:');
            printLine('='.repeat(100));
            printLine('Acct  Idx  Address                                    Label               Path');
            printLine('-'.repeat(100));

            for (const entry of addresses) {
                const labelText = entry.label ?? '-';
                printLine(
                    `${entry.accountIndex.toString().padStart(4)}  ${entry.addressIndex
                        .toString()
                        .padStart(3)}  ${entry.address.padEnd(42)}  ${labelText.padEnd(18)}  ${entry.path}`
                );
            }

            printLine('='.repeat(100));
        } catch (error) {
            printError(`Failed to list addresses: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Set or update a label for a specific address index
 */
export const walletLabelSetCmd: CommandDef = {
    name: 'wallet-label-set',
    summary: 'Assign a label to a derived address',
    usage: 'wallet-label-set <account_index> <address_index> <label>',
    handler: async (args: string[]) => {
        try {
            if (args.length < 3) {
                printError('Usage: wallet-label-set <account_index> <address_index> <label>');
                return;
            }

            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            const accountIndex = parseInt(args[0]);
            const addressIndex = parseInt(args[1]);
            const label = args.slice(2).join(' ').trim();

            if (Number.isNaN(accountIndex) || Number.isNaN(addressIndex)) {
                printError('Account index and address index must be numbers');
                return;
            }

            if (!label) {
                printError('Label cannot be empty');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();
            const account = wallet.getAccount(accountIndex, addressIndex);

            await wallet.setAddressLabel(account.address, label, accountIndex, addressIndex);

            logger.info('Label updated', {
                accountIndex,
                addressIndex,
                address: account.address,
                label
            });
        } catch (error) {
            printError(`Failed to update label: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Clear label for a specific address
 */
export const walletLabelClearCmd: CommandDef = {
    name: 'wallet-label-clear',
    summary: 'Remove the label from an address',
    usage: 'wallet-label-clear <account_index> <address_index>',
    handler: async (args: string[]) => {
        try {
            if (args.length < 2) {
                printError('Usage: wallet-label-clear <account_index> <address_index>');
                return;
            }

            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            const accountIndex = parseInt(args[0]);
            const addressIndex = parseInt(args[1]);

            if (Number.isNaN(accountIndex) || Number.isNaN(addressIndex)) {
                printError('Account index and address index must be numbers');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();
            const account = wallet.getAccount(accountIndex, addressIndex);

            await wallet.setAddressLabel(account.address, undefined, accountIndex, addressIndex);

            logger.info('Label cleared', {
                accountIndex,
                addressIndex,
                address: account.address
            });
        } catch (error) {
            printError(`Failed to clear label: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Send transaction
 */
export const walletSendCmd: CommandDef = {
    name: 'wallet-send',
    summary: 'Send a transaction from wallet',
    usage: 'wallet-send <to_address> <amount> <asset> [account_index] [address_index]',
    handler: async (args: string[]) => {
        try {

            // APPNOTE: TODO, refector it to use the generic pattern of SendTX instead of a bespoke wallet send tx function
            
            // Validate arguments
            if (args.length < 3) {
                printError('Usage: wallet-send <to_address> <amount> <asset> [account_index] [address_index]');
                return;
            }

            /*
            const toAddress = args[0];
            const amount = args[1];
            const asset = args[2].toUpperCase() as 'SBRIT';

            if (asset !== 'SBRIT') {
                printError('Asset must be SBRIT');
                return;
            }

            const accountIndex = parseInt(args[3] || '0');
            const addressIndex = parseInt(args[4] || '0');

            // Check if wallet exists
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();

            // Get account info
            const account = wallet.getAccount(accountIndex, addressIndex);
            logger.info(`Sending from: ${account.address}`);
            logger.info(`Sending to: ${toAddress}`);
            logger.info(`Amount: ${amount} ${asset}`);

            // Check balance
            const balance = await wallet.checkBalance(accountIndex, addressIndex, asset);
            logger.info(`Current balance: ${balance} ${asset}`);

            // Confirm transaction
            if (!await promptConfirm('Confirm transaction?')) {
                logger.info('Transaction cancelled');
                return;
            }

            // Create and send transaction
            logger.info('Creating transaction...');
            const tx = await wallet.createTransferTx(
                accountIndex,
                addressIndex,
                toAddress,
                amount,
                asset
            );

            // TODO: Broadcast transaction to network when mempool is ready
            logger.info('Transaction created successfully!');
            logger.info(`Transaction details:`, {
                from: tx.from,
                to: tx.to,
                amount: tx.amount,
                asset: tx.asset,
                sequence: tx.sequence
            });

            logger.warn('Note: Transaction broadcasting not yet implemented in Phase 1');
            */

        } catch (error) {
            printError(`Failed to send transaction: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Discover accounts with balances
 */
export const walletDiscoverCmd: CommandDef = {
    name: 'wallet-discover',
    summary: 'Discover wallet accounts with balances',
    usage: 'wallet-discover [max_addresses]',
    handler: async (args: string[]) => {
        try {
            // Check if wallet exists
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();

            // Parse arguments
            const maxAddresses = parseInt(args[0] || '20');

            logger.info(`Discovering accounts (checking first ${maxAddresses} addresses)...`);

            // Discover accounts
            const accounts = await wallet.discoverAccounts(0, maxAddresses);

            if (accounts.length === 0) {
                logger.info('No accounts with balances found');
            } else {
                printLine('\nDiscovered Accounts:');
                printLine('='.repeat(80));

                for (const account of accounts) {
                    printLine(`\nAddress [${account.index}]: ${account.address}`);
                    for (const [asset, balance] of account.balances) {
                        printLine(`  ${asset}: ${balance}`);
                    }
                }

                printLine('='.repeat(80));
                logger.info(`Found ${accounts.length} account(s) with balances`);
            }

        } catch (error) {
            printError(`Failed to discover accounts: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Export encrypted wallet backup
 */
export const walletExportCmd: CommandDef = {
    name: 'wallet-export',
    summary: 'Export encrypted wallet backup',
    usage: 'wallet-export',
    handler: async () => {
        try {
            // Check if wallet exists
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            // Get wallet instance
            const wallet = HDWallet.getInstance();
            const password = HDWallet.getPassword()!;

            // Export encrypted backup
            const backup = await wallet.exportEncrypted(password);

            printLine('\nEncrypted Wallet Backup:');
            printLine('='.repeat(80));
            printLine(backup);
            printLine('='.repeat(80));
            printLine('\nSave this backup in a safe place!');
            printLine('You can restore it using wallet-import command.');

        } catch (error) {
            printError(`Failed to export wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Import encrypted wallet backup
 */
export const walletImportCmd: CommandDef = {
    name: 'wallet-import',
    summary: 'Import wallet from encrypted backup',
    usage: 'wallet-import',
    handler: async () => {
        try {
            // Check if wallet already exists
            if (await HDWallet.exists()) {
                const overwrite = await promptText('Wallet already exists. Overwrite? (yes/no): ');
                if (overwrite.toLowerCase() !== 'yes') {
                    printLine('Wallet import cancelled.');
                    return;
                }
            }

            // Get the encrypted backup
            printLine('Enter the encrypted wallet backup (paste the entire JSON string):');
            const backup = await promptText('');

            // Validate JSON format
            try {
                JSON.parse(backup);
            } catch {
                printError('Invalid backup format. Must be valid JSON.');
                return;
            }

            // Get password
            const password = await promptPassword('Enter the backup password: ');

            // Clear existing session if any
            HDWallet.clearSession();

            // Import wallet (creates temporary instance, not singleton yet)
            logger.info('Importing wallet from backup...');
            const tempWallet = await HDWallet.importEncrypted(backup, password);

            // Get new password with complexity requirements
            printLine('\nPassword requirements for new local wallet:');
            printLine('  - Minimum 12 characters');
            printLine('  - At least one lowercase letter (a-z)');
            printLine('  - At least one uppercase letter (A-Z)');
            printLine('  - At least one number (0-9)');
            printLine('  - At least one special character (!@#$%^&*() etc.)\n');

            let newPassword: string = '';
            let passwordValid = false;

            // Loop until valid password is entered
            while (!passwordValid) {
                newPassword = await promptPassword('Enter new password for local wallet: ');
                const validation = validatePassword(newPassword);

                if (!validation.isValid) {
                    printError(validation.error || 'Invalid password');
                    printLine('Please try again.\n');
                    continue;
                }

                const confirmPassword = await promptPassword('Confirm new password: ');
                if (newPassword !== confirmPassword) {
                    printError('Passwords do not match');
                    printLine('Please try again.\n');
                    continue;
                }

                passwordValid = true;
            }

            // Save to file (temp wallet)
            await tempWallet.saveToFile(newPassword);

            // Now initialize the singleton with the new password
            await HDWallet.initialize(newPassword);

            // Get singleton instance
            const wallet = HDWallet.getInstance();

            // Show first address
            const account = wallet.getAccount(0, 0);
            logger.info('Wallet imported successfully!');
            logger.info(`Your first address: ${account.address}`);

        } catch (error) {
            printError(`Failed to import wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Change wallet encryption password
 */
export const walletChangePasswordCmd: CommandDef = {
    name: 'wallet-change-password',
    summary: 'Change the local wallet password',
    usage: 'wallet-change-password',
    handler: async () => {
        try {
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            const currentPassword = await promptPassword('Enter current wallet password: ');
            const newPassword = await promptPasswordWithRequirements('Confirm new password: ');

            await HDWallet.changePassword(currentPassword, newPassword);

            printLine('Wallet password changed successfully.');
        } catch (error) {
            if (error instanceof Error && error.message === 'Invalid current password') {
                printError('Current password is incorrect.');
            } else {
                printError(`Failed to change wallet password: ${toErrorMessage(error)}`);
            }
        }
    }
};

/**
 * Export wallet mnemonic phrase command
 * WARNING: This displays sensitive information that can be used to restore the wallet
 */
export const walletMnemonicCmd: CommandDef = {
    name: 'wallet-mnemonic',
    summary: 'Export wallet mnemonic phrase (backup seed words)',
    usage: 'wallet-mnemonic [--wallet-path <path>]',
    handler: async (args: string[]) => {
        try {
            // Parse arguments
            const params = parseArgs(args);
            const walletPath = params.options.get('wallet-path');

            // Check if wallet exists
            if (!await HDWallet.exists(walletPath)) {
                printError('No wallet found. Create one first with wallet-create');
                return;
            }

            // Show warning
            printLine('\n' + '='.repeat(70));
            printLine('WARNING: MNEMONIC PHRASE EXPORT');
            printLine('='.repeat(70));
            printLine('This will display your wallet\'s recovery seed phrase.');
            printLine('Anyone with these words can restore your wallet and access your funds.');
            printLine('\nSecurity recommendations:');
            printLine('  - Make sure no one is looking at your screen');
            printLine('  - Never share these words with anyone');
            printLine('  - Never enter them on any website');
            printLine('  - Write them down on paper and store securely');
            printLine('  - Consider using a fireproof safe or safety deposit box');
            printLine('='.repeat(70) + '\n');

            // Confirm user wants to proceed
            const confirm = await promptText('Type "I UNDERSTAND" to continue: ');
            if (confirm !== 'I UNDERSTAND') {
                printLine('Export cancelled.');
                return;
            }

            // Check if already authenticated
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password, walletPath);
            }

            // Get wallet instance and password
            logger.info('Verifying password and loading wallet...');
            const wallet = HDWallet.getInstance();
            const password = HDWallet.getPassword()!;

            // Export mnemonic
            const mnemonicWords = await wallet.exportMnemonic(password, walletPath);

            // Display mnemonic with formatting
            printLine('\n' + '='.repeat(70));
            printLine(`YOUR WALLET RECOVERY PHRASE (${mnemonicWords.length} WORDS)`);
            printLine('='.repeat(70));
            printLine('\nWrite down these words in order:\n');

            // Display words in a grid format (4 rows x 6 columns)
            for (let i = 0; i < mnemonicWords.length; i += 6) {
                const row = mnemonicWords.slice(i, i + 6);
                const formattedRow = row.map((word, idx) => {
                    const num = (i + idx + 1).toString().padStart(2, ' ');
                    return `${num}. ${word.padEnd(10)}`;
                }).join('  ');
                printLine(formattedRow);
            }

            printLine('\n' + '='.repeat(70));
            printLine('IMPORTANT REMINDERS:');
            printLine('  - Keep these words safe and private');
            printLine('  - Never store them digitally (no photos, no cloud storage)');
            printLine('  - These words are the ONLY way to recover your wallet');
            printLine('  - Test your backup by restoring in a separate location');
            printLine('='.repeat(70) + '\n');

        } catch (error) {
                if (error instanceof Error && error.message.includes('Invalid password')) {
                    printError('Invalid password. Access denied.');
                } else {
                    printError(`Failed to export mnemonic: ${toErrorMessage(error)}`);
                }
        }
    }
};

