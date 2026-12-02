/**
 * The operator command channel on Windows, the development system: a named pipe.
 *
 * Node has no socket file on Windows; it listens on a named pipe, whose name must be under \\.\pipe\. The pipe name
 * is derived from the configured path, so one config value serves both systems and two nodes with different paths
 * get different pipes. A pipe does not persist: Windows removes it when the process ends, so nothing is cleaned
 * up before listening. A pipe has no file mode; nothing is set after listening.
 */

import { resolve } from 'node:path';

import { CommandChannel } from './CommandChannel';

const PIPE_PREFIX = '\\\\.\\pipe\\streembit-';

/** The pipe name for a configured path: the absolute path in lower case, every run of other characters as one dash */
export function windowsPipeAddress(socketPath: string): string {
    const name = resolve(socketPath).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return `${PIPE_PREFIX}${name}`;
}

export class WindowsCommandChannel extends CommandChannel {

    public address(): string {
        return windowsPipeAddress(this.socketPath);
    }

    protected async prepare(): Promise<void> {
        // A pipe leaves nothing behind
    }

    protected async secure(): Promise<void> {
        // A pipe has no file mode
    }
}
