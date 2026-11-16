/**
 * Logging service for the blockchain node, built on Pino (https://getpino.io).
 * Service pattern: import `logger` and use it directly.
 *
 *   - `logger` writes JSON lines to stdout until `initLogger` runs.
 *   - `initLogger` adds the sinks: stdout, the log file and Better Stack.
 *   - Sinks run as Pino transports in a worker thread, so writing never blocks the node.
 *   - The log file is `LOG_DIR` (default `./logs`) + `LOG_FILE` or `LoggerOptions.logFile`, a base name without extension.
 *     pino-roll (https://github.com/mcollina/pino-roll) names the files `<base>.1.log`, `<base>.2.log`, ... and rotates
 *     at `LoggerOptions.maxFileSize` (default 50m), keeping `LoggerOptions.maxFileCount` (default 20) rotated files.
 *   - Better Stack (https://betterstack.com/docs/logs/javascript/pino) is on when `BETTERSTACK_INGEST_URL`
 *     and `BETTERSTACK_SOURCE_TOKEN` are set and the sink is not excluded by `LoggerOptions.sinks`.
 *   - Every line carries `host`, the machine hostname, so the lines of several nodes sent to one Better Stack
 *     source can be filtered per node. A caller field named `host` is renamed to `field_host`.
 *   - The level comes from `LoggerOptions.level`, `LOGLEVEL`, or `NODE_ENV` (`info` in production, `debug` otherwise).
 *     The config service applies the config file's `logLevel` on top of it.
 */

import pino from 'pino';
import * as os from 'node:os';
import * as path from 'node:path';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace';

export enum TLogSink {
    Console = 'console',
    File = 'file',
    BetterStack = 'betterstack'
}

export interface LogFields {
    // structured kv pairs; values must be JSON-serializable
    [key: string]: unknown;
}

export interface LoggerOptions {
    level?: LogLevel;
    sinks?: TLogSink[];
    logDirectory?: string;
    logFile?: string;
    // pino-roll size: a number with an optional k, m or g unit
    maxFileSize?: string;
    maxFileCount?: number;
}

export interface Logger {
    level(): LogLevel;
    setLevel(l: LogLevel): void;

    error(msg: string, fields?: LogFields): void;
    warn(msg: string, fields?: LogFields): void;
    info(msg: string, fields?: LogFields): void;
    debug(msg: string, fields?: LogFields): void;
    trace(msg: string, fields?: LogFields): void;

    // Waits until every sink has written what was logged so far
    flush(): Promise<void>;
    // Flushes and closes the sinks; call it before process.exit so the file and Better Stack receive the last lines
    dispose(): Promise<void>;
}

const LOG_LEVELS: readonly LogLevel[] = ['error', 'warn', 'info', 'debug', 'trace'];

// Field names whose values are never logged
const SENSITIVE_KEY = /pass|secret|token|priv|seed/i;

// Pino owns these line keys; a field with one of these names is renamed so it cannot replace the numeric level or the host
const RESERVED_KEYS = ['level', 'time', 'msg', 'host'];

// Log file rotation defaults for callers that do not pass the options, such as scripts and tests
const DEFAULT_MAX_FILE_SIZE = '50m';
const DEFAULT_MAX_FILE_COUNT = 20;

// Closing the transports waits for Better Stack's final upload at most this long
const DISPOSE_TIMEOUT_MS = 5000;

function defaultLevel(): LogLevel {
    const env = process.env.LOGLEVEL as LogLevel | undefined;
    if (env && LOG_LEVELS.includes(env)) {
        return env;
    }
    return process.env.NODE_ENV === 'production' ? 'info' : 'debug';
}

function resolveLogDirectory(options?: LoggerOptions): string {
    const dir = options?.logDirectory?.trim() || process.env.LOG_DIR?.trim() || 'logs';
    return path.isAbsolute(dir) ? dir : path.resolve(process.cwd(), dir);
}

function resolveLogFilePath(options?: LoggerOptions): string {
    const fileName = options?.logFile?.trim() || process.env.LOG_FILE?.trim() || `streembit-${process.pid}`;
    return path.isAbsolute(fileName) ? fileName : path.join(resolveLogDirectory(options), fileName);
}

// Makes a field value JSON-safe: BigInt, byte arrays, errors, circular references and sensitive keys at any depth
function safeSerialize(value: unknown, seen = new WeakSet<object>()): unknown {
    if (value === null || value === undefined) {
        return value;
    }

    if (typeof value === 'bigint') {
        return value.toString();
    }

    if (typeof value !== 'object') {
        return value;
    }

    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);

    if (value instanceof Uint8Array) {
        return 'b64:' + Buffer.from(value).toString('base64');
    }

    if (value instanceof Error) {
        const frames = (value.stack || '').split('\n').slice(0, 9).join('\n');
        return { name: value.name, message: value.message, stack: frames };
    }

    if (Array.isArray(value)) {
        return value.map(item => safeSerialize(item, seen));
    }

    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
        const sanitizedKey = key.replace(/[^a-zA-Z0-9_\-.]/g, '_');
        result[sanitizedKey] = SENSITIVE_KEY.test(key) ? '***' : safeSerialize(val, seen);
    }
    return result;
}

// Every target gets the lowest level; the logger's own level does the filtering, so setLevel works at runtime
function buildTargets(options?: LoggerOptions): pino.TransportTargetOptions[] {
    const requested = options?.sinks;
    const wants = (sink: TLogSink): boolean => !requested || requested.includes(sink);
    const targets: pino.TransportTargetOptions[] = [];

    if (wants(TLogSink.Console)) {
        targets.push({ target: 'pino/file', level: 'trace', options: { destination: 1 } });
    }

    if (wants(TLogSink.File)) {
        const size = options?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
        const count = options?.maxFileCount ?? DEFAULT_MAX_FILE_COUNT;
        targets.push({ target: 'pino-roll', level: 'trace', options: { file: resolveLogFilePath(options), size, limit: { count }, mkdir: true } });
    }

    const endpoint = process.env.BETTERSTACK_INGEST_URL?.trim();
    const sourceToken = process.env.BETTERSTACK_SOURCE_TOKEN?.trim();
    if (requested?.includes(TLogSink.BetterStack) && (!endpoint || !sourceToken)) {
        throw new Error('Logger init: the betterstack sink needs BETTERSTACK_INGEST_URL and BETTERSTACK_SOURCE_TOKEN');
    }
    if (wants(TLogSink.BetterStack) && endpoint && sourceToken) {
        targets.push({ target: '@logtail/pino', level: 'trace', options: { sourceToken, options: { endpoint } } });
    }

    if (targets.length === 0) {
        throw new Error('Logger init: no valid sinks specified');
    }

    return targets;
}

const PINO_OPTIONS: pino.LoggerOptions = {
    // The level stays numeric: the transport worker filters each line by its numeric level
    timestamp: pino.stdTimeFunctions.isoTime,
    base: { host: os.hostname() }
};

class LoggerImpl implements Logger {
    private pinoLogger: pino.Logger;
    private transport: ReturnType<typeof pino.transport> | null = null;

    constructor() {
        this.pinoLogger = pino({ ...PINO_OPTIONS, level: defaultLevel() }, pino.destination({ dest: 1, sync: true }));
    }

    configure(options: LoggerOptions = {}): void {
        const level = options.level ?? this.level();
        const transport = pino.transport({ targets: buildTargets(options) });
        transport.on('error', (err: unknown) => {
            console.error(`[Logger] transport error: ${err instanceof Error ? err.message : String(err)}`);
        });
        this.pinoLogger = pino({ ...PINO_OPTIONS, level }, transport);
        this.transport = transport;
    }

    level(): LogLevel {
        return this.pinoLogger.level as LogLevel;
    }

    setLevel(l: LogLevel): void {
        this.pinoLogger.level = l;
    }

    private log(level: LogLevel, msg: string, fields?: LogFields): void {
        if (!this.pinoLogger.isLevelEnabled(level)) {
            return;
        }
        if (fields) {
            const data = safeSerialize(fields) as Record<string, unknown>;
            for (const key of RESERVED_KEYS) {
                if (key in data) {
                    data['field_' + key] = data[key];
                    delete data[key];
                }
            }
            this.pinoLogger[level](data, msg);
        } else {
            this.pinoLogger[level](msg);
        }
    }

    error(msg: string, fields?: LogFields): void {
        this.log('error', msg, fields);
    }

    warn(msg: string, fields?: LogFields): void {
        this.log('warn', msg, fields);
    }

    info(msg: string, fields?: LogFields): void {
        this.log('info', msg, fields);
    }

    debug(msg: string, fields?: LogFields): void {
        this.log('debug', msg, fields);
    }

    trace(msg: string, fields?: LogFields): void {
        this.log('trace', msg, fields);
    }

    async flush(): Promise<void> {
        await new Promise<void>(resolve => this.pinoLogger.flush(() => resolve()));
    }

    async dispose(): Promise<void> {
        const transport = this.transport;
        if (!transport) {
            await this.flush();
            return;
        }
        this.transport = null;
        // The transport's close uploads the queued Better Stack lines, so the node waits for it with a time limit
        const closed = new Promise<void>(resolve => {
            transport.once('close', () => resolve());
            transport.end();
        });
        const timeout = new Promise<void>(resolve => setTimeout(resolve, DISPOSE_TIMEOUT_MS).unref());
        await Promise.race([closed, timeout]);
        this.pinoLogger = pino({ ...PINO_OPTIONS, level: this.level() }, pino.destination({ dest: 1, sync: true }));
    }
}

const singletonLogger = new LoggerImpl();

export function initLogger(opts?: LoggerOptions): void {
    if (!opts) {
        return;
    }

    singletonLogger.configure(opts);
}

export const logger: Logger = singletonLogger;
