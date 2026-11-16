/**
 * Contract Call CLI Commands
 *
 * Provides CLI commands for creating and signing contract call transactions
 * Supports multi-signature workflows for treasury and governance operations
 */

import { CommandDef } from './index';
import { SendContractCallTx } from '../../../node/src/core/transaction/Transaction';
import { parseArgs } from '../utils/args';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { HDWallet } from '../../../wallet/Wallet';
import { promptPassword } from '../utils/input';

/**
 * Create and sign a contract call transaction
 * Usage: contract-call-create --contract <address> --method <name> --from <address> --data <json> --private-key <hex>
 */
/*
export const contractCallCreateCmd: CommandDef = {
    name: 'contract-call-create',
    summary: 'Create and sign a contract call transaction',
    usage: 'contract-call-create --contract <address> --method <name> --from <address> --data <json> --private-key <hex>',
    handler: async (args: string[]) => {
        try {
            const { options } = parseArgs(args);

            // Parse all options
            const contractAddress = options.get('contract') || options.get('to'); // 'to' as alias
            const method = options.get('method');
            const from = options.get('from');
            const dataStr = options.get('data');
            const privateKey = options.get('private-key');

            // Check if any required options are missing
            const missing: string[] = [];
            if (!contractAddress) missing.push('--contract');
            if (!method) missing.push('--method');
            if (!from) missing.push('--from');
            if (!dataStr) missing.push('--data');
            if (!privateKey) missing.push('--private-key');

            if (missing.length > 0) {
                printError(`ERROR: Missing required options: ${missing.join(', ')}`);
                printLine('');
                printLine('USAGE:');
                printLine('  contract-call-create --contract <address> --method <name> --from <address> --data <json> --private-key <hex>');
                printLine('');
                printLine('REQUIRED OPTIONS:');
                printLine('  --contract <address>  The contract address to call (e.g., CTreasury123)');
                printLine('  --method <name>       The contract method to invoke (e.g., transfer)');
                printLine('  --from <address>      Address initiating the call');
                printLine('  --data <json>         Method parameters as JSON object');
                printLine('  --private-key <hex>   64-character hex private key for signing');
                printLine('');
                printLine('EXAMPLE:');
                printLine('  contract-call-create --contract CTreasury123 --method transfer --from SUser456 --data \'{"to":"SBob789","amount":"100"}\' --private-key abc123...def456');
                printLine('');
                printLine('OUTPUT:');
                printLine('  Prints the unsigned transaction JSON and your signature JSON');
                printLine('  Share these with other signers for multi-signature workflows');
                return;
            }

            // Parse data
            let data;
            try {
                data = JSON.parse(dataStr!); // Safe to assert - checked above
            } catch (error) {
                printError(`Invalid JSON data: ${toErrorMessage(error)}`);
                printLine('The data must be a valid JSON object');
                printLine('Example: --data \'{"to":"SBob789","amount":"100"}\'');
                return;
            }

            // Validate private key format
            if (!/^[0-9a-fA-F]{64}$/.test(privateKey!)) { // Safe to assert - checked above
                printError(`Invalid private key format`);
                printLine('Private key must be exactly 64 hexadecimal characters (32 bytes)');
                printLine(`Provided key length: ${privateKey!.length} characters`);
                if (privateKey!.length < 64) {
                    printLine('Key is too short - missing characters');
                } else if (privateKey!.length > 64) {
                    printLine('Key is too long - extra characters');
                }
                if (!/^[0-9a-fA-F]*$/.test(privateKey!)) {
                    printLine('Key contains invalid characters (only 0-9, a-f, A-F allowed)');
                }
                return;
            }

            const txResult = await CreateContractTx(
                from!,
                contractAddress!,
                method!,
                data,
                privateKey!
            );

            const savedFiles = await saveContractArtifacts(txResult);

            printLine('\n=== Files Generated ===');
            printLine(`Unsigned transaction: ${savedFiles.unsignedTxPath}`);
            printLine(`Signature: ${savedFiles.signaturePath}`);
            printLine('\nFor multi-signature workflows:');
            printLine('1. Share the unsigned transaction file with other signers');
            printLine('2. Each signer runs: contract-call-sign <tx-json> --private-key <their-key>');
            printLine('   (for example: contract-call-sign "$(cat path/to/tx.json)" --private-key <key>)');
            printLine('3. Collect all signatures and submit: contract-call-submit <tx-json> --signatures <sig1> <sig2> ...');

        } catch (error) {
            printError(`Failed to create contract call transaction: ${toErrorMessage(error)}`);
        }
    }
}; 
*/

export const contractCallSendCmd: CommandDef = {
    name: 'contract-call-send',
    summary: 'Create, sign and send a single-signature contract call transaction using wallet keys',
    usage: 'contract-call-send --contract <address> --method <name> --  from <address> --asset <SBRIT> --data <json|file>',
    handler: async (args: string[]) => {
        try {
            const { options } = parseArgs(args);

            const contractAddress = options.get('contract') || options.get('to');
            const method = options.get('method');
            const from = options.get('from');
            const asset = options.get('asset');
            const dataStr = options.get('data');
 

            const missing: string[] = [];
            if (!contractAddress) missing.push('--contract');
            if (!method) missing.push('--method');
            if (!from) missing.push('--from');
            if (!asset) missing.push('--asset');
            if (!dataStr) missing.push('--data');
    
            if (missing.length > 0) {
                printError(`ERROR: Missing required options: ${missing.join(', ')}`);
                return;
            }

            let data;
            try {
                const dataInput = dataStr!.trim();
                let jsonContent = dataInput;

                const resolvedPath = resolve(process.cwd(), dataInput);
                const isReadableFile = existsSync(resolvedPath) && statSync(resolvedPath).isFile();

                if (isReadableFile) {
                    try {
                        jsonContent = readFileSync(resolvedPath, 'utf-8');
                        printLine(`Reading contract data from file: ${dataInput}`);
                    } catch (fileError) {
                        printError(`Failed to read data file ${dataInput}: ${toErrorMessage(fileError)}`);
                        return;
                    }
                }

                data = JSON.parse(jsonContent);
            } catch (error) {
                printError(`Invalid JSON data: ${toErrorMessage(error)}`);
                return;
            }

            // Get the account's public/private key from the wallet
            if (!HDWallet.isAuthenticated()) {
                const password = await promptPassword('Enter wallet password: ');
                await HDWallet.initialize(password);
            }

            const wallet = HDWallet.getInstance();
            const account = await wallet.getAccountByAddress(from!);
            if (!account || !account.publicKey || !account.privateKey) {
                printError(`Address not found in wallet: ${from}`);
                return;
            }

            printLine('Submitting single-signature contract call...');

            const result = await SendContractCallTx(
                from!,
                contractAddress!,
                asset!,
                method!,
                data,
                account.publicKey,
                account.privateKey
            );

            printLine('\n=== Result ===');
            printLine(result);

        } catch (error) {
            printError(`Failed to execute contract call: ${toErrorMessage(error)}`);
        }
    }
};

