// cli/src/commands/tx.ts
// Submits a raw transaction JSON string to the node without RPC.
// You can implement this either via services (preferred) or via eventBus.

import { CommandDef } from './index';
import { SendTx } from '../../../node/src/core/transaction/Transaction';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { decodePublicKey, decodeSecret } from 'streembit-bc-sdk';
import { IsCreatorIdentity } from '../../../node/src/common/services/config';
import { logger } from '../../../node/src/common/util/logger';

export const sendToAddressCommand: CommandDef = {
    name: 'sendtoaddress',
    summary: 'Send money to an address.',
    usage: 'sendtoaddress <from> <to> <asset> <amount> <address_public_key_string> <address_secret_string>',
    handler: async (args) => {

        try {
            const [from, to, asset, amount, publickkey, privatekey] = args;

            if ([from, to, asset, amount, publickkey, privatekey].some((value) => !value)) {
                printError(`Usage: ${sendToAddressCommand.usage}`);
                return;
            }

            if (IsCreatorIdentity()) {
                try {
                    // The key strings a person gives, read once into the key pair; the transaction creator checks the pair
                    const result = await SendTx(from, to, asset, amount, { ...decodePublicKey(publickkey), keysecret: decodeSecret(privatekey).keysecret });
                    printLine(`SendTx executed, result: ${result}`);
                } catch (error) {
                    printError(`Transaction submission failed: ${toErrorMessage(error)}`);
                }
            }
            else {
                logger.warn('TODO: implement sendtoaddress command for CLI only mode');
            }       
        }
        catch (error) {
            printError(`sendtoaddress failed: ${toErrorMessage(error)}`);
            return;
        }        
    }
};
