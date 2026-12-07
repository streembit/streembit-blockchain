// cli/tests/unit/commands/crypto.test.ts
import { describe, it, expect, mock, beforeAll, afterAll } from '../../helper';
import { setupTests, cleanupTestEnvironment } from '../../setup/testEnv';
import { getCommand, registerCommand } from '../../../cli/src/commands/index';
import { generateKeys, validateKeys } from '../../../cli/src/commands/crypto';

describe('Crypto Commands', () => {
    beforeAll(() => {
        // Without a --scheme the generate command takes the scheme of the node's own key, from the config
        setupTests('cli-crypto');
        // Register commands before testing
        registerCommand(generateKeys);
        registerCommand(validateKeys);
    });
    afterAll(() => {
        cleanupTestEnvironment('cli-crypto');
    });

    describe('validate-pki-keypair', () => {
        it('should be registered', () => {
            const cmd = getCommand('validate-pki-keypair');
            expect(cmd).toBeDefined();
            expect(cmd!.name).toBe('validate-pki-keypair');
            expect(typeof cmd!.handler).toBe('function');
        });

        it('should print error when missing --public parameter', async () => {
            const consoleErrorMock = mock.method(console, 'error', () => {});

            const cmd = getCommand('validate-pki-keypair')!;
            await cmd.handler(['--private', 'somekey']);

            expect(consoleErrorMock.mock.calls.length).toBeGreaterThan(0);
            expect(consoleErrorMock.mock.calls[0].arguments[0]).toContain('Invalid key parameters');

            consoleErrorMock.mock.restore();
        });

        it('should print error when missing --private parameter', async () => {
            const consoleErrorMock = mock.method(console, 'error', () => {});

            const cmd = getCommand('validate-pki-keypair')!;
            await cmd.handler(['--public', 'somekey']);

            expect(consoleErrorMock.mock.calls.length).toBeGreaterThan(0);
            expect(consoleErrorMock.mock.calls[0].arguments[0]).toContain('Invalid key parameters');

            consoleErrorMock.mock.restore();
        });

        it('should print error when both parameters missing', async () => {
            const consoleErrorMock = mock.method(console, 'error', () => {});

            const cmd = getCommand('validate-pki-keypair')!;
            await cmd.handler([]);

            expect(consoleErrorMock.mock.calls.length).toBeGreaterThan(0);
            expect(consoleErrorMock.mock.calls[0].arguments[0]).toContain('Invalid key parameters');

            consoleErrorMock.mock.restore();
        });
    });

    describe('generate-pki-keypair', () => {
        it('should be registered', () => {
            const cmd = getCommand('generate-pki-keypair');
            expect(cmd).toBeDefined();
            expect(cmd!.name).toBe('generate-pki-keypair');
            expect(typeof cmd!.handler).toBe('function');
        });

        it('should not print error when called with no arguments', async () => {
            const consoleErrorMock = mock.method(console, 'error', () => {});
            const consoleLogMock = mock.method(console, 'log', () => {});

            const cmd = getCommand('generate-pki-keypair')!;
            await cmd.handler([]);

            // Should not print any errors (command requires no arguments)
            expect(consoleErrorMock.mock.calls.length).toBe(0);

            consoleErrorMock.mock.restore();
            consoleLogMock.mock.restore();
        });
    });
});
