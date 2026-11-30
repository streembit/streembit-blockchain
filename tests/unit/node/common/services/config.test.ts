// tests/unit/node/common/services/config.test.ts
// Test setup: Uses runtime-generated keypairs and config file; each test rewrites the file and calls reloadConfig()

import * as path from 'path';
import * as fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment, TEST_GENESIS_TIMESTAMP } from '../../../../setup/testEnv';

import {
    reloadConfig,
    initConfig,
    resetConfigForTesting,
    GetPeers,
    ChainId,
    GetNodeIdentity,
    RestConfig,
    Sets,
    SetDeadlineMs,
    Network,
    GetBootstrapPolicy,
    GetBootstrapPolicyFile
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
        // A valid testnet config names a registry policy: local mode is refused there before the comparison
        config.network = 'testnet';
        config.policyMode = 'registry';
        config.policyFile = 'testnet-1';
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

// The policy file the config names: policyMode and policyFile are checked when the config is read, the file
// itself when it is first used (GetBootstrapPolicyFile).
describe('config service policy file', () => {
    const POLICY_SUITE = 'config-policyfile';
    const policyConfigPath = path.resolve(__dirname, `../../../../fixtures/${POLICY_SUITE}-testconfig-runtime.json`);
    const policyPath = path.resolve(__dirname, `../../../../fixtures/${POLICY_SUITE}-policy.json`);

    /** Read the config file again, as a node start does; the policy file is loaded again at its next use */
    function restart(): void {
        resetConfigForTesting();
        initConfig({ configPath: policyConfigPath });
    }

    function editConfig(edit: (config: any) => void): void {
        const config = JSON.parse(fs.readFileSync(policyConfigPath, 'utf8'));
        edit(config);
        fs.writeFileSync(policyConfigPath, JSON.stringify(config, null, 2), 'utf8');
    }

    function editPolicy(edit: (file: any) => void): void {
        const file = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
        edit(file);
        fs.writeFileSync(policyPath, JSON.stringify(file, null, 2), 'utf8');
    }

    beforeEach(() => {
        setupTests(POLICY_SUITE);
    });

    afterAll(() => {
        cleanupTestEnvironment(POLICY_SUITE);
    });

    it('local mode loads the file the config names and GetBootstrapPolicy returns its policy', () => {
        const file = GetBootstrapPolicyFile();
        expect(file.name).toBe(`${POLICY_SUITE}-policy`);
        expect(file.network).toBe('devnet');
        expect(file.chainId).toBe(ChainId());
        expect(file.genesisTimestamp).toBe(TEST_GENESIS_TIMESTAMP);
        expect(file.policy.accountableNode.publicKey).toBe(GetNodeIdentity().publicKey);
        expect(GetBootstrapPolicy()).toEqual(file.policy);
    });

    it('registry mode loads the published devnet-1 policy from the installed registry package', () => {
        editConfig(config => { config.policyMode = 'registry'; config.policyFile = 'devnet-1'; });
        restart();
        const file = GetBootstrapPolicyFile();
        expect(file.name).toBe('devnet-1');
        expect(file.network).toBe('devnet');
        expect(file.genesisTimestamp).toBe(1795778846000);
        expect(file.policy.validators.map(v => v.validatorId)).toEqual(['validator1', 'validator2']);
    });

    it('registry mode refuses a policy name the registry package does not hold', () => {
        editConfig(config => { config.policyMode = 'registry'; config.policyFile = 'devnet-999'; });
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('not found in the installed streembit-blockchain-registry package');
    });

    it('refuses a config without policyMode, with an unknown mode or without policyFile, when the config is read', () => {
        editConfig(config => { delete config.policyMode; });
        expect(() => restart()).toThrow('policyMode');

        editConfig(config => { config.policyMode = 'file'; });
        expect(() => restart()).toThrow('must be "local" or "registry"');

        editConfig(config => { config.policyMode = 'local'; delete config.policyFile; });
        expect(() => restart()).toThrow('policyFile is required');
    });

    it('refuses local mode on testnet and mainnet when the config is read; registry mode is accepted there', () => {
        for (const network of ['testnet', 'mainnet']) {
            editConfig(config => { config.network = network; config.policyMode = 'local'; config.policyFile = policyPath; });
            expect(() => restart()).toThrow('allowed on devnet only');

            editConfig(config => { config.policyMode = 'registry'; config.policyFile = `${network}-1`; });
            restart();
            expect(Network()).toBe(network);
        }
    });

    it('refuses a local file that is missing or is not JSON', () => {
        fs.writeFileSync(policyPath, '{ "name": ', 'utf8');
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('cannot be read as JSON');

        fs.unlinkSync(policyPath);
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('Policy file not found');
    });

    it('refuses a file whose name, network or chain id is not the expected one', () => {
        editPolicy(file => { file.name = 'another-policy'; });
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('is not the name of the file');

        editPolicy(file => { file.name = `${POLICY_SUITE}-policy`; file.network = 'testnet'; });
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('it is for network "testnet"');

        editPolicy(file => { file.network = 'devnet'; file.chainId = 1; });
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('it is for chain id 1');
    });

    it('refuses an invalid policy and a genesis timestamp that is not a positive integer', () => {
        editPolicy(file => { file.policy.approvalThreshold = 3; });
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('policy.approvalThreshold');

        editPolicy(file => { file.policy.approvalThreshold = 2; file.policy.validators.pop(); });
        restart();
        expect(() => GetBootstrapPolicyFile()).toThrow('must list at least 2 validators');

        setupTests(POLICY_SUITE);
        for (const timestamp of [0, -1, 1.5, '1640000000000', undefined]) {
            editPolicy(file => { file.genesisTimestamp = timestamp; });
            restart();
            expect(() => GetBootstrapPolicyFile()).toThrow('genesisTimestamp');
        }
    });

    it('a reload that changes policyMode or policyFile is rejected', () => {
        editConfig(config => { config.policyFile = 'another-policy.json'; });
        let result = reloadConfig();
        expect(result.ok === false && result.reason.includes('policyFile')).toBe(true);

        editConfig(config => { config.policyMode = 'registry'; config.policyFile = 'devnet-1'; });
        result = reloadConfig();
        expect(result.ok === false && result.reason.includes('policyMode')).toBe(true);
    });
});
