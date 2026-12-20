/**
 * Operator command: sends one command to the running node of a config and prints the node's answer.
 *
 * The operator runs it on the node's own machine, as the node's user. It reads the commandSocket value of the
 * node's config file, sends the command over that socket and ends: exit code 0 when the node carried the command
 * out, 1 otherwise. It does not start the config service, opens no database and reads no key.
 *
 * Usage:
 *   CONFIG_PATH=<config file> npm run node:cmd -- <command> [name=value ...]
 *
 * Commands: status, get key=<storage key>, read-config and reload-peers on every node (get answers the value the
 * node stores under one storage key, for example get key=meta/blockcount; read-config answers the config the node
 * has loaded; reload-peers makes the node read the peers section of its config file again); set-active and
 * set-standby on a machine of the Accountable Node. An unknown command is answered by the node with the list of its
 * commands.
 */

import { existsSync } from 'node:fs';
import { readCommandSocket } from '../../node/src/common/services/config';
import { sendCommand, commandChannelAddress } from '../../node/src/api/command';

function getConfigPath(): string {
    const configPath = process.env.CONFIG_PATH || '';
    if (!configPath) {
        throw new Error('CONFIG_PATH environment variable must be set');
    }
    if (!existsSync(configPath)) {
        throw new Error(`Configuration file not found: ${configPath}`);
    }
    return configPath;
}

/** name=value arguments as the command's parameters */
function parseParams(args: string[]): Record<string, string> {
    const params: Record<string, string> = {};
    for (const arg of args) {
        const at = arg.indexOf('=');
        if (at <= 0) {
            throw new Error(`Parameter ${arg} is not written as name=value`);
        }
        params[arg.slice(0, at)] = arg.slice(at + 1);
    }
    return params;
}

async function main(): Promise<number> {
    const [command, ...rest] = process.argv.slice(2);
    if (!command) {
        throw new Error('Usage: CONFIG_PATH=<config file> npm run node:cmd -- <command> [name=value ...]');
    }
    const configPath = getConfigPath();
    const socketPath = readCommandSocket(configPath);
    if (!socketPath) {
        throw new Error(`The config ${configPath} has no commandSocket: its node takes no operator commands`);
    }

    try {
        const answer = await sendCommand(socketPath, command, parseParams(rest));
        console.log(JSON.stringify(answer.body, null, 2));
        return answer.status === 200 ? 0 : 1;
    } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'ENOENT' || code === 'ECONNREFUSED') {
            console.error(`No node is listening on ${commandChannelAddress(socketPath)}: the node of this config is not running`);
            return 1;
        }
        throw error;
    }
}

main().then((code) => process.exit(code)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
