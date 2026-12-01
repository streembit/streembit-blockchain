/**
 * Streembit � Config Loader (Phase-1)
 *
 * Responsibilities:
 *  - Load a JSON config from node/config/<network>.json
 *  - Apply environment & CLI overrides
 *  - Resolve dataDir with precedence:
 *      --data-dir  >  STREEMBIT_DATA_DIR  >  config.dataDir  >  ./data/<network>/blockchain
 *
 * NOTE: Keep this file framework-free and side-effect-free.
 
  # From project root:
  cd /mnt/d/dev/streembit-blockchain
  STREEMBIT_NETWORK=testnet npx ts-node node/src/app/bootstrap.ts

  Or export the environment variable first:
  export STREEMBIT_NETWORK=testnet npx ts-node node/src/app/bootstrap.ts

 */

import * as fs from "fs";
import * as path from "path";
import { isDeepStrictEqual } from "node:util";

import { type PeerRole, type BootstrapPolicy, type BootstrapPolicyFile, BOOTSTRAP_MIN_VALIDATORS, MAX_ALLOWED_SIGNATURES } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../errors/index';
import { sign, verify, validateAddress } from 'streembit-bc-sdk';
import { logger, type LogLevel } from "../util/logger";

export type NetworkName = "devnet" | "testnet" | "mainnet";

// Where the node takes its policy file from: the installed registry package, or a local file (devnet only)
export type PolicyMode = "local" | "registry";

export interface NodeConsensusConfig {
    mode: "instant" | "epoch";
    minValidators: number;
    blockTime: number;          // seconds; 0 for "asap" in instant mode
    depositMultiplier: number;  // 2 for D >= 2xTV
}

/**
 * The transaction set values; a top-level section, applied at runtime by a config reload (SIGHUP).
 * A set of setSize transactions becomes one block; the in-block state view applies them in order.
 * The deadline of a set is setTimeoutMs plus setTxBudgetMs per transaction (SetDeadlineMs): the creator waits
 * that long for the validator's answer, and the validator drops a set it cannot answer within it.
 */
export interface SetsConfig {
    setSize: number;        // transactions taken into one set
    setWaitMs: number;      // how long the batcher waits for more transactions before cutting a set
    setTimeoutMs: number;   // the base of the set deadline
    setTxBudgetMs: number;  // added to the deadline per transaction of the set
    poolLimit: number;      // waiting transactions before new ones are refused
    verifyWorkers: number;  // worker threads for the signature checks; 0 checks on the main thread
}

export interface NodeRestConfig {
    publicPort: number;   // e.g., 8080
    host?: string;        // Bind address, defaults to 0.0.0.0
    corsOrigins?: string[]; // Browser origins allowed on the public API routes, e.g. https://wallet.sbrit.org; none by default
}

export interface CreatorConfig {
    nodeId: string;
    publicKey: string;
    address: string;
}

export interface ValidatorConfig {
    nodeId: string;   
    publicKey: string; 
    privkeyEnv: string;
}

export interface PeerConfig {
    nodeId: string;
    name: string;
    roles: PeerRole[];
    baseUrl: string;
    publicKey: string;
}

export interface TestScriptConfig {
    methodName: string;
}

export interface NodeIdentityConfig {
    nodeId: string;
    role: 'creator' | 'validator';
    publicKey: string;
    privkeyEnv: string;  // Environment variable name for private key
    deposit: string; // Deposit amount in SBRIT
    // The address this Accountable Node names in a mint for its own reward; it must belong to one of the node's
    // registered keys. Absent: the address of the identity key
    rewardAddress?: string;
}

/**
 * The Accountable Node's connection to the lookup worker, the separate application that watches external chains
 * (docs/contracts/external-payment-design.md, section 9). Absent, the lookup client stays off.
 */
export interface LookupConfig {
    // Base URL of the worker, for example http://127.0.0.1:8090
    workerUrl: string;
    // Poll interval for results in ms; default 10000
    pollMs?: number;
    // Every this many polls the node registers every open request again, so a worker that lost its jobs heals by
    // itself; default 30, five minutes at the default poll
    resyncEvery?: number;
}

/**
 * One machine of the Accountable Node's cluster: the machines that run the same node identity and key, one
 * active and the others standby. The list is the same on every machine except for the self mark.
 */
export interface ClusterMachineConfig {
    // Base URL of the machine's server, for example http://100.64.0.1:8080
    url: string;
    // true on the entry of this machine, on exactly one entry
    self?: boolean;
}

export interface NodeConfig {
    version: number;
    network: NetworkName;
    chainId: number;
    // optional in file; will be resolved to an absolute path
    dataDir?: string;
    // Current node's identity
    identity: NodeIdentityConfig;
    consensus: NodeConsensusConfig;
    // Transaction set values of the creator; required, reloadable
    sets: SetsConfig;
    // placeholder; Phase - 1 uses REST only
    p2p?: { enabled?: boolean };
    rest: NodeRestConfig;
    validators: ValidatorConfig[],
    creators: CreatorConfig[],
    // The policy file of the network: its bootstrap policy and genesis timestamp, the same on every node.
    // registry: policyFile is the name of a published policy, loaded from the installed registry package
    // local: policyFile is the path of a policy file on disk; devnet only
    // Both are required in a node config file (validatePolicySource)
    policyMode?: PolicyMode,
    policyFile?: string,
    peers: PeerConfig[],
    // Optional test script configuration
    testScript?: TestScriptConfig,
    // Optional lookup worker connection; creator only
    lookup?: LookupConfig,
    // Optional cluster of the Accountable Node's machines; creator only. Absent, the node is one machine, always active
    cluster?: ClusterMachineConfig[],
    // Optional log level; takes precedence over the LOGLEVEL environment variable and is applied again on a config reload
    logLevel?: LogLevel,
    // Optional log file rotation: size of one file in pino-roll units (k, m, g; default 50m) and the number of rotated files kept (default 20); need a restart
    logMaxFileSize?: string,
    logMaxFileCount?: number
}

export type ConfigReloadResult =
    | { ok: true; changed: string[]; restartRequired: string[]; revert: () => void }
    | { ok: false; reason: string };

const LOG_LEVELS: LogLevel[] = ['error', 'warn', 'info', 'debug', 'trace'];

// Log file rotation defaults, used when the config file does not set the fields
const DEFAULT_LOG_MAX_FILE_SIZE = '50m';
const DEFAULT_LOG_MAX_FILE_COUNT = 20;
// pino-roll size: a number with an optional k, m or g unit
const LOG_MAX_FILE_SIZE_PATTERN = /^[0-9]+[kmg]?$/;
// Top-level fields read once at start, by the logger and by the lookup client; a reload reports a change as restart required
const RESTART_REQUIRED_FIELDS = ['logMaxFileSize', 'logMaxFileCount', 'lookup', 'cluster'] as const;

// Fields that define who the node is and which chain it is on; a reload that changes any of them is rejected
const IMMUTABLE_FIELDS = ['identity', 'network', 'chainId', 'dataDir', 'consensus', 'policyMode', 'policyFile'] as const;

// rest fields bound when the HTTP servers start; a reload reports changes to them but does not apply them
const RESTART_REQUIRED_REST_FIELDS = ['host', 'publicPort', 'corsOrigins'] as const;

type ResolutionSource = 'cli' | 'env' | 'config' | 'default';

interface ValueResolution<T> {
    value: T;
    source: ResolutionSource;
}

export interface ConfigResolutionMeta {
    networkSource: ResolutionSource;
    dataDirSource: ResolutionSource;
    restHostSource: ResolutionSource;
}

export interface ConfigInitParams {
    configPath?: string;
    network?: NetworkName;
    dataDir?: string;
    restHost?: string;
    // --standby: this machine of the Accountable Node starts as a standby machine; needs a cluster section
    standby?: boolean;
}

// Store CLI parameters passed during initialization
let cliParams: ConfigInitParams = {};

/** Determine network from CLI or env; fallback to devnet. */
function resolveNetwork(): ValueResolution<NetworkName> {
    const envNet = (process.env.STREEMBIT_NETWORK || "").toLowerCase();
    const cliNet = cliParams.network?.toLowerCase();
    const allowed = new Set<NetworkName>(["devnet", "testnet", "mainnet"]);

    if (cliNet) {
        if (!allowed.has(cliNet as NetworkName)) {
            throw new AppError(
                ErrorCode.ERR_CONFIG_INVALID_NETWORK,
                `Unsupported --network value: ${cliNet}`,
                { value: cliNet, allowed: Array.from(allowed) }
            );
        }
        return { value: cliNet as NetworkName, source: "cli" };
    }

    if (envNet) {
        if (!allowed.has(envNet as NetworkName)) {
            throw new AppError(
                ErrorCode.ERR_CONFIG_INVALID_NETWORK,
                `Unsupported STREEMBIT_NETWORK value: ${envNet}`,
                { value: envNet, allowed: Array.from(allowed) }
            );
        }
        return { value: envNet as NetworkName, source: "env" };
    }

    return { value: "devnet", source: "default" };
}

function resolveConfigFile(): string | undefined {
    const fromCli = cliParams.configPath;
    const fromEnv = process.env.STREEMBIT_CONFIG || undefined;
    const chosen = fromCli || fromEnv;
    if (!chosen) {
        return undefined;
    }

    return path.isAbsolute(chosen) ? chosen : path.resolve(process.cwd(), chosen);
}

/** An origin is scheme://host[:port] and nothing else: the exact string a browser sends in the Origin header */
function isOrigin(value: string): boolean {
    try {
        return new URL(value).origin === value;
    } catch {
        return false;
    }
}

function readConfigFile(configPath: string): NodeConfig {
    if (!fs.existsSync(configPath)) {
        throw new AppError(
            ErrorCode.ERR_CONFIG_NOT_FOUND,
            `Config not found: ${configPath}`,
            { path: configPath }
        );
    }
    const json = JSON.parse(fs.readFileSync(configPath, "utf8")) as NodeConfig;
    return json;
}

/** Path of the JSON config for the selected network. */
function networkConfigPath(network: NetworkName): string {
    const cwd = process.cwd();
    return cwd.endsWith('/node') || cwd.endsWith('\\node')
        ? path.resolve(cwd, "config", `${network}.json`)
        : path.resolve(cwd, "node", "config", `${network}.json`);
}

/** Resolve the dataDir with precedence and return absolute path. */
function resolveDataDir(cfg: NodeConfig): ValueResolution<string> {
    const fromCli = cliParams.dataDir;
    const fromEnv = process.env.STREEMBIT_DATA_DIR || undefined;
    const fromCfg = cfg.dataDir || undefined;
    const fallback = path.join("data", cfg.network, "blockchain");

    if (fromCli) {
        return { value: path.resolve(process.cwd(), fromCli), source: "cli" };
    }
    if (fromEnv) {
        return { value: path.resolve(process.cwd(), fromEnv), source: "env" };
    }
    if (fromCfg) {
        return { value: path.resolve(process.cwd(), fromCfg), source: "config" };
    }

    return { value: path.resolve(process.cwd(), fallback), source: "default" };
}

function resolveRestHost(cfg: NodeConfig): ValueResolution<string> {
    const fromCli = cliParams.restHost;
    const fromEnv = process.env.STREEMBIT_REST_HOST || undefined;
    const fromCfg = cfg.rest?.host || undefined;
    const fallback = '0.0.0.0';

    if (fromCli) {
        return { value: fromCli, source: "cli" };
    }
    if (fromEnv) {
        return { value: fromEnv, source: "env" };
    }
    if (fromCfg) {
        return { value: fromCfg, source: "config" };
    }

    return { value: fallback, source: "default" };
}

type ResolvedNodeConfig = NodeConfig & { dataDir: string; rest: NodeRestConfig & { host: string; corsOrigins: string[] } };

// The package that holds the published policy files
const REGISTRY_PACKAGE = 'streembit-blockchain-registry';

// Private singleton instance
let configInstance: ResolvedNodeConfig | null = null;
// The policy file the config names, loaded at its first use
let policyFileInstance: BootstrapPolicyFile | null = null;
let configMeta: ConfigResolutionMeta | null = null;
// The file the node started with; a reload rereads the same file
let configFilePath: string | null = null;
// The log level before the config file's logLevel was applied (LOGLEVEL, NODE_ENV or initLogger); a reload without logLevel returns to it
let startupLogLevel: LogLevel | null = null;

function ensureValidNetworkName(network: string): asserts network is NetworkName {
    if (network !== 'devnet' && network !== 'testnet' && network !== 'mainnet') {
        throw new AppError(
            ErrorCode.ERR_CONFIG_INVALID_NETWORK,
            `Invalid network value in configuration file: ${network}`,
            { network, allowed: ['devnet', 'testnet', 'mainnet'] }
        );
    }
}

/**
 * The sets section is required: every value is a positive integer (verifyWorkers may be 0).
 */
function validateSets(sets: SetsConfig | undefined): void {
    if (!sets || typeof sets !== 'object') {
        throw new Error('Invalid config: the "sets" section is required with setSize, setWaitMs, setTimeoutMs, setTxBudgetMs, poolLimit and verifyWorkers');
    }
    for (const field of ['setSize', 'setWaitMs', 'setTimeoutMs', 'setTxBudgetMs', 'poolLimit'] as const) {
        const value = sets[field];
        if (!Number.isInteger(value) || value < 1) {
            throw new Error(`Invalid config: sets.${field} "${String(value)}" must be a positive integer`);
        }
    }
    if (!Number.isInteger(sets.verifyWorkers) || sets.verifyWorkers < 0) {
        throw new Error(`Invalid config: sets.verifyWorkers "${String(sets.verifyWorkers)}" must be a non-negative integer (0: no worker threads)`);
    }
}

/**
 * The config names its policy file with policyMode and policyFile, both required. Local mode is for devnet only:
 * the nodes of a published network load the policy from the registry package.
 */
/**
 * The cluster section and the --standby argument. The machines of a cluster sign with the node's own key and are
 * looked up under the node's own id, so that id must be in the peers list with the creator role.
 */
function validateCluster(config: NodeConfig): void {
    const cluster = config.cluster;
    if (cluster === undefined) {
        if (cliParams.standby) {
            throw new Error('Invalid start: --standby needs a cluster section in the config');
        }
        return;
    }
    if (config.identity.role !== 'creator') {
        throw new Error(`Invalid config: the cluster section is for the creator role only; this node has role ${config.identity.role}`);
    }
    if (!Array.isArray(cluster) || cluster.length < 2) {
        throw new Error('Invalid config: cluster must list at least two machines, this one included');
    }
    const urls = new Set<string>();
    for (const machine of cluster) {
        if (!machine || typeof machine.url !== 'string' || !isOrigin(machine.url)) {
            throw new Error(`Invalid config: every cluster entry needs a url written as scheme://host[:port]; got ${JSON.stringify(machine)}`);
        }
        if (machine.self !== undefined && typeof machine.self !== 'boolean') {
            throw new Error(`Invalid config: cluster entry ${machine.url} has a self value that is not true or false`);
        }
        if (urls.has(machine.url)) {
            throw new Error(`Invalid config: cluster lists ${machine.url} more than once`);
        }
        urls.add(machine.url);
    }
    const selfCount = cluster.filter(machine => machine.self === true).length;
    if (selfCount !== 1) {
        throw new Error(`Invalid config: exactly one cluster entry must have "self": true, the entry of this machine; found ${selfCount}`);
    }
    const nodeId = config.identity.nodeId;
    if (!(config.peers ?? []).some(peer => peer.nodeId === nodeId && (peer.roles ?? []).includes('creator'))) {
        throw new Error(`Invalid config: with a cluster section the peers list must hold this node (${nodeId}) with the creator role; the machines of the cluster authenticate each other under it`);
    }
}

function validatePolicySource(config: NodeConfig): void {
    if (config.policyMode !== 'local' && config.policyMode !== 'registry') {
        throw new Error(`Invalid config: policyMode "${String(config.policyMode)}" must be "local" or "registry"`);
    }
    if (typeof config.policyFile !== 'string' || !config.policyFile) {
        throw new Error('Invalid config: policyFile is required: the name of a published policy in registry mode, the path of a policy file in local mode');
    }
    if (config.policyMode === 'local' && config.network !== 'devnet') {
        throw new Error(`Invalid config: policyMode "local" is allowed on devnet only; on ${config.network} the policy is loaded from the registry package`);
    }
}

/**
 * The policy of a policy file: the Accountable Node, at least 2 validators (spec), an explicit approval
 * threshold between 1 and the number of validators, and an approval sender from the cohort. No default is chosen.
 */
function validateBootstrap(policy: BootstrapPolicy | undefined): void {
    if (!policy || typeof policy !== 'object') {
        throw new Error('Invalid policy file: the "policy" section is required with accountableNode, validators, approvalThreshold and approvalSender');
    }
    const an = policy.accountableNode;
    if (!an || typeof an.nodeId !== 'string' || !an.nodeId || typeof an.publicKey !== 'string' || !an.publicKey) {
        throw new Error('Invalid policy file: policy.accountableNode must have a nodeId and a publicKey');
    }
    if (!Array.isArray(policy.validators) || policy.validators.length < BOOTSTRAP_MIN_VALIDATORS) {
        throw new Error(`Invalid policy file: policy.validators must list at least ${BOOTSTRAP_MIN_VALIDATORS} validators, got ${Array.isArray(policy.validators) ? policy.validators.length : 0}`);
    }
    for (const v of policy.validators) {
        if (!v || typeof v.validatorId !== 'string' || !v.validatorId || typeof v.publicKey !== 'string' || !v.publicKey) {
            throw new Error('Invalid policy file: every policy.validators entry must have a validatorId and a publicKey');
        }
    }
    if (!Number.isInteger(policy.approvalThreshold) || policy.approvalThreshold < 1 || policy.approvalThreshold > policy.validators.length) {
        throw new Error(`Invalid policy file: policy.approvalThreshold "${String(policy.approvalThreshold)}" must be an integer from 1 to ${policy.validators.length}`);
    }
    if (!policy.validators.some(v => v.validatorId === policy.approvalSender)) {
        throw new Error(`Invalid policy file: policy.approvalSender "${String(policy.approvalSender)}" is not one of the bootstrap validators`);
    }
    if (new Set(policy.validators.map(v => v.validatorId)).size !== policy.validators.length) {
        throw new Error('Invalid policy file: policy.validators lists a validatorId more than once');
    }
    if (new Set(policy.validators.map(v => v.publicKey)).size !== policy.validators.length) {
        throw new Error('Invalid policy file: policy.validators lists a publicKey more than once');
    }
    if (policy.validators.some(v => v.publicKey === an.publicKey)) {
        throw new Error('Invalid policy file: the bootstrap Accountable Node publicKey is also a bootstrap validator publicKey');
    }
    if (policy.approvalThreshold > MAX_ALLOWED_SIGNATURES) {
        throw new Error(`Invalid policy file: policy.approvalThreshold ${policy.approvalThreshold} is above ${MAX_ALLOWED_SIGNATURES}, the most signatures a transaction may carry`);
    }
}

/**
 * Read and validate a config file. Startup and reload use this same function, so both apply the same rules.
 */
function loadValidatedConfig(configPath: string, networkSource: ResolutionSource): { config: ResolvedNodeConfig; meta: ConfigResolutionMeta } {
    const base = readConfigFile(configPath);

    ensureValidNetworkName(base.network);

    // Validate identity section exists
    if (!base.identity) {
        throw new AppError(
            ErrorCode.ERR_CONFIG_NOT_FOUND,
            'Config file must contain "identity" section',
            { configFile: configPath }
        );
    }

    // Validate identity fields
    const { nodeId, role, publicKey, privkeyEnv } = base.identity;
    if (!nodeId || !role || !publicKey || !privkeyEnv) {
        throw new AppError(
            ErrorCode.ERR_ENV_VAR_INVALID,
            'identity section must contain: nodeId, role, publicKey, privkeyEnv',
            { identity: base.identity }
        );
    }

    const rewardAddress = base.identity.rewardAddress;
    if (rewardAddress !== undefined && (typeof rewardAddress !== 'string' || !validateAddress(rewardAddress))) {
        throw new AppError(ErrorCode.ERR_ENV_VAR_INVALID, 'identity.rewardAddress must be a valid address', { rewardAddress });
    }

    logger.debug(`Validating identity for identity.nodeId=${nodeId}, role=${role}, publicKey=${publicKey}, privkeyEnv=${privkeyEnv}`);

    // Validate PKI keypair for creator/validator roles
    if (role === 'creator' || role === 'validator') {
        // Get private key from environment
        const privateKey = process.env[privkeyEnv];

        if (!privateKey) {
            throw new AppError(
                ErrorCode.ERR_ENV_VAR_MISSING,
                `Private key environment variable ${privkeyEnv} is not set`,
                { privkeyEnv, role }
            );
        }

        // Validate private key format (32 bytes = 64 hex chars)
        if (privateKey.length !== 64) {
            throw new AppError(
                ErrorCode.ERR_ENV_VAR_INVALID,
                `Private key must be 64 hex characters (32 bytes)`,
                { privkeyEnv, length: privateKey.length }
            );
        }

        // Validate public key format (33 bytes compressed = 66 hex chars)
        if (publicKey.length !== 66) {
            throw new AppError(
                ErrorCode.ERR_INVALID_PUBLIC_KEY,
                `Public key must be 66 hex characters (33 bytes compressed)`,
                { publicKey: publicKey.substring(0, 16) + '...', length: publicKey.length }
            );
        }

        // Perform sign-verify test to validate keypair
        try {
            const testMessage = 'keypair-validation-test';
            const testMessageHex = Buffer.from(testMessage, 'utf8').toString('hex');
            const signature = sign(testMessageHex, privateKey);
            const isValid = verify(testMessageHex, signature, publicKey);

            if (!isValid) {
                throw new AppError(
                    ErrorCode.ERR_ENV_VAR_INVALID,
                    `PKI keypair validation failed: public key does not match private key`,
                    {
                        publicKey: publicKey.substring(0, 16) + '...',
                        privkeyEnv,
                        role
                    }
                );
            }
            else{
                logger.debug(`PKI keypair validation succeeded for nodeId=${nodeId}, role=${role}`);
            }

            //
        } catch (error) {
            // If it's already an AppError, rethrow it
            if (error instanceof AppError) {
                throw error;
            }
            // Otherwise wrap the crypto error
            throw new AppError(
                ErrorCode.ERR_ENV_VAR_INVALID,
                `PKI keypair validation error: ${error instanceof Error ? error.message : 'unknown error'}`,
                {
                    publicKey: publicKey.substring(0, 16) + '...',
                    privkeyEnv,
                    role
                }
            );
        }
    }

    // Validate role
    if (!['creator', 'validator'].includes(role)) {
        throw new AppError(
            ErrorCode.ERR_ENV_VAR_INVALID,
            'identity.role must be: creator or validator',
            { role, validRoles: ['creator', 'validator'] }
        );
    }

    // A non-creator node syncs from an Accountable Node peer, so it needs one with a baseUrl
    if (role !== 'creator' && !(base.peers ?? []).some((peer) => peer.nodeId !== nodeId && !!peer.baseUrl && (peer.roles ?? []).includes('creator'))) {
        throw new Error(`Invalid config: node ${nodeId} has role ${role} but the peers list has no other node with the creator role and a baseUrl; a non-creator node cannot sync without an Accountable Node peer`);
    }

    validateSets(base.sets);
    validatePolicySource(base);
    validateCluster(base);

    if (base.logLevel !== undefined && !LOG_LEVELS.includes(base.logLevel)) {
        throw new Error(`Invalid config: logLevel "${String(base.logLevel)}" is not a valid log level; use one of ${LOG_LEVELS.join(', ')}, or remove the field to keep the LOGLEVEL environment variable`);
    }

    if (base.logMaxFileSize !== undefined && (typeof base.logMaxFileSize !== 'string' || !LOG_MAX_FILE_SIZE_PATTERN.test(base.logMaxFileSize))) {
        throw new Error(`Invalid config: logMaxFileSize "${String(base.logMaxFileSize)}" must be a number with an optional k, m or g unit, such as "50m"`);
    }

    if (base.logMaxFileCount !== undefined && (!Number.isInteger(base.logMaxFileCount) || base.logMaxFileCount < 1)) {
        throw new Error(`Invalid config: logMaxFileCount "${String(base.logMaxFileCount)}" must be a positive integer`);
    }

    const dataDirResolution = resolveDataDir(base);
    const restHostResolution = resolveRestHost(base);

    const restHost = restHostResolution.value.trim();
    if (!restHost) {
        throw new AppError(
            ErrorCode.ERR_CONFIG_INVALID_PORT,
            'REST host resolved to empty string',
            { source: restHostResolution.source }
        );
    }

    const corsOrigins = base.rest.corsOrigins ?? [];
    if (!Array.isArray(corsOrigins) || corsOrigins.some((origin) => typeof origin !== 'string' || !isOrigin(origin))) {
        throw new Error(`Invalid config: rest.corsOrigins must be a list of browser origins written as scheme://host[:port] with no path or trailing slash, such as https://wallet.sbrit.org; got ${JSON.stringify(corsOrigins)}`);
    }

    return {
        config: {
            ...base,
            dataDir: dataDirResolution.value,
            rest: { ...base.rest, host: restHost, corsOrigins }
        },
        meta: {
            networkSource,
            dataDirSource: dataDirResolution.source,
            restHostSource: restHostResolution.source
        }
    };
}

/**
 * Private function to get or create the singleton config instance.
 * This ensures the config is loaded exactly once; reloadConfig() replaces it.
 */
function getConfigInstance(): ResolvedNodeConfig {
    if (!configInstance) {
        // This block only executes ONCE on first access
        const overridePath = resolveConfigFile();
        let configPath: string;
        let networkSource: ResolutionSource;

        if (overridePath) {
            configPath = overridePath;
            networkSource = 'config';
        } else {
            const networkResolution = resolveNetwork();
            configPath = networkConfigPath(networkResolution.value);
            networkSource = networkResolution.source;
        }

        const loaded = loadValidatedConfig(configPath, networkSource);
        configInstance = loaded.config;
        configMeta = loaded.meta;
        configFilePath = configPath;
    }
    return configInstance;
}

/**
 * Reread the config file the node started with and replace the cached config if it passes the startup validation.
 * Rejects the reload when a field in IMMUTABLE_FIELDS differs. Changes to the rest fields are reported in
 * restartRequired and not applied. Applies logLevel when the file sets it. On any error the current config is kept.
 */
export function reloadConfig(): ConfigReloadResult {
    try {
        if (!configInstance || !configFilePath) {
            throw new Error('config was not loaded from a file, nothing to reload');
        }

        const current = configInstance;
        const next = loadValidatedConfig(configFilePath, configMeta?.networkSource ?? 'config').config;

        const immutableChanged = IMMUTABLE_FIELDS.filter((field) => !isDeepStrictEqual(current[field], next[field]));
        if (immutableChanged.length > 0) {
            throw new Error(`fields that cannot change at runtime differ: ${immutableChanged.join(',')}`);
        }

        const restartRequired = [
            ...RESTART_REQUIRED_REST_FIELDS.filter((field) => !isDeepStrictEqual(current.rest[field], next.rest[field])).map((field) => `rest.${field}`),
            ...RESTART_REQUIRED_FIELDS.filter((field) => !isDeepStrictEqual(current[field], next[field]))
        ];

        const currentFields = current as unknown as Record<string, unknown>;
        const nextFields = next as unknown as Record<string, unknown>;
        const fieldNames = new Set([...Object.keys(currentFields), ...Object.keys(nextFields)]);
        const changed = Array.from(fieldNames).filter((field) => field !== 'rest' && !isDeepStrictEqual(currentFields[field], nextFields[field]));

        // The HTTP servers keep the rest values they started with, so the cached rest section stays as it is
        configInstance = { ...next, rest: current.rest };

        const previousLevel = logger.level();
        const level = next.logLevel ?? startupLogLevel;
        if (level) {
            logger.setLevel(level);
        }

        // Restores the previous config and log level when applying the new config to the running services fails
        const revert = (): void => {
            configInstance = current;
            logger.setLevel(previousLevel);
        };

        return { ok: true, changed, restartRequired, revert };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.error(`[config] reload failed, keeping the current config: ${reason}`);
        return { ok: false, reason };
    }
}

// Export individual getter functions for each config value


export function Version(): number {
    return getConfigInstance().version || 1;
}

/**
 * Get the chain ID for the current network
 * @returns The chain ID number
 */
export function ChainId(): number {
    return getConfigInstance().chainId || 1337;
}

/**
 * Get the network name
 * @returns The network name (devnet, testnet, or mainnet)
 */
export function Network(): NetworkName {
    return getConfigInstance().network;
}

/**
 * Get the data directory path
 * @returns The absolute path to the data directory
 */
export function DataDir(): string {
    return getConfigInstance().dataDir;
}

/**
 * Get the consensus configuration
 * @returns The consensus configuration object
 */
export function Consensus(): NodeConsensusConfig {
    return getConfigInstance().consensus;
}

/**
 * The creator's transaction set values. Read at every use so a config reload takes effect.
 */
export function Sets(): SetsConfig {
    return getConfigInstance().sets;
}

/** The lookup worker connection, or null when the config has none */
export function Lookup(): LookupConfig | null {
    return getConfigInstance().lookup ?? null;
}

/** The deadline of a set of transactionCount transactions, in ms: the base plus the per-transaction budget */
export function SetDeadlineMs(transactionCount: number): number {
    const sets = Sets();
    return sets.setTimeoutMs + transactionCount * sets.setTxBudgetMs;
}

/**
 * Get the REST API configuration
 * @returns The REST configuration with public and internal ports
 */
export function RestConfig(): NodeRestConfig & { host: string; corsOrigins: string[] } {
    return getConfigInstance().rest;
}

/**
 * Get the P2P configuration (if available)
 * @returns The P2P configuration or undefined
 */
export function P2P(): { enabled?: boolean } | undefined {
    return getConfigInstance().p2p;
}

export function GetValidatorPublicKey(nodeId: string): string | undefined {
    const validator = getConfigInstance().validators.find(v =>
        v.nodeId === nodeId
    );

    return validator?.publicKey;
}

export function GetValidatorConfig(nodeId: string): ValidatorConfig | undefined {
    return (getConfigInstance().validators || []).find(v => v.nodeId === nodeId);
}

export function GetCreatorPublicKey(nodeId: string): string | undefined {
    const validator = getConfigInstance().creators.find(v =>
        v.nodeId === nodeId
    );

    return validator?.publicKey;
}

/**
 * Read and check the policy file the config names. Registry mode: policies/<policyFile>.json inside the installed
 * registry package and nowhere else. Local mode: the path, relative to the working directory. The name inside the
 * file must be the file's name without .json, its network and chain id this node's, its policy valid and its
 * genesis timestamp a positive integer.
 */
function loadBootstrapPolicyFile(): BootstrapPolicyFile {
    const config = getConfigInstance();
    if (!config.policyMode || !config.policyFile) {
        throw new Error('The config names no policy file');
    }

    let filePath: string;
    if (config.policyMode === 'registry') {
        try {
            filePath = require.resolve(`${REGISTRY_PACKAGE}/policies/${config.policyFile}.json`);
        } catch {
            throw new Error(`Policy "${config.policyFile}" not found in the installed ${REGISTRY_PACKAGE} package`);
        }
    } else {
        filePath = path.resolve(process.cwd(), config.policyFile);
        if (!fs.existsSync(filePath)) {
            throw new Error(`Policy file not found: ${filePath}`);
        }
    }

    let file: BootstrapPolicyFile;
    try {
        file = JSON.parse(fs.readFileSync(filePath, 'utf8')) as BootstrapPolicyFile;
    } catch (error) {
        throw new Error(`Policy file ${filePath} cannot be read as JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!file || typeof file !== 'object') {
        throw new Error(`Invalid policy file ${filePath}: not an object`);
    }

    const expectedName = path.basename(filePath, '.json');
    if (file.name !== expectedName) {
        throw new Error(`Invalid policy file ${filePath}: its name "${String(file.name)}" is not the name of the file, "${expectedName}"`);
    }
    if (file.network !== config.network) {
        throw new Error(`Invalid policy file ${filePath}: it is for network "${String(file.network)}", this node is on ${config.network}`);
    }
    if (file.chainId !== ChainId()) {
        throw new Error(`Invalid policy file ${filePath}: it is for chain id ${String(file.chainId)}, this node is on ${ChainId()}`);
    }
    validateBootstrap(file.policy);
    if (!Number.isInteger(file.genesisTimestamp) || file.genesisTimestamp <= 0) {
        throw new Error(`Invalid policy file ${filePath}: genesisTimestamp "${String(file.genesisTimestamp)}" must be a positive integer`);
    }
    return file;
}

/**
 * The policy file of this node's network: the bootstrap policy and the genesis timestamp. Loaded and checked at
 * the first call, then kept for the life of the process.
 */
export function GetBootstrapPolicyFile(): BootstrapPolicyFile {
    if (!policyFileInstance) {
        policyFileInstance = loadBootstrapPolicyFile();
    }
    return policyFileInstance;
}

/** The published bootstrap policy of this node's network, from the policy file the config names */
export function GetBootstrapPolicy(): BootstrapPolicy {
    return GetBootstrapPolicyFile().policy;
}

export function GetPeers(): PeerConfig[] {
    return getConfigInstance().peers || [];
}

export function GetPeerByNodeId(nodeId: string): PeerConfig | undefined {
    return GetPeers().find(peer => peer.nodeId === nodeId);
}

/**
 * Get the current node's identity configuration
 * @returns The identity configuration for this node
 */
export function GetNodeIdentity(): NodeIdentityConfig {
    return getConfigInstance().identity;
}
export function IsCreatorIdentity(): boolean {
    const identity = getConfigInstance().identity;
    return identity.role === 'creator';
}

export function IsValidatorIdentity(): boolean {
    const identity = getConfigInstance().identity;
    return identity.role === 'validator';
}

/** The other machines of the Accountable Node's cluster (this machine's own entry left out); empty without a cluster section */
export function ClusterMachines(): ClusterMachineConfig[] {
    return (getConfigInstance().cluster ?? []).filter(machine => machine.self !== true);
}

/**
 * true on a machine of the Accountable Node started with --standby: it produces nothing and applies the batch
 * entries of the active machine. Fixed for the run of the process until the leader election decides it.
 */
export function IsStandby(): boolean {
    getConfigInstance();
    return cliParams.standby === true;
}

/** true on the machine of the Accountable Node that produces blocks: the creator role and not standby */
export function IsActiveCreator(): boolean {
    return IsCreatorIdentity() && !IsStandby();
}

/**
 * Get the test script configuration (if available)
 * @returns The test script configuration or null if not defined
 */
export function TestScriptConfig(): TestScriptConfig | null {
    const config = getConfigInstance();
    return config.testScript || null;
}

/**
 * Size of one log file before rotation, in pino-roll units; the config file's logMaxFileSize or 50m
 */
export function LogMaxFileSize(): string {
    return getConfigInstance().logMaxFileSize ?? DEFAULT_LOG_MAX_FILE_SIZE;
}

/**
 * Number of rotated log files kept next to the active one; the config file's logMaxFileCount or 20
 */
export function LogMaxFileCount(): number {
    return getConfigInstance().logMaxFileCount ?? DEFAULT_LOG_MAX_FILE_COUNT;
}
    
/**
 * Initialize the config service with CLI parameters
 * This should be called once during bootstrap before any config getters
 * @param params CLI parameters parsed by bootstrap
 */
export function initConfig(params: ConfigInitParams): void {
    if (configInstance) {
        throw new AppError(
            ErrorCode.ERR_NOT_INITIALIZED,
            'Config already initialized - cannot re-initialize'
        );
    }
    cliParams = params;
    // Trigger config loading by calling getConfigInstance
    const config = getConfigInstance();

    // The config file's logLevel takes precedence over the LOGLEVEL environment variable
    startupLogLevel = logger.level();
    if (config.logLevel) {
        logger.setLevel(config.logLevel);
    }
}

/**
 * Reset the config singleton (for testing purposes only)
 * This allows tests to reinitialize config with different environment variables
 */
export function resetConfigForTesting(): void {
    configInstance = null;
    policyFileInstance = null;
    configMeta = null;
    configFilePath = null;
    startupLogLevel = null;
    cliParams = {};
}

export function ConfigResolution(): ConfigResolutionMeta {
    getConfigInstance();
    if (!configMeta) {
        throw new AppError(
            ErrorCode.ERR_NOT_INITIALIZED,
            'Config resolution metadata is not available'
        );
    }
    return { ...configMeta };
}
