import { CommandDef } from './index';
import { parseArgs } from '../utils/args';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { logger } from '../../../node/src/common/util/logger';
import { validateAddress, isContractAddress } from 'streembit-bc-sdk';
import { configureReadApi, fetchTransactions } from 'streembit-bc-sdk/api';
import { getAccountMeta, getAllBalances, accountExists } from '../../../node/src/core/account/Account';
import { getPeers } from '../../../node/src/common/services/registry';
import { AssetId, NSkey } from 'streembit-bc-types';
import * as Store from '../../../node/src/storage';


function normalizeTokens(args: string[]): string[] {
    const tokens: string[] = [];
    for (const token of args) {
        if (token.startsWith('--') && token.includes('=')) {
            const [flag, value] = token.split('=');
            tokens.push(flag);
            if (value) {
                tokens.push(value);
            }
        } else {
            tokens.push(token);
        }
    }
    return tokens;
}

function formatBalance(value: string | undefined): string {
    return value ?? '0';
}

export const geContractBalanceCommand: CommandDef = {
    name: 'contractbalance',
    summary: 'Display contract account balances and metadata',
    usage: 'contractbalance <contractAddress> [--asset <ASSET>] [--encumbered]',
    handler: async (args: string[]) => {
        try {
            const tokens = normalizeTokens(args);
            const { positional, options } = parseArgs(tokens);

            if (positional.length === 0) {
                printError('Usage: contractbalance <contractAddress> [--asset <ASSET>] [--encumbered]');
                return;
            }

            const address = positional[0];

            if (!validateAddress(address)) {
                printError('Invalid Streembit address format.');
                return;
            }

            if (!isContractAddress(address)) {
                printError('Address is not a contract address (must start with C).');
                return;
            }

            const assetOpt = options.get('asset');
            if (assetOpt === 'true') {
                printError('Flag --asset requires a value, e.g. --asset SBRIT');
                return;
            }

            const normalizedAsset = (assetOpt ? assetOpt.toUpperCase() : AssetId.SBRIT) as string;
            if (!Object.values(AssetId).includes(normalizedAsset as AssetId)) {
                printError(`Unsupported asset '${assetOpt ?? normalizedAsset}'. Supported assets: ${Object.values(AssetId).join(', ')}`);
                return;
            }

            const asset = normalizedAsset as AssetId;

            if (!await accountExists(address)) {
                printError('Account not found on-chain.');
                return;
            }

            const meta = await getAccountMeta(address);
            const balances = await getAllBalances(address);

            logger.debug('Fetched account state', {
                address,
                asset,
                totalAssets: balances.size
            });

            printLine(`Address: ${address}`);
            printLine(`Type: ${meta?.type ?? 'unknown'}`);

            if (meta?.cid || meta?.codeHash || meta?.deployedAt !== undefined) {
                printLine('Contract Info:');
                if (meta.cid) {
                    printLine(`  CID: ${meta.cid}`);
                }
                if (meta.codeHash) {
                    printLine(`  CodeHash: ${meta.codeHash}`);
                }
                if (meta.deployedAt !== undefined) {
                    printLine(`  Deployed At Index: ${meta.deployedAt}`);
                }
            }

            const selectedBalance = formatBalance(balances.get(asset));
            printLine(`Balance (${asset}): ${selectedBalance}`);

            if (balances.size > 1) {
                printLine('Other Balances:');
                for (const [symbol, amount] of balances.entries()) {
                    if (symbol === asset && amount === selectedBalance) continue;
                    printLine(`  ${symbol}: ${amount}`);
                }
            }

            if (options.has('encumbered')) {
                printLine('Encumbered breakdown: not yet available via base ledger (see contract queries).');
            }
        } catch (error) {
            logger.error('getaccountstate command failed', { error });
            printError(`getaccountstate failed: ${toErrorMessage(error)}`);
        }
    }
};


export const getAddressBalanceCommand: CommandDef = {
    name: 'addressbalance',
    summary: 'Display address balance',
    usage: 'addressbalance <address>',
    handler: async (args: string[]) => {
        try {
            const tokens = normalizeTokens(args);
            const { positional, options } = parseArgs(tokens);

            if (positional.length === 0) {
                printError('Usage: addressbalance <address> [--asset <ASSET>]');
                return;
            }

            const address = positional[0];

            if (!validateAddress(address)) {
                printError('Invalid Streembit address format.');
                return;
            }

            const assetOpt = options.get('asset');
            if (assetOpt === 'true') {
                printError('Flag --asset requires a value, e.g. --asset SBRIT');
                return;
            }

            const normalizedAsset = (assetOpt ? assetOpt.toUpperCase() : AssetId.SBRIT) as string;
            if (!Object.values(AssetId).includes(normalizedAsset as AssetId)) {
                printError(`Unsupported asset '${assetOpt ?? normalizedAsset}'. Supported assets: ${Object.values(AssetId).join(', ')}`);
                return;
            }

            const key = NSkey.accountBalance(address, normalizedAsset);
            const rawBalance = await Store.get(key);
            const balance = rawBalance ? new TextDecoder().decode(rawBalance).trim() : '0';

            printLine(`Address: ${address}`);
            printLine(`Type: ${isContractAddress(address) ? 'contract' : 'user'}`);
            printLine(`Balance (${normalizedAsset}): ${balance}`);
        } catch (error) {
            logger.error('addressbalance command failed', { error });
            printError(`addressbalance failed: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Command: listtransactions
 * The most recent transactions from or to an address, newest first, asked from the read mirror (the first
 * peer with the mirror role): the node keeps no per-address index, the mirror builds the history from the
 * state diffs. Same form and rows as the standalone wallet's listtransactions.
 */
export const listTransactionsCommand: CommandDef = {
    name: 'listtransactions',
    summary: 'List the most recent transactions of an address',
    usage: 'listtransactions <address> [--count <n>]',
    handler: async (args: string[]) => {
        try {
            const tokens = normalizeTokens(args);
            const { positional, options } = parseArgs(tokens);

            if (positional.length === 0) {
                printError('Usage: listtransactions <address> [--count <n>]');
                return;
            }

            const address = positional[0];
            if (!validateAddress(address)) {
                printError('Invalid Streembit address format.');
                return;
            }

            const countOpt = options.get('count');
            const count = countOpt === undefined ? 20 : parseInt(countOpt, 10);
            if (!Number.isInteger(count) || count < 1) {
                printError('--count must be a positive integer');
                return;
            }

            const mirrorUrl = (await getPeers()).find(peer => peer.roles?.includes('mirror') && peer.baseUrl)?.baseUrl;
            if (!mirrorUrl) {
                printError('No read mirror in the peers configuration: the address history is served by the read mirror, not by the node');
                return;
            }
            configureReadApi(mirrorUrl);

            const rows: string[] = [];
            for (const tx of await fetchTransactions(address, count)) {
                const sent = tx.from === address;
                const direction = tx.method ? `call ${tx.method}` : sent ? 'sent' : 'received';
                const counterparty = sent ? tx.to : tx.from;
                const time = tx.timestamp ? new Date(tx.timestamp).toISOString().replace('T', ' ').slice(0, 19) : '';
                rows.push(`${time.padEnd(19)}  ${direction.padEnd(14)} ${counterparty.padEnd(36)} ${tx.amount.padStart(14)}  ${tx.txid}`);
            }

            if (rows.length === 0) {
                printLine(`No transactions for ${address}`);
                return;
            }

            printLine(`\nTransactions of ${address}, newest first:`);
            printLine('='.repeat(150));
            printLine(`${'Time (UTC)'.padEnd(19)}  ${'Direction'.padEnd(14)} ${'Counterparty'.padEnd(36)} ${'Amount'.padStart(14)}  Transaction ID`);
            printLine('-'.repeat(150));
            for (const row of rows) {
                printLine(row);
            }
            printLine('='.repeat(150));
        } catch (error) {
            logger.error('listtransactions command failed', { error });
            printError(`listtransactions failed: ${toErrorMessage(error)}`);
        }
    }
};
