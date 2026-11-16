import { CommandDef } from './index';
import { parseArgs } from '../utils/args';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { NSkey } from 'streembit-bc-types';
import * as Store from '../../../node/src/storage';

/** joinedAt is the registering transaction's timestamp in milliseconds, not a block number */
function formatJoinedAt(joinedAt: unknown): string {
    return typeof joinedAt === 'number' && joinedAt > 0 ? new Date(joinedAt).toISOString() : 'N/A';
}

/**
 * Command: getvalidator
 * Get validator details by validatorId
 */
export const getValidatorCommand: CommandDef = {
    name: 'getvalidator',
    summary: 'Get validator details by validatorId',
    usage: 'getvalidator <validatorId>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);

            if (positional.length === 0) {
                printError('Usage: getvalidator <validatorId>');
                printLine('');
                printLine('Example: getvalidator validator1');
                return;
            }

            const validatorId = positional[0];

            // Get validator data
            const validatorKey = NSkey.validatorData(validatorId);
            const validatorDataBuffer = await Store.get(validatorKey);

            if (!validatorDataBuffer) {
                printError(`Validator '${validatorId}' not found.`);
                return;
            }

            const validatorData = JSON.parse(Buffer.from(validatorDataBuffer).toString());

            // The deposit key holds the deposit owner's address (the registering sender, also the reward address);
            // the locked deposit amount is the record's deposit field
            const depositKey = NSkey.validatorDeposit(validatorId);
            const depositBuffer = await Store.get(depositKey);
            const depositOwner = depositBuffer ? Buffer.from(depositBuffer).toString() : 'N/A';

            // Display validator details
            printLine('\n--- Validator Details ---');
            printLine(`Validator ID:        ${validatorData.vid}`);
            printLine(`Public Keys:         ${(validatorData.publicKeys ?? []).join(', ')}`);
            printLine(`Status:              ${validatorData.status}`);
            printLine(`Locked Deposit:      ${validatorData.deposit ?? 'N/A'} SBRIT`);
            printLine(`Deposit Owner:       ${depositOwner} (reward address)`);
            printLine(`Joined At:           ${formatJoinedAt(validatorData.joinedAt)}`);
            printLine('');

        } catch (error) {
            printError(`Failed to get validator: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Command: listvalidators
 * List all validators
 */
export const listValidatorsCommand: CommandDef = {
    name: 'listvalidators',
    summary: 'List all validators',
    usage: 'listvalidators',
    handler: async (_args: string[]) => {
        try {
            // Get validator list
            const listKey = NSkey.validatorList();
            const listBuffer = await Store.get(listKey);

            if (!listBuffer) {
                printLine('No validators found.');
                return;
            }

            const validatorIds: string[] = JSON.parse(Buffer.from(listBuffer).toString());

            if (validatorIds.length === 0) {
                printLine('No validators found.');
                return;
            }

            printLine(`\nTotal Validators: ${validatorIds.length}\n`);

            // Get details for each validator
            for (const validatorId of validatorIds) {
                const validatorKey = NSkey.validatorData(validatorId);
                const validatorDataBuffer = await Store.get(validatorKey);

                if (!validatorDataBuffer) {
                    printLine(`[${validatorId}] - Data not found`);
                    continue;
                }

                const validatorData = JSON.parse(Buffer.from(validatorDataBuffer).toString());

                // The deposit key holds the deposit owner's address, the locked amount is in the record
                const depositKey = NSkey.validatorDeposit(validatorId);
                const depositBuffer = await Store.get(depositKey);
                const depositOwner = depositBuffer ? Buffer.from(depositBuffer).toString() : 'N/A';

                printLine(`Validator ID:        ${validatorData.vid}`);
                printLine(`  Public Keys:       ${(validatorData.publicKeys ?? []).map((key: string) => `${key.substring(0, 32)}...`).join(', ')}`);
                printLine(`  Status:            ${validatorData.status}`);
                printLine(`  Locked Deposit:    ${validatorData.deposit ?? 'N/A'} SBRIT`);
                printLine(`  Deposit Owner:     ${depositOwner}`);
                printLine(`  Joined At:         ${formatJoinedAt(validatorData.joinedAt)}`);
                printLine('');
            }

        } catch (error) {
            printError(`Failed to list validators: ${toErrorMessage(error)}`);
        }
    }
};
