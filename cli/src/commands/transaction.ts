// cli/src/commands/tx.ts
// Submits a raw transaction JSON string to the node without RPC.
// You can implement this either via services (preferred) or via eventBus.

import { CommandDef } from './index';
import { SendTx } from '../../../node/src/core/transaction/Transaction';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { HDWallet } from '../../../wallet/Wallet';
import { promptPassword } from '../utils/input'
import { IsCreatorIdentity } from '../../../node/src/common/services/config';
import { logger } from '../../../node/src/common/util/logger';

export const sendToAddressCommand: CommandDef = {
    name: 'sendtoaddress',
    summary: 'Send money to an address.',
    usage: 'sendtoaddress <from> <to> <asset> <amount> <address_public_key OPTIONAL> <address_private_key OPTIONAL>',
    handler: async (args) => {

        try {
            const [from, to, asset, amount, publickkey, privatekey] = args;

            if ([from, to, asset, amount].some((value) => !value)) {
                printError(`Usage: ${sendToAddressCommand.usage}`);
                return;
            }

            if (IsCreatorIdentity()) {
                let PubKey: string | undefined = undefined;
                let PrivKey: string | undefined = undefined;

                if (publickkey !== undefined && privatekey !== undefined) {
                    //logger.debug(`PublicKey and PrivateKey are provided`);
                    PubKey = publickkey;
                    PrivKey = privatekey;
                }
                else {
                    // get the public and private key of the address from the wallet
                    // Check if already authenticated
                    if (!HDWallet.isAuthenticated()) {
                        const password = await promptPassword('Enter wallet password: ');
                        await HDWallet.initialize(password);
                    }

                    // Get wallet instance
                    const wallet = HDWallet.getInstance();
                    const account = await wallet.getAccountByAddress(from);
                    if (!account || !account.publicKey || !account.privateKey) {
                        printError(`Address not found in wallet: ${from}`);
                        return;
                    }

                    PubKey = account.publicKey;
                    PrivKey = account.privateKey;
                }                

                try {
                    const result = await SendTx(from, to, asset, amount, PubKey, PrivKey);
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
