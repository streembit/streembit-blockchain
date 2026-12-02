// cli/src/commands/index.ts
// Interactive CLI engine + command registry

import * as readline from 'node:readline';
import { stdin as input, stdout as output } from 'node:process';
import { printLine, printError, toErrorMessage } from '../utils/output';



export type CommandHandler = (args: string[]) => Promise<void> | void;

export type CommandDef = {
    name: string;
    summary: string;
    usage?: string;
    handler: CommandHandler;
};

const registry = new Map<string, CommandDef>();

// ---- Command registration helpers ----
export function registerCommand(cmd: CommandDef) {
    registry.set(cmd.name.toLowerCase(), cmd);
}

export function listCommands(): CommandDef[] {
    return Array.from(registry.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function getCommand(name: string): CommandDef | undefined {
    return registry.get((name || '').toLowerCase());
}

// ---- Built-in commands (add Bitcoin-style ones next) ----
import { helpCommand } from './help';
import { exitCommand } from './exit';
import { statusCommand } from './status';
import { identityCmd } from './identity';
import { sendToAddressCommand } from './transaction';
import { registerBTCCommands } from './register-btccli';
import { displayGenesisCmd } from './genesis';
import { generateKeys, validateKeys } from './crypto';
import { geContractBalanceCommand, getAddressBalanceCommand, listTransactionsCommand } from './account';
import {
    walletCreateCmd,
    walletRestoreCmd,
    walletNewAddressCmd,
    walletShowCmd,
    walletBalanceCmd,
    walletSendCmd,
    walletDiscoverCmd,
    walletExportCmd,
    walletImportCmd,
    walletChangePasswordCmd,
    walletMnemonicCmd,
    walletAddressesCmd,
    walletLabelSetCmd,
    walletLabelClearCmd
} from './wallet';
import {
    contractCallSendCmd
} from './contract-call';
import { contractDeployCommand } from './contract-deploy';
import { getContractCommand } from './getcontract';
import { getNodeCommand, listActiveNodesCommand } from './accountable_nodes';
import { getValidatorCommand, listValidatorsCommand } from './validator';
import { getBlockCountCmd, getTipHashCmd, getChainInfoCmd } from './chain';
import { testRunnerCmd, queueProducerCmd } from './testrunner';
import { getGovernanceRulesCommand, getMintRulesCommand, getCurrentMintVersionCommand, govCommand } from './governance';

// ---- Public entry point for full node CLI ----
export async function initCLI() {
    registerCommand(helpCommand);
    registerCommand(exitCommand);
    registerCommand(statusCommand);
    registerCommand(identityCmd);
    registerCommand(sendToAddressCommand);
    registerCommand(displayGenesisCmd);
    registerCommand(generateKeys);
    registerCommand(validateKeys);
    registerCommand(geContractBalanceCommand);
    registerCommand(getAddressBalanceCommand);
    registerCommand(listTransactionsCommand);

    // Register wallet commands
    registerCommand(walletCreateCmd);
    registerCommand(walletRestoreCmd);
    registerCommand(walletNewAddressCmd);
    registerCommand(walletShowCmd);
    registerCommand(walletBalanceCmd);
    registerCommand(walletAddressesCmd);
    registerCommand(walletLabelSetCmd);
    registerCommand(walletLabelClearCmd);
    registerCommand(walletSendCmd);
    registerCommand(walletDiscoverCmd);
    registerCommand(walletExportCmd);
    registerCommand(walletImportCmd);
    registerCommand(walletChangePasswordCmd);
    registerCommand(walletMnemonicCmd);

    // Register contract call commands
    registerCommand(contractCallSendCmd);
    registerCommand(contractDeployCommand);
    registerCommand(getContractCommand);

    // Register accountable node commands
    registerCommand(getNodeCommand);
    registerCommand(listActiveNodesCommand);

    // Register validator commands
    registerCommand(getValidatorCommand);
    registerCommand(listValidatorsCommand);

    // Register governance commands
    registerCommand(getGovernanceRulesCommand);
    registerCommand(getMintRulesCommand);
    registerCommand(getCurrentMintVersionCommand);
    registerCommand(govCommand);

    // Register BTC commands first (stubs/not-implemented)
    registerBTCCommands();

    // Register chain commands (real implementations override BTC stubs)
    registerCommand(getBlockCountCmd);
    registerCommand(getTipHashCmd);
    registerCommand(getChainInfoCmd);

    registerCommand(testRunnerCmd);
    registerCommand(queueProducerCmd);

    printBanner();
    await startRepl();
}

function printBanner() {
    output.write(`
Streembit Blockchain
======================================================================
Type 'help' for available commands. Press Ctrl+C or type 'exit' to quit.
======================================================================

streembit> `);
}

async function startRepl(prompt: string = 'streembit> '): Promise<void> {
    const rl = readline.createInterface({ input, output, terminal: true });

    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
            rl.setPrompt(prompt);
            rl.prompt();
            return;
        }

        const [cmd, ...rest] = splitArgs(trimmed);
        const def = getCommand(cmd);
        if (!def) {
            printError(`Unknown command: ${cmd}. Type 'help' to see available commands.`);
        } else {
            try {
                await def.handler(rest);
            } catch (e) {
                printError(`Command '${cmd}' failed: ${toErrorMessage(e)}`);
            }
        }

        rl.setPrompt(prompt);
        rl.prompt();
    });

    rl.on('close', () => {
        printLine('Goodbye!');
        process.exit(0);
    });

    rl.setPrompt(prompt);
    rl.prompt();
}

// Simple shell-like arg splitter (supports quoted strings)
// Exported for use in executor.ts
export function splitArgs(s: string): string[] {
    const args: string[] = [];
    let cur = '';
    let quote: '"' | "'" | null = null;

    for (let i = 0; i < s.length; i++) {
        const ch = s[i];

        if (quote) {
            if (ch === quote) {
                quote = null;
            } else {
                cur += ch;
            }
            continue;
        }

        if (ch === '"' || ch === "'") {
            quote = ch as '"' | "'";
            continue;
        }

        if (/\s/.test(ch)) {
            if (cur) {
                args.push(cur);
                cur = '';
            }
            continue;
        }

        cur += ch;
    }

    if (cur) args.push(cur);
    return args;
}

