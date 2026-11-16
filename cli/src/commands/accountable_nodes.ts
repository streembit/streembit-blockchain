/**
 * Accountable Node CLI Commands
 *
 * Commands for looking up accountable node information
 */

import { CommandDef } from './index';
import { parseArgs } from '../utils/args';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { NSkey } from 'streembit-bc-types';
import * as Store from '../../../node/src/storage';

/**
 * Get accountable node details by nodeId
 * Usage: getnode <nodeId>
 */
export const getNodeCommand: CommandDef = {
    name: 'getnode',
    summary: 'Get accountable node details by nodeId',
    usage: 'getnode <nodeId>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);

            if (positional.length === 0) {
                printError('Usage: getnode <nodeId>');
                printLine('');
                printLine('Example: getnode node1');
                return;
            }

            const nodeId = positional[0];

            // 1. Load node data from storage using new namespace
            const nodeKey = NSkey.accountableNodeData(nodeId);
            const nodeDataBuffer = await Store.get(nodeKey);

            if (!nodeDataBuffer) {
                printError(`Accountable node '${nodeId}' not found.`);
                printLine('');
                printLine('The node may not have submitted an application yet.');
                return;
            }

            // 3. Parse node data
            const nodeData = JSON.parse(Buffer.from(nodeDataBuffer).toString());

            // 4. Display node information
            printLine('');
            printLine(`Accountable Node: ${nodeData.nodeId}`);
            printLine(`  Status:           ${nodeData.status}`);
            printLine('');
            printLine('Registered keys:');
            const publicKeys: string[] = Array.isArray(nodeData.publicKeys) ? nodeData.publicKeys : [];
            publicKeys.forEach((publicKey: string) => {
                printLine(`  ${publicKey}`);
            });
            printLine('');
            printLine('Company Information:');
            printLine(`  Name:             ${nodeData.disclosure.companyName}`);
            printLine(`  Registration:     ${nodeData.disclosure.companyRegistration}`);
            printLine(`  Jurisdiction:     ${nodeData.disclosure.jurisdiction}`);
            printLine(`  Assets (USD):     ${nodeData.disclosure.assetsUSD}`);
            printLine('');
            printLine('Deposit:');
            printLine(`  Amount (SBRIT):   ${nodeData.deposit.amount}`);
            printLine(`  Deposited From:   ${nodeData.deposit.depositFrom}`);
            printLine('');
            printLine('Verifications:');
            nodeData.verifications.forEach((verification: any) => {
                printLine(`  Method: ${verification.method}`);
                printLine(`    Proof: ${verification.proof}`);
                const verifiedDate = new Date(verification.verifiedAt).toISOString();
                printLine(`    Verified At: ${verifiedDate}`);
            });
            printLine('');
            printLine('Lifecycle:');
            if (nodeData.lifecycle.appliedAt) {
                const appliedDate = new Date(nodeData.lifecycle.appliedAt).toISOString();
                printLine(`  Applied At:       ${appliedDate}`);
            }
            if (nodeData.lifecycle.approvedAt) {
                const approvedDate = new Date(nodeData.lifecycle.approvedAt).toISOString();
                printLine(`  Approved At:      ${approvedDate}`);
            }
            printLine('');

        } catch (error) {
            printError(`Failed to get accountable node: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * List all active accountable nodes
 * Usage: listactivenodes
 */
export const listActiveNodesCommand: CommandDef = {
    name: 'listactivenodes',
    summary: 'List all active accountable nodes',
    usage: 'listactivenodes',
    handler: async (_args: string[]) => {
        try {
            // 1. Load active nodes list from storage using new namespace
            const activeListKey = NSkey.accountableNodeList();
            const activeListBuffer = await Store.get(activeListKey);

            if (!activeListBuffer) {
                printLine('No active accountable nodes found.');
                return;
            }

            const activeNodesList: string[] = JSON.parse(Buffer.from(activeListBuffer).toString());

            if (activeNodesList.length === 0) {
                printLine('No active accountable nodes found.');
                return;
            }

            // 3. Display header
            printLine('');
            printLine('Active Accountable Nodes:');
            printLine('==============================================================================');
            printLine('');

            // 2. For each node, load and display summary
            for (const nodeId of activeNodesList) {
                const nodeKey = NSkey.accountableNodeData(nodeId);
                const nodeDataBuffer = await Store.get(nodeKey);

                if (!nodeDataBuffer) {
                    printLine(`  ${nodeId}: [ERROR - Node data not found]`);
                    continue;
                }

                const nodeData = JSON.parse(Buffer.from(nodeDataBuffer).toString());

                printLine(`Node ID:       ${nodeData.nodeId}`);
                printLine(`  Company:     ${nodeData.disclosure.companyName}`);
                printLine(`  Jurisdiction: ${nodeData.disclosure.jurisdiction}`);
                printLine(`  Status:      ${nodeData.status}`);
                printLine(`  Deposit:     ${nodeData.deposit.amount} SBRIT`);
                printLine('');
            }

            printLine(`Total active nodes: ${activeNodesList.length}`);
            printLine('');

        } catch (error) {
            printError(`Failed to list active nodes: ${toErrorMessage(error)}`);
        }
    }
};
