

import { CommandDef } from './index';
import { createKeyPair, isKeyPair, encodePublicKey, encodeSecret, decodePublicKey, decodeSecret } from 'streembit-bc-sdk';
import type { SignatureScheme } from 'streembit-bc-types';
import { GetNodeIdentity } from '../../../node/src/common/services/config';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { parseArgs } from '../utils/args';

export const generateKeys: CommandDef = {
    name: 'generate-pki-keypair',
    summary: 'Generate PKI key pairs.',
    usage: '[--scheme <signature scheme>]  (default: the scheme of this node\'s key)',
    handler: async (args: string[]) => {
        try {
            // The scheme named, or the scheme of this node's own key
            const { options } = parseArgs(args ?? []);
            const scheme = (options.get('scheme') as SignatureScheme | undefined) ?? GetNodeIdentity().publicKey.scheme;
            const keyPair = createKeyPair(scheme);

            if (!isKeyPair(keyPair)) {
                printError('Invalid keys, validation failed. There may be an issue with the crypto implementation');
            }

            // The strings a person keeps: each carries its scheme and a checksum
            printLine(`Private Key: ${encodeSecret(keyPair)}`);
            printLine(`Public Key: ${encodePublicKey(keyPair)}`);
        }
        catch (error) {
            printError(`Error generating keys: ${toErrorMessage(error)}`);
        }
    }
};

export const validateKeys: CommandDef = {
    name: 'validate-pki-keypair',
    summary: 'Validate PKI key pairs',
    usage: '--public <public key string> --private <secret string>',
    handler: async (args: string[]) => {
        try {
            const { options } = parseArgs(args);
            const publicKeyText = options.get('public') as string;
            const secretText = options.get('private') as string;
            if (!publicKeyText || !secretText) {
                printError(`Invalid key parameters`);        
                return;
            }

            const isValid = isKeyPair({ ...decodePublicKey(publicKeyText), keysecret: decodeSecret(secretText).keysecret });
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

