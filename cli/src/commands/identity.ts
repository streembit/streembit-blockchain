import { CommandDef } from './index';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { getCurrentNodeIdentity } from '../../../node/src/common/services/registry';
import { Network, ChainId } from '../../../node/src/common/services/config';
import { createUserAddress } from 'streembit-bc-sdk';

/**
 * Command: identity
 * Shows which node this process runs as: node id, role, address, public key and chain.
 * The private key is never read or printed.
 */
export const identityCmd: CommandDef = {
    name: 'identity',
    summary: 'Show the identity of this node',
    usage: 'identity',
    handler: async (_args: string[]) => {
        try {
            const identity = await getCurrentNodeIdentity();

            printLine('\n--- Node Identity ---');
            printLine(`Node ID:      ${identity.nodeId}`);
            printLine(`Role:         ${identity.role ?? 'N/A'}`);
            printLine(`Address:      ${createUserAddress(identity.publicKey)}`);
            printLine(`Public Key:   ${identity.publicKey}`);
            printLine(`Network:      ${Network()}, chain ${ChainId()}`);
        } catch (error) {
            printError(`identity failed: ${toErrorMessage(error)}`);
        }
    }
};
