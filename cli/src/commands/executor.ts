/**
 * Non-interactive CLI Command Executor
 *
 * Allows programmatic execution of CLI commands without REPL interaction.
 * Used for scripted testing and automation.
 */

import { getCommand } from './index';
import { printLine, printError } from '../utils/output';

/**
 * Split command line into command and arguments
 * Supports quoted strings for arguments with spaces
 */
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

    if (cur) {
        args.push(cur);
    }

    return args;
}

/**
 * Execute a CLI command programmatically without REPL interaction
 * @param commandLine - Full command string (e.g., "getbalance SAddr123")
 * @throws Error if command is unknown or execution fails
 */
export async function executeCommand(commandLine: string): Promise<void> {
    const trimmed = commandLine.trim();
    if (!trimmed) {
        return;
    }

    const [cmd, ...args] = splitArgs(trimmed);
    const def = getCommand(cmd);

    if (!def) {
        throw new Error(`Unknown command: ${cmd}`);
    }

    try {
        await def.handler(args);
    } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        throw new Error(`Command '${cmd}' failed: ${errorMsg}`);
    }
}

/**
 * Execute multiple commands in sequence
 * @param commands - Array of command strings to execute
 * @param options - Execution options
 */
export async function executeScript(
    commands: string[],
    options: {
        logCommands?: boolean;
        stopOnError?: boolean;
        delayMs?: number;
    } = {}
): Promise<void> {
    const {
        logCommands = true,
        stopOnError = true,
        delayMs = 0
    } = options;

    for (let i = 0; i < commands.length; i++) {
        const cmdLine = commands[i];

        if (logCommands) {
            printLine(`\n[SCRIPT ${i + 1}/${commands.length}] Executing: ${cmdLine}`);
        }

        try {
            await executeCommand(cmdLine);

            // Optional delay between commands
            if (delayMs > 0 && i < commands.length - 1) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        } catch (e) {
            const errorMsg = e instanceof Error ? e.message : String(e);
            printError(`[SCRIPT ERROR] ${errorMsg}`);

            if (stopOnError) {
                throw e;
            }
        }
    }

    if (logCommands) {
        printLine(`\n[SCRIPT] Completed ${commands.length} commands`);
    }
}
