/**
 * Get Contract CLI Command
 *
 * Looks up a contract address by its name using the contract registry
 */

import { CommandDef } from './index';
import { parseArgs } from '../utils/args';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { NSkey, ContractMetadata } from 'streembit-bc-types';
import * as Store from '../../../node/src/storage';

export const getContractCommand: CommandDef = {
    name: 'getcontract',
    summary: 'Lookup a contract address by name',
    usage: 'getcontract <contractName>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);

            if (positional.length === 0) {
                printError('Usage: getcontract <contractName>');
                printLine('');
                printLine('Example: getcontract governance_v1');
                printLine('         getcontract governance_v1');
                return;
            }

            const contractName = positional[0];

            // Lookup contract address by name
            const contractAddressKey = NSkey.contractByName(contractName);
            const addressBuffer = await Store.get(contractAddressKey);

            if (!addressBuffer) {
                printError(`Contract '${contractName}' not found in registry.`);
                printLine('');
                printLine('Available contracts can be listed with: listcontracts');
                return;
            }

            const contractAddress = Buffer.from(addressBuffer).toString();

            // Get contract metadata from storage
            const metaKey = NSkey.accountMeta(contractAddress);
            const metaBytes = await Store.get(metaKey);

            if (!metaBytes) {
                printError(`Contract metadata not found for address ${contractAddress}.`);
                return;
            }

            const metadata: ContractMetadata = JSON.parse(Buffer.from(metaBytes).toString());

            if (metadata.type !== 'contract') {
                printError(`Address ${contractAddress} is not a valid contract.`);
                return;
            }

            // Display contract information
            printLine('');
            printLine(`Contract: ${contractName}`);
            printLine(`  Address:  ${contractAddress}`);
            printLine(`  CID:      ${metadata.cid}`);
            printLine(`  Deployer: ${metadata.deployer}`);
            printLine(`  Path:     ${metadata.filePath}`);
            printLine('');

        } catch (error) {
            printError(`Failed to lookup contract: ${toErrorMessage(error)}`);
        }
    }
};
