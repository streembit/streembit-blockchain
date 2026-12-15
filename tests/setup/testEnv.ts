/**
 * Test Environment Setup Helper
 *
 * This module provides utilities for setting up the test environment:
 * - Generates valid keypairs at runtime using the SDK, written as the key strings a config and .env hold
 * - Sets required environment variables with generated private keys
 * - Creates runtime test config file with generated public keys, and the suite's policy file it names
 * - Initializes config service with runtime config file
 * - Provides cleanup functions
 */

import * as path from 'path';
import * as fs from 'fs';
import { initConfig, resetConfigForTesting } from '../../node/src/common/services/config';
import { configureNetwork, createKeyPair, encodePublicKey, encodeSecret } from 'streembit-bc-sdk';
import { SCHEME_ED25519_MLDSA65, CHAIN_ID } from 'streembit-bc-types';
import { initLogger, TLogSink } from '../../node/src/common/util/logger';

// The test environment is the devnet. It is registered when this module loads, so a test file can build addresses
// and transactions at its top, before its config is loaded; loading a config registers the network of that config.
configureNetwork('devnet');

// Store generated keypairs for reuse during test session
interface TestKeypairs {
    node001: { privateKey: string; publicKey: string };
    validator0001: { privateKey: string; publicKey: string };
    validator0002: { privateKey: string; publicKey: string };
}

// Store keypairs and config path per test suite
const testSuiteData = new Map<string, {
    keypairs: TestKeypairs;
    configPath: string;
}>();

/**
 * Generate test keypairs using cryptosrvc
 * Keypairs are generated once per test suite
 */
function generateTestKeypairs(): TestKeypairs {
    return {
        node001: generateKeyStrings(),
        validator0001: generateKeyStrings(),
        validator0002: generateKeyStrings()
    };
}

/** A new key pair of the test scheme as its two strings: the secret string of .env and the public key string of a config */
function generateKeyStrings(): { privateKey: string; publicKey: string } {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    return { privateKey: encodeSecret(pair), publicKey: encodePublicKey(pair) };
}

/**
 * Set up environment variables with generated private keys
 */
function setupTestEnvironmentVariables(keypairs: TestKeypairs): void {
    process.env.PRIVKEY_NODE_001 = keypairs.node001.privateKey;
    process.env.PRIVKEY_VALIDATOR_0001 = keypairs.validator0001.privateKey;
    process.env.PRIVKEY_VALIDATOR_0002 = keypairs.validator0002.privateKey;

    // Set network for tests
    process.env.STREEMBIT_NETWORK = 'devnet';
}

/**
 * Create runtime test config file with generated public keys
 * @param keypairs - The generated keypairs
 * @param configPath - Path where to write the config file
 */
/**
 * Optional overrides for the generated runtime config
 */
export interface TestConfigOverrides {
    peers?: unknown[];
    /** rest.corsOrigins of the runtime config; none by default, as on a validator */
    corsOrigins?: string[];
    /** consensus.minValidators of the runtime config; 1 by default */
    minValidators?: number;
    /** network of the runtime config; devnet by default */
    network?: 'devnet' | 'testnet' | 'mainnet';
    /** identity.role of the runtime config; creator by default */
    role?: 'creator' | 'validator';
    /** values of the sets section of the runtime config, over the defaults */
    sets?: { setSize?: number; setWaitMs?: number; poolLimit?: number };
    /** cluster section of the runtime config: the machines of the Accountable Node, one with self: true; none by default */
    cluster?: Array<{ url: string; self?: boolean }>;
    /** etcd section of the runtime config: the members holding the lease of the active machine; none by default */
    etcd?: { hosts: string[]; leaseSeconds?: number };
    /** lookup section of the runtime config: the connection to the lookup worker; none by default */
    lookup?: { workerUrl: string; pollMs?: number; resyncEvery?: number };
    /** commandSocket of the runtime config: the path of the operator command socket; none by default */
    commandSocket?: string;
}

/** The genesis timestamp of the test policy files */
export const TEST_GENESIS_TIMESTAMP = 1640000000000;

/** The policy file of a test suite, next to its runtime config: <testSuiteName>-policy.json, named in local mode */
function policyFilePath(configPath: string): string {
    return configPath.replace(/-testconfig-runtime.json$/, '-policy.json');
}

/**
 * Write the suite's policy file with the generated keys, in the format of a published policy file. Only a devnet
 * config names it: local mode is allowed on devnet only.
 */
function createPolicyFile(keypairs: TestKeypairs, policyPath: string): void {
    const policyFile = {
        name: path.basename(policyPath, '.json'),
        network: "devnet",
        chainId: CHAIN_ID.DEVNET_1,
        genesisTimestamp: TEST_GENESIS_TIMESTAMP,
        policy: {
            accountableNode: { nodeId: "test-node", publicKey: keypairs.node001.publicKey },
            validators: [
                { validatorId: "validator-0001", publicKey: keypairs.validator0001.publicKey },
                { validatorId: "validator-0002", publicKey: keypairs.validator0002.publicKey }
            ],
            approvalThreshold: 2,
            approvalSender: "validator-0001"
        }
    };
    fs.mkdirSync(path.dirname(policyPath), { recursive: true });
    fs.writeFileSync(policyPath, JSON.stringify(policyFile, null, 2), 'utf8');
}

function createRuntimeConfigFile(keypairs: TestKeypairs, configPath: string, overrides: TestConfigOverrides = {}): void {
    // A devnet config names the suite's own policy file; a testnet or mainnet config names the published policy
    // of its network in the registry package, as a node of that network does
    const network = overrides.network ?? "devnet";
    const policySource = network === "devnet"
        ? { policyMode: "local", policyFile: policyFilePath(configPath) }
        : { policyMode: "registry", policyFile: `${network}-1` };
    if (network === "devnet") {
        createPolicyFile(keypairs, policyFilePath(configPath));
    }

    // No chain id: the config service registers the first chain of the network
    const config = {
        network,
        dataDir: "./data/test",
        identity: {
            nodeId: "test-node",
            role: overrides.role ?? "creator",
            publicKey: keypairs.node001.publicKey,
            privkeyEnv: "PRIVKEY_NODE_001"
        },
        consensus: {
            mode: "instant",
            minValidators: overrides.minValidators ?? 1,
            blockTime: 0,
            depositMultiplier: 2
        },
        sets: {
            setSize: 1,
            setWaitMs: 50,
            setTimeoutMs: 500,
            setTxBudgetMs: 3,
            poolLimit: 10000,
            verifyWorkers: 2,
            ...overrides.sets
        },
        p2p: {
            enabled: false
        },
        rest: {
            host: "127.0.0.1",
            publicPort: 9999,
            corsOrigins: overrides.corsOrigins ?? []
        },
        validators: [
            {
                nodeId: "validator-0001",
                publicKey: keypairs.validator0001.publicKey,
                privkeyEnv: "PRIVKEY_VALIDATOR_0001"
            },
            {
                nodeId: "validator-0002",
                publicKey: keypairs.validator0002.publicKey,
                privkeyEnv: "PRIVKEY_VALIDATOR_0002"
            }
        ],
        creators: [
            {
                nodeId: "test-node",
                publicKey: keypairs.node001.publicKey,
                address: "addr_test_node_placeholder"
            }
        ],
        ...policySource,
        ...(overrides.cluster ? { cluster: overrides.cluster } : {}),
        ...(overrides.etcd ? { etcd: overrides.etcd } : {}),
        ...(overrides.lookup ? { lookup: overrides.lookup } : {}),
        ...(overrides.commandSocket ? { commandSocket: overrides.commandSocket } : {}),
        peers: overrides.peers ?? [],
        deposits: [
            {
                nodeId: "test-node",
                SBRIT: "1000000",
                address: "TODO: will define a contract address"
            }
        ]
    };

    // Write runtime config file; the fixtures directory is not in git, so create it on a fresh checkout
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

/**
 * Initialize the config service for tests
 * This should be called in beforeAll hooks before any service initialization
 * @param testSuiteName - Unique name for the test suite (e.g., 'registry', 'transaction')
 */
export function initTestConfig(testSuiteName: string, overrides: TestConfigOverrides = {}): void {
    // Reset any existing config first
    resetConfigForTesting();

    // Generate unique config path for this test suite
    const runtimeConfigPath = path.resolve(__dirname, `../fixtures/${testSuiteName}-testconfig-runtime.json`);

    // Check if we already have data for this test suite
    let suiteData = testSuiteData.get(testSuiteName);

    if (!suiteData) {
        // Generate new keypairs for this test suite
        const keypairs = generateTestKeypairs();
        suiteData = { keypairs, configPath: runtimeConfigPath };
        testSuiteData.set(testSuiteName, suiteData);
    }

    // Set environment variables with private keys
    setupTestEnvironmentVariables(suiteData.keypairs);

    // Create runtime config file with public keys
    createRuntimeConfigFile(suiteData.keypairs, suiteData.configPath, overrides);

    // Initialize config with runtime config file
    initConfig({
        configPath: suiteData.configPath
    });
}

/**
 * Clean up test environment
 * This should be called in afterAll hooks
 * @param testSuiteName - Unique name for the test suite
 */
export function cleanupTestEnvironment(testSuiteName: string): void {
    resetConfigForTesting();

    // Get the config path for this test suite
    const suiteData = testSuiteData.get(testSuiteName);
    if (suiteData && fs.existsSync(suiteData.configPath)) {
        fs.unlinkSync(suiteData.configPath);
    }
    if (suiteData && fs.existsSync(policyFilePath(suiteData.configPath))) {
        fs.unlinkSync(policyFilePath(suiteData.configPath));
    }

    // Remove from map
    testSuiteData.delete(testSuiteName);
}

/**
 * Complete test setup - combines environment setup and config initialization
 * Use this in beforeAll hooks for most tests
 * @param testSuiteName - Unique name for the test suite (e.g., 'registry', 'transaction')
 */
export function setupTests(testSuiteName: string, overrides: TestConfigOverrides = {}): void {
    // Set logger to error level only during tests to reduce noise
    // Explicitly exclude BetterStack sink since BETTERSTACK_INGEST_URL is not available in test environment
    initLogger({ level: 'error', sinks: [TLogSink.Console] });

    initTestConfig(testSuiteName, overrides);
}
