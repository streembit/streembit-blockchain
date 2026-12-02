/**
 * Operator command channel: entry point.
 *
 * The node listens for its operator's commands on a local socket named by commandSocket in the config; without
 * that value the node takes no commands. The channel of the operating system is chosen here: a Unix domain socket
 * on Linux, a named pipe on Windows. The operator's script (scripts/command/nodecmd.ts) sends a command through
 * sendCommand with the commandSocket value of the same config file, which gives the same address. The script is
 * a separate process without the node's key, so its side takes the socket path as a value and loads no config.
 */

import { CommandSocket } from '../../common/services/config';
import { logger } from '../../common/util/logger';
import type { CommandChannel, CommandAnswer } from './CommandChannel';
import { UnixCommandChannel } from './UnixCommandChannel';
import { WindowsCommandChannel } from './WindowsCommandChannel';
import { registerCommands, listCommands, type CommandParams } from './commands';

export type { CommandAnswer } from './CommandChannel';

let channel: CommandChannel | null = null;

/** The channel of this operating system for a commandSocket value */
export function createCommandChannel(socketPath: string): CommandChannel {
    return process.platform === 'win32' ? new WindowsCommandChannel(socketPath) : new UnixCommandChannel(socketPath);
}

/** Start listening for operator commands, when the config names a command socket */
export async function startCommandChannel(): Promise<void> {
    if (channel) {
        return;
    }
    const socketPath = CommandSocket();
    if (!socketPath) {
        logger.info('[CommandChannel] No commandSocket in the config: this node takes no operator commands');
        return;
    }
    const created = createCommandChannel(socketPath);
    registerCommands();
    await created.start();
    channel = created;
    logger.info(`[CommandChannel] Listening for operator commands on ${created.address()}: ${listCommands().map(c => c.name).join(', ')}`);
}

export async function stopCommandChannel(): Promise<void> {
    if (!channel) {
        return;
    }
    await channel.stop();
    channel = null;
    logger.info('[CommandChannel] Stopped');
}

/** The address a node with this commandSocket value listens on */
export function commandChannelAddress(socketPath: string): string {
    return createCommandChannel(socketPath).address();
}

/** The operator's side: send one command to the node listening for this commandSocket value and return its answer */
export async function sendCommand(socketPath: string, name: string, params: CommandParams = {}): Promise<CommandAnswer> {
    return createCommandChannel(socketPath).send(name, params);
}
