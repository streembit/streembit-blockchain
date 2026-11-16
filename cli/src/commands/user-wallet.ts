/**
 * User Wallet CLI Commands
 *
 * Standalone wallet for end-users (wallet.ts): no node, no database, no identity. The wallet file and the
 * keys are local; everything about the chain comes from an Accountable Node's public HTTP API through the
 * SDK's client (NODE_URL). Sending builds and signs the transfer here with the SDK and submits it to the
 * node, which attests it and puts it in the mempool. Command names follow the Bitcoin CLI where one exists.
 */

import { CommandDef } from './index';
import { HDWallet } from '../../../wallet/Wallet';
import { validatePassword, validateAddress, validateAmount, buildTransferTx, signTransaction, SoftwareSigner, txToString } from 'streembit-bc-sdk';
import { apiBaseUrl, fetchStatus, fetchAccount, fetchTransactions, submitTransaction, ApiError } from 'streembit-bc-sdk/api';
import type { TransactionRecord } from 'streembit-bc-sdk/api';
import { AssetId, SBRIT_FEE_AMOUNT } from 'streembit-bc-types';
import { dec } from '../../../node/src/common/services/decimal';
import { parseArgs } from '../utils/args';
import { promptText, promptPassword, promptPasswordWithRequirements, promptConfirm } from '../utils/input';
import { printLine, printError, toErrorMessage } from '../utils/output';

/** The node's error answer as the user should read it: the message, with the code for reference. */
function describeApiError(error: unknown): string {
    if (error instanceof ApiError) {
        return error.code ? `${error.message} [${error.code}]` : error.message;
    }
    return toErrorMessage(error);
}

/** Unlock the wallet kept in the data directory, asking for the password when the session is not open. */
async function openWallet(): Promise<HDWallet | null> {
    if (!await HDWallet.exists()) {
        printError('No wallet found. Use wallet-create or wallet-restore first.');
        return null;
    }
    if (!HDWallet.isAuthenticated()) {
        const password = await promptPassword('Enter wallet password: ');
        await HDWallet.initialize(password);
    }
    return HDWallet.getInstance();
}

export const userWalletCreateCmd: CommandDef = {
    name: 'wallet-create',
    summary: 'Create a new HD wallet',
    usage: 'wallet-create',
    handler: async () => {
        try {
            if (await HDWallet.exists()) {
                if (!await promptConfirm('Wallet already exists. Overwrite?')) {
                    printLine('Wallet creation cancelled');
                    return;
                }
                HDWallet.clearSession();
            }

            const password = await promptPasswordWithRequirements();

            printLine('Creating new wallet...');
            const wallet = await HDWallet.createNew(password);
            await wallet.saveToFile(password);

            printLine('\n' + '='.repeat(60));
            printLine('IMPORTANT: Write down these words in order!');
            printLine('This is your wallet recovery phrase.');
            printLine('Keep it secret and safe!');
            printLine('='.repeat(60));
            printLine('\nMnemonic phrase:');
            printLine(wallet.getMnemonic());
            printLine('\n' + '='.repeat(60));

            const account = wallet.getAccount(0, 0);
            printLine('\nWallet created successfully!');
            printLine(`Your first address: ${account.address}`);

        } catch (error) {
            printError(`Failed to create wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Restore wallet from mnemonic
 */
export const userWalletRestoreCmd: CommandDef = {
    name: 'wallet-restore',
    summary: 'Restore wallet from mnemonic phrase',
    usage: 'wallet-restore',
    handler: async () => {
        try {
            if (await HDWallet.exists()) {
                const overwrite = await promptText('Wallet already exists. Overwrite? (yes/no): ');
                if (overwrite.toLowerCase() !== 'yes') {
                    printLine('Wallet restoration cancelled');
                    return;
                }
            }

            const mnemonic = await promptText('Enter your mnemonic phrase: ');
            if (!mnemonic || mnemonic.split(' ').length < 12) {
                printError('Invalid mnemonic phrase');
                return;
            }

            printLine('\nPassword requirements:');
            printLine('  - Minimum 12 characters');
            printLine('  - At least one lowercase letter (a-z)');
            printLine('  - At least one uppercase letter (A-Z)');
            printLine('  - At least one number (0-9)');
            printLine('  - At least one special character (!@#$%^&*() etc.)\n');

            let password: string = '';
            let passwordValid = false;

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

            HDWallet.clearSession();

            printLine('Restoring wallet...');
            const wallet = await HDWallet.createNew(password, mnemonic);
            await wallet.saveToFile(password);

            const account = wallet.getAccount(0, 0);
            printLine('Wallet restored successfully!');
            printLine(`Your first address: ${account.address}`);

        } catch (error) {
            printError(`Failed to restore wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Show wallet addresses
 */
export const userWalletShowCmd: CommandDef = {
    name: 'wallet-show',
    summary: 'Show wallet addresses',
    usage: 'wallet-show [account_index] [address_count]',
    handler: async (args: string[]) => {
        try {
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            const wallet = HDWallet.getInstance();
            const accountIndex = parseInt(args[0] || '0');
            const addressCount = parseInt(args[1] || '5');

            printLine('\nWallet Addresses:');
            printLine('='.repeat(80));
            printLine(`Account ${accountIndex}:`);

            for (let i = 0; i < addressCount; i++) {
                const account = wallet.getAccount(accountIndex, i);
                printLine(`[${i}] Address: ${account.address}`);
                printLine(`    Path: ${account.path}`);
            }

            printLine('='.repeat(80));

        } catch (error) {
            printError(`Failed to show addresses: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Check wallet balances via HTTP API
 */
/**
 * Check the SBRIT balance and the sequence of a wallet address through the node API
 */
export const userWalletBalanceCmd: CommandDef = {
    name: 'wallet-balance',
    summary: 'Check wallet balance',
    usage: 'wallet-balance [account_index] [address_index]',
    handler: async (args: string[]) => {
        try {
            const wallet = await openWallet();
            if (!wallet) return;

            const accountIndex = parseInt(args[0] || '0');
            const addressIndex = parseInt(args[1] || '0');
            const account = wallet.getAccount(accountIndex, addressIndex);

            const info = await fetchAccount(account.address);

            printLine(`\nAddress:  ${info.address}`);
            printLine(`Balance:  ${info.balance} ${AssetId.SBRIT}`);
            printLine(`Sequence: ${info.sequence}`);

        } catch (error) {
            printError(`Failed to check balance: ${describeApiError(error)}`);
        }
    }
};

export const userWalletAddressesCmd: CommandDef = {
    name: 'wallet-addresses',
    summary: 'List tracked wallet addresses',
    usage: 'wallet-addresses',
    handler: async () => {
        try {
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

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
 * Generate new address
 */
export const userWalletNewAddressCmd: CommandDef = {
    name: 'wallet-new-address',
    summary: 'Generate a new address in your wallet',
    usage: 'wallet-new-address [account_index] [--label <label>]',
    handler: async (args: string[]) => {
        try {
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            let accountIndex = 0;
            let label: string | undefined;

            if (args.length > 0 && !args[0].startsWith('--')) {
                accountIndex = parseInt(args[0]) || 0;
                for (let i = 1; i < args.length; i++) {
                    if (args[i] === '--label' && args[i + 1]) {
                        label = args[i + 1];
                        break;
                    }
                }
            } else {
                for (let i = 0; i < args.length; i++) {
                    if (args[i] === '--label' && args[i + 1]) {
                        label = args[i + 1];
                        break;
                    }
                }
            }

            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            const wallet = HDWallet.getInstance();

            printLine('Generating new address...');
            const result = await wallet.getNextAddress(accountIndex, label);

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

        } catch (error) {
            printError(`Failed to generate new address: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Send SBRIT from a wallet address: the same form as the node CLI's sendtoaddress. The sender must be an
 * address of this wallet; its key is derived for the signature and disposed with the signer.
 */
export const userSendToAddressCmd: CommandDef = {
    name: 'sendtoaddress',
    summary: 'Send money to an address.',
    usage: 'sendtoaddress <from> <to> <asset> <amount>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length < 4) {
                printError('Usage: sendtoaddress <from> <to> <asset> <amount>');
                return;
            }
            const [from, to, assetArg, amount] = positional;
            const asset = assetArg.toUpperCase();

            if (!validateAddress(from)) {
                printError(`Invalid from address: ${from}`);
                return;
            }
            if (!validateAddress(to)) {
                printError(`Invalid to address: ${to}`);
                return;
            }
            if (asset !== AssetId.SBRIT) {
                printError(`Asset must be ${AssetId.SBRIT}`);
                return;
            }
            if (!validateAmount(amount)) {
                printError('Amount must be a positive number with up to 8 decimal places');
                return;
            }

            const wallet = await openWallet();
            if (!wallet) return;

            const sender = await wallet.getAccountByAddress(from);
            if (!sender) {
                printError(`Address ${from} is not in this wallet. Use wallet-addresses to list the wallet addresses.`);
                return;
            }

            const chain = await fetchStatus();
            const info = await fetchAccount(from);
            const required = dec(amount).plus(SBRIT_FEE_AMOUNT).toString();
            if (dec(info.balance).lt(required)) {
                printError(`Balance ${info.balance} ${AssetId.SBRIT} is below the amount plus fee of ${required} ${AssetId.SBRIT}`);
                return;
            }

            printLine('\nTransaction review:');
            printLine('='.repeat(60));
            printLine(`From:     ${from}`);
            printLine(`To:       ${to}`);
            printLine(`Amount:   ${amount} ${AssetId.SBRIT}`);
            printLine(`Fee:      ${SBRIT_FEE_AMOUNT} ${AssetId.SBRIT}`);
            printLine(`Sequence: ${info.sequence + 1}`);
            printLine(`Network:  ${chain.network}, chain ${chain.chainId}`);
            printLine('='.repeat(60));
            if (!await promptConfirm('Sign and send this transaction?')) {
                printLine('Transaction cancelled');
                return;
            }

            const tx = buildTransferTx({ chainId: chain.chainId, version: chain.version, from, to, amount, asset: AssetId.SBRIT, sequence: info.sequence + 1 });
            const signer = new SoftwareSigner(sender.privateKey);
            try {
                await signTransaction(tx, [signer]);
            } finally {
                signer.dispose();
            }

            const result = await submitTransaction(txToString(tx));
            printLine(`\nTransaction ${result.status === 'pending' ? 'accepted, still being processed by the node' : 'included in a block'}`);
            printLine(`Transaction ID: ${result.txid}`);

        } catch (error) {
            printError(`Failed to send: ${describeApiError(error)}`);
        }
    }
};

function formatRow(tx: TransactionRecord, own: string): string {
    const sent = tx.from === own;
    const direction = tx.method ? `call ${tx.method}` : sent ? 'sent' : 'received';
    const counterparty = sent ? tx.to : tx.from;
    const time = tx.timestamp ? new Date(tx.timestamp).toISOString().replace('T', ' ').slice(0, 19) : '';
    return `${time.padEnd(19)}  ${direction.padEnd(14)} ${counterparty.padEnd(36)} ${tx.amount.padStart(14)}  ${tx.txid}`;
}

/**
 * List the most recent transactions of a wallet address, newest first
 */
export const userListTransactionsCmd: CommandDef = {
    name: 'listtransactions',
    summary: 'List the most recent transactions of a wallet address',
    usage: 'listtransactions [account_index] [address_index] [--count <n>]',
    handler: async (args: string[]) => {
        try {
            const { positional, options } = parseArgs(args);
            const count = options.has('count') ? parseInt(options.get('count') as string) : 20;
            if (!Number.isInteger(count) || count < 1) {
                printError('--count must be a positive integer');
                return;
            }

            const wallet = await openWallet();
            if (!wallet) return;

            const accountIndex = parseInt(positional[0] || '0');
            const addressIndex = parseInt(positional[1] || '0');
            const account = wallet.getAccount(accountIndex, addressIndex);

            const transactions = await fetchTransactions(account.address, count);
            if (transactions.length === 0) {
                printLine(`No transactions for ${account.address}`);
                return;
            }

            printLine(`\nTransactions of ${account.address}, newest first:`);
            printLine('='.repeat(140));
            printLine(`${'Time (UTC)'.padEnd(19)}  ${'Direction'.padEnd(14)} ${'Counterparty'.padEnd(36)} ${'Amount'.padStart(14)}  Transaction ID`);
            printLine('-'.repeat(140));
            for (const tx of transactions) {
                printLine(formatRow(tx, account.address));
            }
            printLine('='.repeat(140));

        } catch (error) {
            printError(`Failed to list transactions: ${describeApiError(error)}`);
        }
    }
};

/**
 * Chain information from the node this wallet talks to
 */
export const userGetChainInfoCmd: CommandDef = {
    name: 'getchaininfo',
    summary: 'Show the node and chain this wallet is connected to',
    usage: 'getchaininfo',
    handler: async () => {
        try {
            const status = await fetchStatus();
            printLine('\n=== Chain Information ===');
            printLine(`Node URL:     ${apiBaseUrl()}`);
            printLine(`Network:      ${status.network}`);
            printLine(`Chain ID:     ${status.chainId}`);
            printLine(`Version:      ${status.version}`);
            printLine(`Block count:  ${status.height}`);
            printLine('');
            printLine('To use another node, set NODE_URL before starting the wallet, e.g. NODE_URL=https://api.sbrit.org');
        } catch (error) {
            printError(`getchaininfo failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * Balance and sequence of any address through the node API: the node CLI's addressbalance without the
 * --asset option, since the account route answers SBRIT
 */
export const userAddressBalanceCmd: CommandDef = {
    name: 'addressbalance',
    summary: 'Display address balance',
    usage: 'addressbalance <address>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length === 0) {
                printError('Usage: addressbalance <address>');
                return;
            }
            const address = positional[0];
            if (!validateAddress(address)) {
                printError('Invalid Streembit address format.');
                return;
            }

            const info = await fetchAccount(address);
            printLine(`Address: ${info.address}`);
            printLine(`Balance (${AssetId.SBRIT}): ${info.balance}`);
            printLine(`Sequence: ${info.sequence}`);
        } catch (error) {
            printError(`addressbalance failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * The chain height of the node this wallet talks to
 */
export const userGetBlockCountCmd: CommandDef = {
    name: 'getblockcount',
    summary: 'Get the total number of blocks in the blockchain',
    usage: 'getblockcount',
    handler: async () => {
        try {
            const status = await fetchStatus();
            printLine(`Block count: ${status.height}`);
        } catch (error) {
            printError(`getblockcount failed: ${describeApiError(error)}`);
        }
    }
};
