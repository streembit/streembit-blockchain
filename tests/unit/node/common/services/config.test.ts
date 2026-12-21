// tests/unit/node/common/services/config.test.ts
// Test setup: Uses runtime-generated keypairs and config file; a test rewrites the file and reads it again as a
// node start does. The config is read once at start: a changed file takes effect at the next start only, except its
// peers section, which ReloadPeers reads again. LoadedConfig returns the config the node runs with.

import * as path from 'path';
import * as fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment, TEST_GENESIS_TIMESTAMP } from '../../../../setup/testEnv';
import { createKeyPair, encodePublicKey, encodeSecret, decodePublicKey, configuredNetwork, configuredChainId } from 'streembit-bc-sdk';
import { SCHEME_ED25519_MLDSA65, SCHEME_ED25519, CHAIN_ID, NETWORK_VERSION } from 'streembit-bc-types';

import {
    initConfig,
    resetConfigForTesting,
    GetPeers,
    ReloadPeers,
    LoadedConfig,
    ChainId,
    Version,
    GetNodeIdentity,
    Sets,
    SetDeadlineMs,
    Network,
    GetBootstrapPolicy,
    GetBootstrapPolicyFile,
    GetContractInput,
    EtcdLease,
    ClusterSelfUrl
} from '../../../../../node/src/common/services/config';
import { logger, type LogLevel } from '../../../../../node/src/common/util/logger';

const SUITE = 'config-start';
// Path written by initTestConfig for this suite
const configPath = path.resolve(__dirname, `../../../../fixtures/${SUITE}-testconfig-runtime.json`);
// The policy file the suite's config names, written by initTestConfig
const startPolicyPath = path.resolve(__dirname, `../../../../fixtures/${SUITE}-policy.json`);

const CREATOR_PEER = { nodeId: 'creator-1', name: 'creator-1', roles: ['creator'], baseUrl: 'http://127.0.0.1:7001', publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };
const VALIDATOR_PEER = { nodeId: 'validator-0001', name: 'validator-0001', roles: ['validator'], baseUrl: 'http://127.0.0.1:7101', publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };
/** A peer as the config service returns it: its public key string read into the key object */
function asLoaded(peer: typeof CREATOR_PEER): unknown {
    return { ...peer, publicKey: decodePublicKey(peer.publicKey) };
}

function readConfigFile(): any {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function writeConfigFile(config: unknown): void {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

/** Read the config file again, as a node start does */
function start(): void {
    resetConfigForTesting();
    initConfig({ configPath });
}

describe('config service at start', () => {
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

    it('applies the logLevel of the config file', () => {
        const config = readConfigFile();
        config.logLevel = 'trace';
        writeConfigFile(config);

        start();

        expect(logger.level()).toBe('trace');
    });

    it('reads the peers list of the config file', () => {
        const config = readConfigFile();
        config.peers = [{ ...VALIDATOR_PEER, baseUrl: 'http://127.0.0.1:7999' }, CREATOR_PEER];
        writeConfigFile(config);

        start();

        expect(GetPeers().map((peer) => peer.baseUrl)).toEqual(['http://127.0.0.1:7999', 'http://127.0.0.1:7001']);
    });

    it('a changed file has no effect on the running config', () => {
        const config = readConfigFile();
        config.peers = [CREATOR_PEER];
        writeConfigFile(config);

        expect(GetPeers()).toEqual([asLoaded(VALIDATOR_PEER)]);
    });

    it('ReloadPeers reads the peers section again and answers the node ids added, changed and removed', () => {
        const added = { ...CREATOR_PEER, nodeId: 'mirror-1', name: 'mirror-1', roles: ['mirror'] };
        const config = readConfigFile();
        config.peers = [VALIDATOR_PEER, CREATOR_PEER];
        writeConfigFile(config);
        start();

        config.peers = [{ ...VALIDATOR_PEER, baseUrl: 'http://127.0.0.1:7999' }, added];
        writeConfigFile(config);

        expect(ReloadPeers()).toEqual({ added: ['mirror-1'], changed: ['validator-0001'], removed: ['creator-1'] });
        expect(GetPeers()).toEqual([asLoaded({ ...VALIDATOR_PEER, baseUrl: 'http://127.0.0.1:7999' }), asLoaded(added)]);

        // The same file again: nothing changed
        expect(ReloadPeers()).toEqual({ added: [], changed: [], removed: [] });
    });

    it('ReloadPeers reads nothing but the peers', () => {
        const config = readConfigFile();
        const setSize = Sets().setSize;
        config.sets.setSize = setSize + 5;
        config.peers = [CREATOR_PEER];
        writeConfigFile(config);

        expect(ReloadPeers()).toEqual({ added: ['creator-1'], changed: [], removed: ['validator-0001'] });
        expect(Sets().setSize).toBe(setSize);
    });

    it('ReloadPeers refuses a peers section that fails a check of the start, and the running list stays', () => {
        const config = readConfigFile();
        config.peers = [{ ...CREATOR_PEER, publicKey: 'not a key' }];
        writeConfigFile(config);
        expect(() => ReloadPeers()).toThrow('peers[0].publicKey');
        expect(GetPeers()).toEqual([asLoaded(VALIDATOR_PEER)]);

        // A validator must keep another node with the creator role and a baseUrl
        const validatorConfig = readConfigFile();
        validatorConfig.identity.role = 'validator';
        validatorConfig.peers = [CREATOR_PEER];
        writeConfigFile(validatorConfig);
        start();
        validatorConfig.peers = [VALIDATOR_PEER];
        writeConfigFile(validatorConfig);
        expect(() => ReloadPeers()).toThrow('cannot sync without an Accountable Node peer');
        expect(GetPeers()).toEqual([asLoaded(CREATOR_PEER)]);
    });

    it('LoadedConfig answers the running config in the layout of the file: public key strings, resolved values, the peers as last read', () => {
        const file = readConfigFile();
        const loaded = LoadedConfig() as any;
        expect(loaded.identity).toEqual(file.identity);
        expect(loaded.peers).toEqual([VALIDATOR_PEER]);
        expect(loaded.sets).toEqual(file.sets);
        expect(loaded.dataDir).toBe(path.resolve(process.cwd(), file.dataDir));
        expect(loaded.chainId).toBe(ChainId());

        file.peers = [CREATOR_PEER];
        writeConfigFile(file);
        expect((LoadedConfig() as any).peers).toEqual([VALIDATOR_PEER]);
        ReloadPeers();
        expect((LoadedConfig() as any).peers).toEqual([CREATOR_PEER]);
    });

    it('refuses a file that is invalid JSON', () => {
        fs.writeFileSync(configPath, '{ "version": 1, ', 'utf8');

        expect(() => start()).toThrow();
    });

    it('refuses a config that fails the validation', () => {
        const config = readConfigFile();
        config.logLevel = 'verbose';
        writeConfigFile(config);

        expect(() => start()).toThrow('logLevel');
    });

    it('registers the network and the chain id of the policy file with the SDK', () => {
        expect(configuredNetwork()).toBe('devnet');
        expect(configuredChainId()).toBe(CHAIN_ID.DEVNET_1);
        expect(ChainId()).toBe(CHAIN_ID.DEVNET_1);
        expect(Version()).toBe(NETWORK_VERSION.devnet);
    });

    it('takes the chain id of the policy file when it is one of the network, and refuses any other', () => {
        const policy = JSON.parse(fs.readFileSync(startPolicyPath, 'utf8'));
        policy.chainId = CHAIN_ID.DEVNET_2;
        fs.writeFileSync(startPolicyPath, JSON.stringify(policy, null, 2), 'utf8');
        start();
        expect(ChainId()).toBe(CHAIN_ID.DEVNET_2);
        expect(configuredChainId()).toBe(CHAIN_ID.DEVNET_2);

        policy.chainId = CHAIN_ID.MAINNET;
        fs.writeFileSync(startPolicyPath, JSON.stringify(policy, null, 2), 'utf8');
        expect(() => start()).toThrow('Unknown chain id');
    });

    it('a network or a chain id written in the config file is not read', () => {
        const config = readConfigFile();
        config.network = 'mainnet';
        config.chainId = CHAIN_ID.MAINNET;
        writeConfigFile(config);
        start();
        expect(Network()).toBe('devnet');
        expect(ChainId()).toBe(CHAIN_ID.DEVNET_1);
        expect((LoadedConfig() as any).network).toBe('devnet');
        expect((LoadedConfig() as any).chainId).toBe(CHAIN_ID.DEVNET_1);
    });

    it('refuses a node key of a signature scheme the protocol version of the network does not accept', () => {
        const pair = createKeyPair(SCHEME_ED25519);
        process.env.PRIVKEY_NODE_001 = encodeSecret(pair);
        const config = readConfigFile();
        config.identity.publicKey = encodePublicKey(pair);
        writeConfigFile(config);

        expect(() => start()).toThrow('is not accepted by protocol version');
    });

    it('refuses a peers list that leaves a non-creator node without a creator peer', () => {
        const config = readConfigFile();
        config.identity.role = 'validator';
        config.peers = [CREATOR_PEER];
        writeConfigFile(config);
        start();
        expect(GetPeers()).toEqual([asLoaded(CREATOR_PEER)]);

        config.peers = [VALIDATOR_PEER];
        writeConfigFile(config);

        expect(() => start()).toThrow();
    });

    it('reads the sets section; the set deadline follows it', () => {
        expect(Sets()).toEqual({ setSize: 1, setWaitMs: 50, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: 2 });
        const config = readConfigFile();
        config.sets = { setSize: 1, setWaitMs: 80, setTimeoutMs: 700, setTxBudgetMs: 5, poolLimit: 2000, verifyWorkers: 0 };
        writeConfigFile(config);

        start();

        expect(Sets()).toEqual({ setSize: 1, setWaitMs: 80, setTimeoutMs: 700, setTxBudgetMs: 5, poolLimit: 2000, verifyWorkers: 0 });
        expect(SetDeadlineMs(100)).toBe(1200);
    });

    it('refuses a missing sets section, a non-positive value and a negative worker count; accepts a set size above 1', () => {
        const config = readConfigFile();
        delete config.sets;
        writeConfigFile(config);
        expect(() => start()).toThrow('"sets" section is required');

        config.sets = { setSize: 1, setWaitMs: 0, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: 2 };
        writeConfigFile(config);
        expect(() => start()).toThrow('sets.setWaitMs');

        config.sets = { setSize: 1, setWaitMs: 50, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: -1 };
        writeConfigFile(config);
        expect(() => start()).toThrow('sets.verifyWorkers');

        config.sets = { setSize: 100, setWaitMs: 50, setTimeoutMs: 500, setTxBudgetMs: 3, poolLimit: 10000, verifyWorkers: 2 };
        writeConfigFile(config);
        start();
        expect(Sets().setSize).toBe(100);
        expect(SetDeadlineMs(100)).toBe(800);
    });
});

// The etcd section names the members that hold the lease of the active machine. It needs the cluster section.
describe('config service etcd section', () => {
    const SELF_URL = 'http://127.0.0.1:7001';

    /** The suite's config file as a machine of a cluster: the node in its own peers list, and a cluster section */
    function clusterConfig(): any {
        const config = readConfigFile();
        config.peers = [{ nodeId: config.identity.nodeId, name: 'this Accountable Node', roles: ['creator'], baseUrl: SELF_URL, publicKey: config.identity.publicKey }];
        config.cluster = [{ url: SELF_URL, self: true }, { url: 'http://127.0.0.1:7002' }];
        return config;
    }

    beforeEach(() => {
        setupTests(SUITE);
    });

    afterAll(() => {
        cleanupTestEnvironment(SUITE);
    });

    it('without an etcd section there is no lease', () => {
        writeConfigFile(clusterConfig());
        start();
        expect(EtcdLease()).toBe(null);
        expect(ClusterSelfUrl()).toBe(SELF_URL);
    });

    it('reads the members and the lease time, 6 seconds when none is named', () => {
        const config = clusterConfig();
        config.etcd = { hosts: ['http://127.0.0.1:2379', 'http://127.0.0.1:22379'] };
        writeConfigFile(config);
        start();
        expect(EtcdLease()).toEqual({ hosts: ['http://127.0.0.1:2379', 'http://127.0.0.1:22379'], leaseSeconds: 6 });

        config.etcd.leaseSeconds = 9;
        writeConfigFile(config);
        start();
        expect(EtcdLease()!.leaseSeconds).toBe(9);
    });

    it('refuses an etcd section without a cluster section, without members, with a member that is not an address, and a lease time below 3 seconds', () => {
        const single = readConfigFile();
        single.etcd = { hosts: ['http://127.0.0.1:2379'] };
        writeConfigFile(single);
        expect(() => start()).toThrow('the etcd section needs the cluster section');

        const config = clusterConfig();
        config.etcd = { hosts: [] };
        writeConfigFile(config);
        expect(() => start()).toThrow('etcd.hosts');

        config.etcd = { hosts: ['127.0.0.1:2379'] };
        writeConfigFile(config);
        expect(() => start()).toThrow('etcd.hosts');

        config.etcd = { hosts: ['http://127.0.0.1:2379'], leaseSeconds: 2 };
        writeConfigFile(config);
        expect(() => start()).toThrow('etcd.leaseSeconds');
    });
});

// The policy file the config names: policyMode, policyFile and the file itself are checked when the config is read.
// The node's network and chain id are the file's.
describe('config service policy file', () => {
    const POLICY_SUITE = 'config-policyfile';
    const policyConfigPath = path.resolve(__dirname, `../../../../fixtures/${POLICY_SUITE}-testconfig-runtime.json`);
    const policyPath = path.resolve(__dirname, `../../../../fixtures/${POLICY_SUITE}-policy.json`);

    /** Read the config file and the policy file it names again, as a node start does */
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
        expect(file.policy.accountableNode.publicKey).toEqual(GetNodeIdentity().publicKey);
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

    it('GetContractInput reads a contract input file from the folder of the policy in the registry package', () => {
        editConfig(config => { config.policyMode = 'registry'; config.policyFile = 'devnet-1'; });
        restart();
        const mintRules = GetContractInput('mint_rules.json');
        expect(mintRules.intervalMilliSeconds).toBe(120000);
        expect(mintRules.amountPerInterval).toBe('1000');
        expect(GetContractInput('governance_rules.json').rules.validator.minimumDepositSBRIT).toBe('1000');
        expect(GetContractInput('acnode_application.json').nodeId).toBe(GetBootstrapPolicy().accountableNode.nodeId);
        expect(() => GetContractInput('no_such_file.json')).toThrow('not found in the installed streembit-blockchain-registry package');
    });

    it('GetContractInput reads the devnet-1 folder for a node with a local policy file', () => {
        expect(GetContractInput('mint_rules.json').intervalMilliSeconds).toBe(120000);
    });

    it('registry mode refuses a policy name the registry package does not hold', () => {
        editConfig(config => { config.policyMode = 'registry'; config.policyFile = 'devnet-999'; });
        expect(() => restart()).toThrow('not found in the installed streembit-blockchain-registry package');
    });

    it('refuses a config without policyMode, with an unknown mode or without policyFile, when the config is read', () => {
        editConfig(config => { delete config.policyMode; });
        expect(() => restart()).toThrow('policyMode');

        editConfig(config => { config.policyMode = 'file'; });
        expect(() => restart()).toThrow('must be "local" or "registry"');

        editConfig(config => { config.policyMode = 'local'; delete config.policyFile; });
        expect(() => restart()).toThrow('policyFile is required');
    });

    it('refuses a local policy file of testnet or mainnet; a published policy of those networks gives the node its network and chain id', () => {
        for (const [network, chainId] of [['testnet', CHAIN_ID.TESTNET_1], ['mainnet', CHAIN_ID.MAINNET]] as const) {
            editConfig(config => { config.policyMode = 'local'; config.policyFile = policyPath; });
            editPolicy(file => { file.network = network; file.chainId = chainId; });
            expect(() => restart()).toThrow('allowed on devnet only');

            editConfig(config => { config.policyMode = 'registry'; config.policyFile = `${network}-1`; });
            restart();
            expect(Network()).toBe(network);
            expect(ChainId()).toBe(chainId);
        }
    });

    it('refuses a local file that is missing or is not JSON', () => {
        fs.writeFileSync(policyPath, '{ "name": ', 'utf8');
        expect(() => restart()).toThrow('cannot be read as JSON');

        fs.unlinkSync(policyPath);
        expect(() => restart()).toThrow('Policy file not found');
    });

    it('refuses a file whose name is not the file name, whose network is not a network, or whose chain id is not one of its network', () => {
        editPolicy(file => { file.name = 'another-policy'; });
        expect(() => restart()).toThrow('is not the name of the file');

        editPolicy(file => { file.name = `${POLICY_SUITE}-policy`; file.network = 'othernet'; });
        expect(() => restart()).toThrow('its network "othernet" is not one of');

        editPolicy(file => { file.network = 'devnet'; delete file.chainId; });
        expect(() => restart()).toThrow('must be a whole number');

        editPolicy(file => { file.chainId = 1; });
        expect(() => restart()).toThrow('Unknown chain id');
    });

    it('refuses an invalid policy and a genesis timestamp that is not a positive integer', () => {
        editPolicy(file => { file.policy.approvalThreshold = 3; });
        expect(() => restart()).toThrow('policy.approvalThreshold');

        editPolicy(file => { file.policy.approvalThreshold = 2; file.policy.validators.pop(); });
        expect(() => restart()).toThrow('must list at least 2 validators');

        setupTests(POLICY_SUITE);
        for (const timestamp of [0, -1, 1.5, '1640000000000', undefined]) {
            editPolicy(file => { file.genesisTimestamp = timestamp; });
            expect(() => restart()).toThrow('genesisTimestamp');
        }
    });
});
