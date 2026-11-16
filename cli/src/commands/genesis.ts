import { CommandDef } from './index';
import { GetGenesisInfo, CreateGenesis } from '../../../node/src/core/genesis/Genesis';
import { printLine, printError, toErrorMessage } from '../utils/output';

export const createGenesisCmd: CommandDef = {
    name: 'create-genesis',
    summary: 'Create the genesis block and transactions.',
    handler: async () => {
        try {
            await CreateGenesis();
        }
        catch (error) {
            printError(`Creating genesis block error: ${toErrorMessage(error)}`);
        }
    }
};

export const displayGenesisCmd: CommandDef = {
    name: 'display-genesis',
    summary: 'Display the genesis block and transactions.',
    handler: async () => {
        try {
            const dataStr = await GetGenesisInfo();
            const data = JSON.parse(dataStr);

            if (!data.isExists) {
                printLine('Genesis not yet created.');
                if (data.error) {
                    printError(data.error);
                }
                return;
            }

            if (data.error) {
                printError(data.error);
                return;
            }

            printLine(`isExists: ${data.isExists}`);

            printLine('config:');
            printLine(`  chainId: ${data.config.chainId}`);
            printLine(`  timestamp: ${data.config.timestamp}`);

            // The bootstrap policy recorded by genesis
            const policy = data.policy;
            printLine('bootstrap policy:');
            printLine(`  accountableNode: ${policy.accountableNode.nodeId} ${policy.accountableNode.publicKey}`);
            printLine(`  validators: (${policy.validators.length})`);
            policy.validators.forEach((v: { validatorId: string; publicKey: string }, idx: number) => {
                printLine(`    [${idx}] ${v.validatorId} ${v.publicKey}`);
            });
            printLine(`  approvalThreshold: ${policy.approvalThreshold}`);
            printLine(`  approvalSender: ${policy.approvalSender}`);

            printLine(`
transactions: (${data.transactions.length} total)`);
            data.transactions.forEach((tx: any, index: number) => {
                printLine(`  [${index}] type: ${tx.type} from: ${tx.from} amount: ${tx.amount} timestamp: ${tx.timestamp}`);
            });

            printLine('block:');
            printLine(`  chainId: ${data.block.header.chainId}`);
            printLine(`  version: ${data.block.header.version}`);
            printLine(`  timestamp: ${data.block.header.timestamp}`);
            printLine(`  txRoot: ${data.block.header.txRoot}`);
            printLine('  creatorApproval:');
            printLine(`    creatorId: ${data.block.header.creatorApproval.creatorId}`);
            printLine(`    creatorPubKey: ${data.block.header.creatorApproval.creatorPubKey}`);
            printLine(`    signature: ${data.block.header.creatorApproval.signature}`);
            printLine(`  transactions count: ${data.block.transactions.length}`);
        }
        catch (error) {
            printError(`Error displaying genesis block: ${toErrorMessage(error)}`);
        }
    }
};
