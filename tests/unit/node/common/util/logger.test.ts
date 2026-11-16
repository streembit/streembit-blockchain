/**
 * Unit tests for common/util/logger.ts
 * Checks the fields every written line carries, the reserved key protection and the size rotation
 */

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { logger, initLogger, TLogSink } from '../../../../../node/src/common/util/logger';

// pino-roll names the files <base>.<n>.log
function rolledFiles(dir: string, base: string): string[] {
    return fs.readdirSync(dir).filter(f => f.startsWith(base + '.') && f.endsWith('.log')).sort();
}

function readLines(dir: string, file: string): Record<string, unknown>[] {
    return fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter(l => l.length > 0).map(l => JSON.parse(l));
}

describe('Logger - written line fields', () => {
    const logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'streembit-logger-test-'));
    const logFile = 'fields';
    let files: string[] = [];
    let lines: Record<string, unknown>[] = [];

    beforeAll(async () => {
        initLogger({ level: 'info', sinks: [TLogSink.File], logDirectory, logFile });
        logger.info('host field test', { host: 'caller-value', nodeId: 'n1' });
        logger.debug('filtered out');
        await logger.dispose();
        files = rolledFiles(logDirectory, logFile);
        lines = files.length > 0 ? readLines(logDirectory, files[0]) : [];
    });

    afterAll(() => {
        // Back to the test environment's logger: console only, errors only
        initLogger({ level: 'error', sinks: [TLogSink.Console] });
        fs.rmSync(logDirectory, { recursive: true, force: true });
    });

    it('writes one rolled file named <base>.1.log', () => {
        expect(files).toEqual(['fields.1.log']);
    });

    it('writes one line per enabled call', () => {
        expect(lines.length).toBe(1);
        expect(lines[0].msg).toBe('host field test');
        expect(lines[0].level).toBe(30);
    });

    it('carries the machine hostname as host', () => {
        expect(lines[0].host).toBe(os.hostname());
    });

    it('renames a caller field named host so it cannot replace the hostname', () => {
        expect(lines[0].field_host).toBe('caller-value');
        expect(lines[0].nodeId).toBe('n1');
    });
});

describe('Logger - size rotation', () => {
    const logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'streembit-logger-roll-'));
    const logFile = 'roll';
    let files: string[] = [];

    beforeAll(async () => {
        // 1k files, 2 rotated files kept. pino-roll rolls after the write that reaches the limit, so each batch
        // is flushed to make it a separate write; 8 batches of about 1.2k each need several files
        initLogger({ level: 'info', sinks: [TLogSink.File], logDirectory, logFile, maxFileSize: '1k', maxFileCount: 2 });
        for (let batch = 0; batch < 8; batch++) {
            for (let i = 0; i < 10; i++) {
                logger.info(`rotation test line ${batch}-${i} ${'x'.repeat(60)}`);
            }
            await logger.flush();
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        await logger.dispose();
        files = rolledFiles(logDirectory, logFile);
    });

    afterAll(() => {
        initLogger({ level: 'error', sinks: [TLogSink.Console] });
        fs.rmSync(logDirectory, { recursive: true, force: true });
    });

    it('starts a new file when the size limit is reached', () => {
        expect(files.length > 1).toBe(true);
    });

    it('keeps at most maxFileCount rotated files plus the active one', () => {
        expect(files.length <= 3).toBe(true);
    });
});
