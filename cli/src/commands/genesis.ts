import { CommandDef } from './index';
import { readBootstrapPolicy, bootstrapPolicyHash } from '../../../node/src/core/utils/genesis_helper';
import { getGenesisTimestamp } from '../../../node/src/core/mint/util';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { encodePublicKey } from 'streembit-bc-sdk';

export const displayGenesisCmd: CommandDef = {
    name: 'display-genesis',
    summary: 'Display the bootstrap policy, its hash and the genesis timestamp of the chain state.',
    handler: async () => {
        try {
            const policy = await readBootstrapPolicy();
            if (!policy) {
                printLine('No bootstrap policy in the store.');
                return;
            }

            printLine(`genesis timestamp: ${await getGenesisTimestamp()}`);
            printLine('bootstrap policy:');
            printLine(`  accountableNode: ${policy.accountableNode.nodeId} ${encodePublicKey(policy.accountableNode.publicKey)}`);
            printLine(`  validators: (${policy.validators.length})`);
            policy.validators.forEach((v, idx: number) => {
                printLine(`    [${idx}] ${v.validatorId} ${encodePublicKey(v.publicKey)}`);
            });
            printLine(`  approvalThreshold: ${policy.approvalThreshold}`);
            printLine(`  approvalSender: ${policy.approvalSender}`);
            printLine(`policy hash: ${bootstrapPolicyHash(policy)}`);
        }
        catch (error) {
            printError(`Error displaying the bootstrap policy: ${toErrorMessage(error)}`);
        }
    }
};
