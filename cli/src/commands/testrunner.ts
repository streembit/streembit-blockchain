import { CommandDef } from './index';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { TestScriptConfig } from "../../../node/src/common/services/config";
import { getCurrentNodeIdentity } from "../../../node/src/common/services/registry";
import { NodeIdentity } from 'streembit-bc-types';
import { runScript } from "../../../scripts/testrunner/dev-test";
import { HDWallet } from '../../../wallet/Wallet';
import { createUserAddress } from 'streembit-bc-sdk';

const SENDER_OPTIONS = '(--identity | --address <SN...>) --to <SN...>';
const TESTRUNNER_USAGE = `testrunner ${SENDER_OPTIONS} [--loop <number>]`;
const QUEUEPRODUCER_USAGE = `queueproducer ${SENDER_OPTIONS}`;

interface Sender {
    address: string;
    publicKey: string;
    privateKey: string;
}

/**
 * Search wallet for address and return account details
 */
function findAccountForAddress(
    wallet: HDWallet,
    targetAddress: string
): { account: number; index: number; publicKey: string; privateKey: string } | null {
    // Search through reasonable range (10 accounts, 20 addresses each)
    for (let account = 0; account < 10; account++) {
        for (let index = 0; index < 20; index++) {
            try {
                const acc = wallet.getAccount(account, index);
                if (acc.address === targetAddress) {
                    return {
                        account,
                        index,
                        publicKey: acc.publicKey,
                        privateKey: acc.privateKey
                    };
                }
            } catch {
                // Skip invalid derivations
                continue;
            }
        }
    }
    return null;
}

/**
 * Resolves the sender from the command arguments.
 * --identity uses the node identity key: on the creator this is the Accountable Node identity address that
 * receives the block-production payouts. --address names an address held in the HD wallet.
 * When needsSigner is false (observer methods) only the address is resolved and no key is loaded.
 * Prints the error and returns null when the arguments are invalid.
 */
async function resolveSender(args: string[], node: NodeIdentity, needsSigner: boolean, usage: string): Promise<Sender | null> {
    const useIdentity = args.includes('--identity');
    const addressIndex = args.indexOf('--address');

    if (useIdentity && addressIndex !== -1) {
        printError('--identity and --address cannot be combined');
        printLine(`Usage: ${usage}`);
        return null;
    }
    if (!useIdentity && (addressIndex === -1 || !args[addressIndex + 1])) {
        printError('--identity or --address <SN...> is required');
        printLine(`Usage: ${usage}`);
        return null;
    }

    const address = useIdentity ? createUserAddress(Buffer.from(node.publicKey, 'hex')) : args[addressIndex + 1];
    if (!address.startsWith('S')) {
        printError(`Invalid sender address format: ${address} (must start with 'S')`);
        return null;
    }

    if (!needsSigner) {
        return { address, publicKey: '', privateKey: '' };
    }

    if (useIdentity) {
        if (!node.privateKey) {
            printError(`Node identity ${node.nodeId} has no private key loaded; check the privkeyEnv variable of the identity section`);
            return null;
        }
        printLine(`Signing with the node identity key of ${node.nodeId}, sender ${address}`);
        return { address, publicKey: node.publicKey, privateKey: node.privateKey };
    }

    const walletPassword = process.env.WALLET_PASSWORD;
    if (!walletPassword) {
        printError('WALLET_PASSWORD environment variable not set');
        return null;
    }

    if (!await HDWallet.exists()) {
        printError('Wallet not found. Create one with wallet-create before using --address.');
        return null;
    }

    printLine('Loading wallet...');
    await HDWallet.initialize(walletPassword);
    const wallet = HDWallet.getInstance();

    printLine(`Searching wallet for address: ${address}`);
    const accountInfo = findAccountForAddress(wallet, address);
    if (!accountInfo) {
        printError(`Address ${address} not found in wallet`);
        printError('Check wallet addresses using: wallet-addresses');
        return null;
    }

    printLine(`Found address at account ${accountInfo.account}, index ${accountInfo.index}`);
    return { address, publicKey: accountInfo.publicKey, privateKey: accountInfo.privateKey };
}

/**
 * Resolves the recipient from --to. Prints the error and returns null when missing or malformed.
 */
function resolveRecipient(args: string[], usage: string): string | null {
    const toIndex = args.indexOf('--to');
    if (toIndex === -1 || !args[toIndex + 1]) {
        printError('--to argument is required');
        printLine(`Usage: ${usage}`);
        return null;
    }
    const recipient = args[toIndex + 1];
    if (!recipient.startsWith('S')) {
        printError(`Invalid recipient address format: ${recipient} (must start with 'S')`);
        return null;
    }
    return recipient;
}

/**
 * Resolves --loop (default 1). Prints the error and returns null when the value is invalid.
 */
function resolveLoopCount(args: string[], usage: string): number | null {
    const loopIndex = args.indexOf('--loop');
    if (loopIndex === -1) {
        return 1;
    }
    const raw = args[loopIndex + 1];
    if (!raw) {
        printError('--loop flag requires a number argument');
        printLine(`Usage: ${usage}`);
        return null;
    }
    const parsed = parseInt(raw, 10);
    if (isNaN(parsed)) {
        printError(`Invalid --loop value: "${raw}" is not a number`);
        printLine(`Usage: ${usage}`);
        return null;
    }
    if (parsed < 1) {
        printError(`Invalid --loop value: ${parsed} (must be at least 1)`);
        printLine(`Usage: ${usage}`);
        return null;
    }
    return parsed;
}

/**
 * Command: testrunner
 * Run the test method named in the config testScript section with the given sender, recipient and loop count.
 */
export const testRunnerCmd: CommandDef = {
    name: 'testrunner',
    summary: 'Run a test script (use --identity or --address <addr>, --to <addr>, --loop N)',
    usage: TESTRUNNER_USAGE,
    handler: async (args: string[]) => {
        try {

            if (process.env.SCRIPTED_DEV_MODE !== '1') {
                printLine(`No testrunner configured, .env SCRIPTED_DEV_MODE=1 required`);
                return;
            }

            const testScriptConfig = TestScriptConfig();

            if (!testScriptConfig) {
                printLine('SCRIPTED_DEV_MODE=1 but no testScript configuration found');
                printLine('Add testScript section to config file with methodName property');
                return;
            }

            const node: NodeIdentity = await getCurrentNodeIdentity();

            // Signing keys are needed only by methods that send transactions
            const needsSigner = testScriptConfig.methodName === 'produce' || testScriptConfig.methodName === 'queueProducer';

            const sender = await resolveSender(args, node, needsSigner, TESTRUNNER_USAGE);
            if (!sender) return;

            const recipientAddress = resolveRecipient(args, TESTRUNNER_USAGE);
            if (!recipientAddress) return;

            const loopCount = resolveLoopCount(args, TESTRUNNER_USAGE);
            if (loopCount === null) return;

            if (loopCount > 1) {
                printLine(`Starting testrunner with ${loopCount} transaction loop`);
            } else {
                printLine(`Starting testrunner`);
            }

            try {
                await runScript(
                    node.nodeId,
                    testScriptConfig.methodName,
                    loopCount,
                    sender.address,
                    sender.publicKey,
                    sender.privateKey,
                    recipientAddress
                );
            } catch (e) {
                const errorMsg = e instanceof Error ? e.message : String(e);
                printError(`Scripted test failed: ${errorMsg}`);
            }

        } catch (error) {
            printError(`testrunner failed: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Command: queueproducer
 * Run the queue producer test on the creator: creates 2 blocks before a validator starts, then 10 rapid blocks
 * that the late-starting validator must queue and drain. Takes the same sender and recipient options as testrunner.
 */
export const queueProducerCmd: CommandDef = {
    name: 'queueproducer',
    summary: 'Run queue producer test (creates 12 blocks to test a late-starting validator\'s block queue)',
    usage: QUEUEPRODUCER_USAGE,
    handler: async (args: string[]) => {
        try {
            if (process.env.SCRIPTED_DEV_MODE !== '1') {
                printLine(`No testrunner configured, .env SCRIPTED_DEV_MODE=1 required`);
                return;
            }

            const node: NodeIdentity = await getCurrentNodeIdentity();

            const sender = await resolveSender(args, node, true, QUEUEPRODUCER_USAGE);
            if (!sender) return;

            const recipientAddress = resolveRecipient(args, QUEUEPRODUCER_USAGE);
            if (!recipientAddress) return;

            printLine('Starting queue producer test');

            try {
                await runScript(node.nodeId, 'queueProducer', 1, sender.address, sender.publicKey, sender.privateKey, recipientAddress);
                printLine('Queue producer test completed successfully');
            } catch (e) {
                const errorMsg = e instanceof Error ? e.message : String(e);
                printError(`Queue producer test failed: ${errorMsg}`);
            }

        } catch (error) {
            printError(`queueproducer command failed: ${toErrorMessage(error)}`);
        }
    }
};
