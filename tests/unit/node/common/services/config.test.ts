// tests/unit/node/common/services/config.test.ts
// Test setup: Uses runtime-generated keypairs and config file; each test rewrites the file and calls reloadConfig()

import * as path from 'path';
import * as fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../../setup/testEnv';

import {
    reloadConfig,
    initConfig,
    resetConfigForTesting,
    GetPeers,
    ChainId,
    GetNodeIdentity,
    RestConfig,
    Sets,
    SetDeadlineMs
} from '../../../../../node/src/common/services/config';
import { logger, type LogLevel } from '../../../../../node/src/common/util/logger';

const SUITE = 'config-reload';
// Path written by initTestConfig for this suite
const configPath = path.resolve(__dirname, `../../../../fixtures/${SUITE}-testconfig-runtime.json`);

const CREATOR_PEER = { nodeId: 'creator-1', name: 'creator-1', roles: ['creator'], baseUrl: 'http://127.0.0.1:7001', publicKey: '02aa' };
const VALIDATOR_PEER = { nodeId: 'validator-0001', name: 'validator-0001', roles: ['validator'], baseUrl: 'http://127.0.0.1:7101', publicKey: '02bb' };

function readConfigFile(): any {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function writeConfigFile(config: unknown): void {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

/** The result fields without the revert function, for comparison */
function outcome(result: ReturnType<typeof reloadConfig>): unknown {
    return result.ok ? { ok: true, changed: result.changed, restartRequired: result.restartRequired } : result;
}

describe('config service reloadConfig', () => {
    let savedLevel: LogLevel;

    beforeEach(() => {
        setupTests(SUITE, { peers: [VALIDATOR_PEER] });
        savedLevel = logger.level();
    });

    afterEach(() => {
        logger.setLevel(savedLevel);
    });

    afterAll(() => {
        cleanupTestEnvironment(SUITE);
    });

    it('applies a changed logLevel and reports it', () => {
        const config = readConfigFile();
        config.logLevel = 'trace';
        writeConfigFile(config);

        const result = reloadConfig();

        expect(outcome(result)).toEqual({ ok: true, changed: ['logLevel'], restartRequired: [] });
        expect(logger.level()).toBe('trace');
    });

    it('applies a changed peers list', () => {
        const config = readConfigFile();
        config.peers = [{ ...VALIDATOR_PEER, baseUrl: 'http://127.0.0.1:7999' }, CREATOR_PEER];
        writeConfigFile(config);

        const result = reloadConfig();

        expect(outcome(result)).toEqual({ ok: true, changed: ['peers'], restartRequired: [] });
        expect(GetPeers().map((peer) => peer.baseUrl)).toEqual(['http://127.0.0.1:7999', 'http://127.0.0.1:7001']);
    });

    it('removing logLevel returns to the level the node had before the config was applied', () => {
        // Start the config with logLevel set in the file
        const config = readConfigFile();
        config.logLevel = 'trace';
        writeConfigFile(config);
        resetConfigForTesting();
        initConfig({ configPath });
        expect(logger.level()).toBe('trace');

        delete config.logLevel;
        writeConfigFile(config);

        const result = reloadConfig();

        expect(outcome(result)).toEqual({ ok: true, changed: ['logLevel'], restartRequired: [] });
        expect(logger.level()).toBe(savedLevel);
    });

    it('revert restores the previous peers and log level', () => {
        const config = readConfigFile();
        config.peers = [CREATOR_PEER];
        config.logLevel = 'trace';
        writeConfigFile(config);

        const result = reloadConfig();
        expect(result.ok).toBe(true);
        expect(GetPeers()).toEqual([CREATOR_PEER]);
        expect(logger.level()).toBe('trace');

        if (result.ok) {
            result.revert();
        }

        expect(GetPeers()).toEqual([VALIDATOR_PEER]);
        expect(logger.level()).toBe(savedLevel);
    });

    it('rejects and keeps the old config when identity changes', () => {
        const nodeId = GetNodeIdentity().nodeId;
        const config = readConfigFile();
        config.identity.nodeId = 'another-node';
        config.peers = [CREATOR_PEER];
        writeConfigFile(config);

        const result = reloadConfig();

        expect(result.ok).toBe(false);
        expect(GetNodeIdentity().nodeId).toBe(nodeId);
        expect(GetPeers()).toEqual([VALIDATOR_PEER]);
    });

    it('rejects and keeps the old config when network changes', () => {
        const config = readConfigFile();
        config.network = 'testnet';
        writeConfigFile(config);

        const result = reloadConfig();

        expect(result.ok).toBe(false);
        expect(result.ok === false && result.reason.includes('network')).toBe(true);
    });

    it('rejects and keeps the old config when chainId changes', () => {
        const config = readConfigFile();
        config.chainId = 1;
        config.logLevel = 'trace';
        writeConfigFile(config);

        const result = reloadConfig();

        expect(result.ok).toBe(false);
        expect(ChainId()).toBe(1337);
        expect(logger.level()).toBe(savedLevel);
    });

    it('rejects and keeps the old config when the file is invalid JSON', () => {
        fs.writeFileSync(configPath, '{ "version": 1, ', 'utf8');

        const result = reloadConfig();

        expect(result.ok).toBe(false);
        expect(GetPeers()).toEqual([VALIDATOR_PEER]);
    });

    it('rejects and keeps the old config when validation fails', () => {
        const config = readConfigFile();
        config.logLevel = 'verbose';
        config.peers = [CREATOR_PEER];
        writeConfigFile(config);

        const result = reloadConfig();

        expect(result.ok).toBe(false);
        expect(result.ok === false && result.reason.includes('logLevel')).toBe(true);
        expect(GetPeers()).toEqual([VALIDATOR_PEER]);
    });

    it('rejects a peers list that leaves a non-creator node without a creator peer', () => {
        // Restart the config as a validator node with a creator peer
        const config = readConfigFile();
        config.identity.role = 'validator';
        config.peers = [CREATOR_PEER];
        writeConfigFile(config);
        resetConfigForTesting();
        initConfig({ configPath });

        config.peers = [VALIDATOR_PEER];
        writeConfigFile(config);

        const result = reloadConfig();

        expect(result.ok).toBe(false);
        expect(GetPeers()).toEqual([CREATOR_PEER]);

        // Restore the creator config for the remaining tests
        initTestConfig(SUITE, { peers: [VALIDATOR_PEER] });
    });

    it('reports but does not apply a change to rest.corsOrigins', () => {
        const config = readConfigFile();
        config.rest.corsOrigins = ['https://wallet.sbrit.org'];
        writeConfigFile(config);

        const result = reloadConfig();

        expect(outcome(result)).toEqual({ ok: true, changed: [], restartRequired: ['rest.corsOrigins'] });
        expect(RestConfig().corsOrigins).toEqual([]);
    });

    it('reports a changed lookup section as restart required, since the lookup client reads it once at start', () => {
        const config = readConfigFile();
        config.lookup = { workerUrl: 'http://127.0.0.1:18090', pollMs: 10000 };
        writeConfigFile(config);

        const result = reloadConfig();

        expect(outcome(result)).toEqual({ ok: true, changed: ['lookup'], restartRequired: ['lookup'] });
    });

    it('applies a changed sets section and reports it', () => {
        expect(Sets()).toEqual({ setSize: 1, setWaitMs: 50, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: 2 });
        const config = readConfigFile();
        config.sets = { setSize: 1, setWaitMs: 80, setTimeoutMs: 700, setTxBudgetMs: 5, poolLimit: 2000, verifyWorkers: 0 };
        writeConfigFile(config);

        const result = reloadConfig();

        expect(outcome(result)).toEqual({ ok: true, changed: ['sets'], restartRequired: [] });
        expect(Sets()).toEqual({ setSize: 1, setWaitMs: 80, setTimeoutMs: 700, setTxBudgetMs: 5, poolLimit: 2000, verifyWorkers: 0 });
        expect(SetDeadlineMs(100)).toBe(1200);
    });

    it('rejects a missing sets section, a non-positive value and a negative worker count; accepts a set size above 1', () => {
        const config = readConfigFile();
        delete config.sets;
        writeConfigFile(config);
        let result = reloadConfig();
        expect(result.ok === false && result.reason.includes('"sets" section is required')).toBe(true);

        config.sets = { setSize: 1, setWaitMs: 0, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: 2 };
        writeConfigFile(config);
        result = reloadConfig();
        expect(result.ok === false && result.reason.includes('sets.setWaitMs')).toBe(true);

        config.sets = { setSize: 1, setWaitMs: 50, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: -1 };
        writeConfigFile(config);
        result = reloadConfig();
        expect(result.ok === false && result.reason.includes('sets.verifyWorkers')).toBe(true);

        config.sets = { setSize: 100, setWaitMs: 50, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: 2 };
        writeConfigFile(config);
        result = reloadConfig();
        expect(outcome(result)).toEqual({ ok: true, changed: ['sets'], restartRequired: [] });
        expect(Sets().setSize).toBe(100);
        expect(SetDeadlineMs(100)).toBe(800);
    });
});
