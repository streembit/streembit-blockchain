

import { CommandDef } from './index';
import { sign, verify, generateKeyPair } from 'streembit-bc-sdk';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { parseArgs } from '../utils/args';

export const generateKeys: CommandDef = {
    name: 'generate-pki-keypair',
    summary: 'Generate PKI key pairs.',
    handler: async () => {
        try {
            const keyPair = generateKeyPair();

            // Keys are already in hex format
            const privateKeyHex = keyPair.privateKey;
            const publicKeyHex = keyPair.publicKey;            
			
            const testMessage = 'hello - ' + new Date().toISOString();
            const testMessageHex = Buffer.from(testMessage, 'utf8').toString('hex');
            const signatureHex = sign(testMessageHex, privateKeyHex);
            const isValid = verify(testMessageHex, signatureHex, publicKeyHex);
            if (!isValid) {
                printError('Invalid keys, validation failed. There may be an issue with the crypto implementation');
            }

            printLine(`Private Key: ${privateKeyHex}`);
			printLine(`Public Key: ${publicKeyHex}`);
        }
        catch (error) {
            printError(`Error generating keys: ${toErrorMessage(error)}`);
        }
    }
};

export const validateKeys: CommandDef = {
    name: 'validate-pki-keypair',
    summary: 'Validate PKI key pairs',
    usage: '--public <hex> --private <hex>',
    handler: async (args: string[]) => {
        try {
            const { options } = parseArgs(args);
            const publicKeyHex = options.get('public') as string;
            const privateKeyHex = options.get('private') as string;
            if (!publicKeyHex || !privateKeyHex) {
                printError(`Invalid key parameters`);        
                return;
            }

            const testMessage = 'hello - ' + new Date().toISOString();
            const testMessageHex = Buffer.from(testMessage, 'utf8').toString('hex');
            const signatureHex = sign(testMessageHex, privateKeyHex);
            const isValid = verify(testMessageHex, signatureHex, publicKeyHex);
            if (!isValid) {
                printError('Invalid keys, validation failed. There may be an issue with the crypto implementation');
            }
            else {
                printLine('Key pair is valid.');
            }
        }
        catch (error) {
            printError(`Error validating keys: ${toErrorMessage(error)}`);
        }
    }
};

