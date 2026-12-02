/**
 * The operator command channel of a node: the base of the channels by operating system.
 *
 * The node listens on a local socket and nowhere else: no port exists, so the channel cannot be reached from the
 * network whatever the config says. On Linux the socket is a file and its owner and mode decide who may connect
 * (UnixCommandChannel); on Windows, the development system, Node offers a named pipe in its place
 * (WindowsCommandChannel). What travels over the socket is plain HTTP, unsigned: one route, POST /command/<name>
 * with a JSON object of parameters, answered with the command's result as JSON.
 *
 * The base builds its own server object, separate from the node's external server, and holds everything the
 * systems share: the listener, the route, the lookup in the command table (commands.ts) and the client side the
 * operator's script uses. A subclass supplies the address, what must be done before listening and after it.
 */

import { request as httpRequest } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';

import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { registerErrorAnswer } from '../rest/utils/error-answer';
import { getCommand, listCommands, type CommandParams } from './commands';

const COMMAND_ROUTE = '/command/:name';
// A command answers from memory or after a short operation; a node that does not answer in this time is reported
const COMMAND_TIMEOUT_MS = 30_000;

/** The node's answer to a command: the HTTP status and the JSON body */
export interface CommandAnswer {
    status: number;
    body: unknown;
}

export abstract class CommandChannel {
    private server: FastifyInstance | null = null;

    /** socketPath is the commandSocket value of the config */
    constructor(protected readonly socketPath: string) { }

    /** What the node listens on and the script connects to */
    public abstract address(): string;

    /** Before listening: make the address free, or throw when it cannot be used */
    protected abstract prepare(): Promise<void>;

    /** After listening: limit who may connect */
    protected abstract secure(): Promise<void>;

    /** Build the server with its one route, without listening */
    public build(): FastifyInstance {
        const fastify = Fastify({ logger: false });
        registerErrorAnswer(fastify, 'CommandChannel');

        fastify.post<{ Params: { name: string }; Body: unknown }>(COMMAND_ROUTE, async (request) => {
            const command = getCommand(request.params.name);
            if (!command) {
                throw new AppError(ErrorCode.ERR_KEY_NOT_FOUND, `Unknown command ${request.params.name}; the commands of this node: ${listCommands().map(c => c.name).join(', ')}`);
            }
            const body = request.body;
            const params: CommandParams = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as CommandParams : {};
            logger.info(`[CommandChannel] command ${command.name}`);
            return command.handler(params);
        });

        return fastify;
    }

    public async start(): Promise<void> {
        if (this.server) {
            return;
        }
        await this.prepare();
        const fastify = this.build();
        await fastify.listen({ path: this.address() });
        this.server = fastify;
        await this.secure();
    }

    /** Stop listening; on Linux this removes the socket file */
    public async stop(): Promise<void> {
        if (!this.server) {
            return;
        }
        await this.server.close();
        this.server = null;
    }

    /** The client side: send one command to the node listening on this channel's address and return its answer */
    public send(name: string, params: CommandParams = {}): Promise<CommandAnswer> {
        const data = JSON.stringify(params);
        return new Promise<CommandAnswer>((resolve, reject) => {
            const request = httpRequest({
                socketPath: this.address(),
                method: 'POST',
                path: `/command/${encodeURIComponent(name)}`,
                headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
                timeout: COMMAND_TIMEOUT_MS
            }, (response) => {
                let text = '';
                response.setEncoding('utf8');
                response.on('data', (chunk: string) => { text += chunk; });
                response.on('end', () => {
                    let body: unknown = text;
                    try {
                        body = text.length > 0 ? JSON.parse(text) : null;
                    } catch {
                        // not JSON: the text itself is the answer
                    }
                    resolve({ status: response.statusCode ?? 0, body });
                });
            });
            request.on('timeout', () => { request.destroy(new Error(`no answer within ${COMMAND_TIMEOUT_MS} ms`)); });
            request.on('error', reject);
            request.end(data);
        });
    }
}
