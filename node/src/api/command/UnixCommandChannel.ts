/**
 * The operator command channel on Linux: a Unix domain socket, a file in the file system.
 *
 * - The address is the configured path. Its folder must exist and belong to the node's user (on a server the
 *   deployment creates it).
 * - A socket file persists until it is removed: Node removes it when the server closes, but the file of a process
 *   that crashed stays and would refuse the next start. Before listening the channel therefore removes a file that
 *   nothing answers on, and refuses to start when another process answers on it.
 * - The file's owner and mode decide who may send commands. The mode is set to owner only right after listening,
 *   so it does not depend on the process's umask.
 */

import { existsSync } from 'node:fs';
import { chmod, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { resolve } from 'node:path';

import { logger } from '../../common/util/logger';
import { CommandChannel } from './CommandChannel';

// The system limit of a socket path: 107 bytes on Linux, 103 on macOS; the lower one is used
const MAX_SOCKET_PATH_BYTES = 103;
// The node's user only (and root)
const SOCKET_FILE_MODE = 0o600;
const CONNECT_PROBE_MS = 1_000;

/** The address of the socket for a configured path: the absolute path */
export function unixSocketAddress(socketPath: string): string {
    return resolve(socketPath);
}

/** True when a process accepts a connection on the socket file */
function answers(address: string): Promise<boolean> {
    return new Promise<boolean>((done) => {
        const socket = connect(address);
        const finish = (result: boolean): void => {
            socket.destroy();
            done(result);
        };
        socket.setTimeout(CONNECT_PROBE_MS, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

export class UnixCommandChannel extends CommandChannel {

    public address(): string {
        return unixSocketAddress(this.socketPath);
    }

    protected async prepare(): Promise<void> {
        const address = this.address();
        if (Buffer.byteLength(address) > MAX_SOCKET_PATH_BYTES) {
            throw new Error(`The command socket path ${address} is longer than ${MAX_SOCKET_PATH_BYTES} bytes, the limit of a socket path`);
        }
        if (!existsSync(address)) {
            return;
        }
        if (await answers(address)) {
            throw new Error(`Another process is listening on the command socket ${address}: this node is already running, or two nodes share one commandSocket`);
        }
        await unlink(address);
        logger.info(`[CommandChannel] removed the socket file ${address} left by a process that did not stop normally`);
    }

    protected async secure(): Promise<void> {
        await chmod(this.address(), SOCKET_FILE_MODE);
    }
}
