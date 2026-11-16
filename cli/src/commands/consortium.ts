import { CommandDef } from './index';
import { printLine, printError, toErrorMessage } from '../utils/output';

export const addConsortiumCmd: CommandDef = {
    name: 'addconsortium',
    summary: 'Add a signed, verfied consortium config data to the blockchain',
    usage: 'addconsortium <signed_consrtium_file>',
    handler: async () => {
        try {
            printLine("addconsortium");
        }
        catch (error) {
            printError(`Add consortium error: ${toErrorMessage(error)}`);
        }
    }
};

export const getConsortiumCmd: CommandDef = {
    name: 'getconsortium',
    summary: 'Get a signed, verfied consortium config data from the blockchain',
    usage: 'getconsortium <consortium_id>',
    handler: async () => {
        try {
            printLine("getconsortium");
        }
        catch (error) {
            printError(`Get consortium error: ${toErrorMessage(error)}`);
        }
    }
};