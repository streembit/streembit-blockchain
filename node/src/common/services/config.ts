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
  STREEMBIT_NETWORK=testnet npx ts-node node/src/app/appstart.ts

  Or export the environment variable first:
  export STREEMBIT_NETWORK=testnet npx ts-node node/src/app/appstart.ts

 */

import * as fs from "fs";
import * as path from "path";

import { type PeerRole, type BootstrapPolicy, type BootstrapPolicyFile, type SignerPublicKey, type NetworkName, BOOTSTRAP_MIN_VALIDATORS, MAX_ALLOWED_SIGNATURES, NETWORKS, NETWORK_VERSION, CHAIN_SCHEMES } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../errors/index';
import { decodePublicKey, encodePublicKey, decodeSecret, isKeyPair, samePublicKey, configureNetwork, configuredChainId } from 'streembit-bc-sdk';
import { logger, type LogLevel } from "../util/logger";

// The networks are those of streembit-bc-types; the name is exported for the callers of this service
export type { NetworkName };

// Where the node takes its policy file from: the installed registry package, or a local file (devnet only)
export type PolicyMode = "local" | "registry";

export interface NodeConsensusConfig {
    mode: "instant" | "epoch";
    minValidators: number;
    blockTime: number;          // seconds; 0 for "asap" in instant mode
    depositMultiplier: number;  // 2 for D >= 2xTV
}

/**
 * The transaction set values; a top-level section.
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
    corsOrigins?: string[]; // Browser origins allowed on the public API routes, e.g. https://app.example.org; none by default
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

// A config file and a policy file write a public key as the public key string a person handles (Base32, with its
// scheme and a checksum inside). The config service reads each once into the key object the node works with.
export interface PeerConfig {
    nodeId: string;
    name: string;
    roles: PeerRole[];
    baseUrl: string;
    publicKey: SignerPublicKey;
}

export interface NodeIdentityConfig {
    nodeId: string;
    role: 'creator' | 'validator';
    publicKey: SignerPublicKey;
    privkeyEnv: string;  // Environment variable name for the secret string of the node's key
    deposit: string; // Deposit amount in SBRIT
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

/**
 * The etcd cluster that decides which machine of the Accountable Node is active: the machine that holds the lease.
 * Only with a cluster section. Absent, the operator's commands decide.
 */
export interface EtcdConfig {
    // The client addresses of the etcd members, for example http://127.0.0.1:2379; every machine lists all of them
    hosts: string[];
    // The lease time in seconds; default 6. The lease is renewed every third of it, the active machine stops itself
    // after two thirds without a confirmation, and etcd elects another machine after the whole of it
    leaseSeconds?: number;
}

export interface NodeConfig {
    network: NetworkName;
    // The chain of the network this node runs, one of NETWORK_CHAIN_IDS of streembit-bc-types; the first of the network when left out
    chainId?: number;
    // optional in file; will be resolved to an absolute path
    dataDir?: string;
    // Current node's identity
    identity: NodeIdentityConfig;
    consensus: NodeConsensusConfig;
    // Transaction set values of the creator; required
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
    // Optional lookup worker connection; creator only
    lookup?: LookupConfig,
    // Optional cluster of the Accountable Node's machines; creator only. Absent, the node is one machine, always active
    cluster?: ClusterMachineConfig[],
    // Optional etcd cluster holding the lease of the active machine; only with a cluster section
    etcd?: EtcdConfig,
    // Optional path of the operator command socket: a socket file on Linux; on Windows the pipe name is derived from it. Absent, the node takes no operator commands
    commandSocket?: string,
    // Optional log level; takes precedence over the LOGLEVEL environment variable
    logLevel?: LogLevel,
    // Optional log file rotation: size of one file in pino-roll units (k, m, g; default 50m) and the number of rotated files kept (default 20)
    logMaxFileSize?: string,
    logMaxFileCount?: number
}

const LOG_LEVELS: LogLevel[] = ['error', 'warn', 'info', 'debug', 'trace'];

// Log file rotation defaults, used when the config file does not set the fields
const DEFAULT_LOG_MAX_FILE_SIZE = '50m';
const DEFAULT_LOG_MAX_FILE_COUNT = 20;
// pino-roll size: a number with an optional k, m or g unit
const LOG_MAX_FILE_SIZE_PATTERN = /^[0-9]+[kmg]?$/;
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
}

// Store CLI parameters passed during initialization
let cliParams: ConfigInitParams = {};

/** Determine network from CLI or env; fallback to devnet. */
function resolveNetwork(): ValueResolution<NetworkName> {
    const envNet = (process.env.STREEMBIT_NETWORK || "").toLowerCase();
    const cliNet = cliParams.network?.toLowerCase();
    const allowed = new Set<NetworkName>(NETWORKS);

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

/** A config or policy entry as its file writes it: the public key as a public key string */
type WithKeyText<T> = Omit<T, 'publicKey'> & { publicKey: string };

/** The config as its file writes it */
type NodeConfigFile = Omit<NodeConfig, 'identity' | 'peers'> & { identity: WithKeyText<NodeIdentityConfig>; peers: WithKeyText<PeerConfig>[] };

/** The policy file as it is written */
type BootstrapPolicyFileText = Omit<BootstrapPolicyFile, 'policy'> & {
    policy: Omit<BootstrapPolicy, 'accountableNode' | 'validators'> & { accountableNode: { nodeId: string; publicKey: string }; validators: { validatorId: string; publicKey: string }[] };
};

/** The key object of a public key string of a file; throws naming the field when the string is not one */
function readPublicKey(text: unknown, field: string): SignerPublicKey {
    if (typeof text !== 'string' || !text) {
        throw new Error(`${field} must be a public key string`);
    }
    try {
        return decodePublicKey(text);
    } catch (error) {
        throw new Error(`${field} is not a valid public key string: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** The peers of a config file, each public key string read once into its key object */
function readPeers(file: NodeConfigFile): PeerConfig[] {
    return (file.peers ?? []).map((peer, index) => {
        try {
            return { ...peer, publicKey: readPublicKey(peer.publicKey, `peers[${index}].publicKey (${String(peer.nodeId)})`) };
        } catch (error) {
            throw new AppError(ErrorCode.ERR_INVALID_PUBLIC_KEY, `Invalid config: ${error instanceof Error ? error.message : String(error)}`, { field: 'peers' });
        }
    });
}

/**
 * The rules a peers list must meet for this node, checked at start and at every reload of the peers. A non-creator
 * node syncs from an Accountable Node peer, so it needs one with a baseUrl. The machines of a cluster sign with the
 * node's own key and are looked up under the node's own id, so with a cluster section that id must be in the list
 * with the creator role.
 */
function checkPeerRules(nodeId: string, role: string, peers: PeerConfig[], hasCluster: boolean): void {
    if (role !== 'creator' && !peers.some((peer) => peer.nodeId !== nodeId && !!peer.baseUrl && (peer.roles ?? []).includes('creator'))) {
        throw new Error(`Invalid config: node ${nodeId} has role ${role} but the peers list has no other node with the creator role and a baseUrl; a non-creator node cannot sync without an Accountable Node peer`);
    }
    if (hasCluster && !peers.some(peer => peer.nodeId === nodeId && (peer.roles ?? []).includes('creator'))) {
        throw new Error(`Invalid config: with a cluster section the peers list must hold this node (${nodeId}) with the creator role; the machines of the cluster authenticate each other under it`);
    }
}

function readConfigFile(configPath: string): NodeConfigFile {
    if (!fs.existsSync(configPath)) {
        throw new AppError(
            ErrorCode.ERR_CONFIG_NOT_FOUND,
            `Config not found: ${configPath}`,
            { path: configPath }
        );
    }
    const json = JSON.parse(fs.readFileSync(configPath, "utf8")) as NodeConfigFile;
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

type ResolvedNodeConfig = NodeConfig & { chainId: number; dataDir: string; rest: NodeRestConfig & { host: string; corsOrigins: string[] } };

// The package that holds the published policy files
const REGISTRY_PACKAGE = 'streembit-blockchain-registry';

// Private singleton instance
let configInstance: ResolvedNodeConfig | null = null;
// The policy file the config names, loaded at its first use
let policyFileInstance: BootstrapPolicyFile | null = null;
let configMeta: ConfigResolutionMeta | null = null;
// The path of the config file the instance was loaded from; the peers are read from it again at a reload
let configFilePath: string | null = null;

function ensureValidNetworkName(network: string): asserts network is NetworkName {
    if (!(NETWORKS as readonly string[]).includes(network)) {
        throw new AppError(
            ErrorCode.ERR_CONFIG_INVALID_NETWORK,
            `Invalid network value in configuration file: ${network}`,
            { network, allowed: [...NETWORKS] }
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
/** The cluster section; the rule it sets for the peers list is in checkPeerRules */
function validateCluster(config: NodeConfig): void {
    const cluster = config.cluster;
    if (cluster === undefined) {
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
}

// The lease time when the etcd section names none, and the shortest one allowed: the lease is renewed every third of it
const ETCD_LEASE_SECONDS = 6;
const ETCD_LEASE_SECONDS_MIN = 3;

/** The etcd section: member addresses and the lease time; it needs the cluster section, whose machines campaign for the lease */
function validateEtcd(config: NodeConfig): void {
    const etcd = config.etcd;
    if (etcd === undefined) {
        return;
    }
    if (config.cluster === undefined) {
        throw new Error('Invalid config: the etcd section needs the cluster section; the machines of the cluster campaign for the lease');
    }
    if (!Array.isArray(etcd.hosts) || etcd.hosts.length === 0 || etcd.hosts.some(host => typeof host !== 'string' || !isOrigin(host))) {
        throw new Error(`Invalid config: etcd.hosts must list the client address of every etcd member, each written as scheme://host[:port]; got ${JSON.stringify(etcd.hosts)}`);
    }
    if (etcd.leaseSeconds !== undefined && (!Number.isInteger(etcd.leaseSeconds) || etcd.leaseSeconds < ETCD_LEASE_SECONDS_MIN)) {
        throw new Error(`Invalid config: etcd.leaseSeconds must be a whole number of seconds, at least ${ETCD_LEASE_SECONDS_MIN}; got ${JSON.stringify(etcd.leaseSeconds)}`);
    }
}

/** The operator command socket: a file path, when given */
function validateCommandSocket(commandSocket: string | undefined): void {
    if (commandSocket !== undefined && (typeof commandSocket !== 'string' || commandSocket.trim().length === 0)) {
        throw new Error('Invalid config: commandSocket must be the path of the operator command socket file, such as /run/streembit/node.sock');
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
/** The policy of a policy file with every public key string read into its key object; the rest is checked by validateBootstrap */
function readPolicy(policy: BootstrapPolicyFileText['policy'] | undefined, filePath: string): BootstrapPolicy {
    if (!policy || typeof policy !== 'object' || !policy.accountableNode || !Array.isArray(policy.validators)) {
        throw new Error(`Invalid policy file ${filePath}: the "policy" section is required with accountableNode, validators, approvalThreshold and approvalSender`);
    }
    try {
        return {
            ...policy,
            accountableNode: { ...policy.accountableNode, publicKey: readPublicKey(policy.accountableNode.publicKey, 'policy.accountableNode.publicKey') },
            validators: policy.validators.map((v, index) => ({ ...v, publicKey: readPublicKey(v?.publicKey, `policy.validators[${index}].publicKey`) }))
        };
    } catch (error) {
        throw new Error(`Invalid policy file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function validateBootstrap(policy: BootstrapPolicy | undefined): void {
    if (!policy || typeof policy !== 'object') {
        throw new Error('Invalid policy file: the "policy" section is required with accountableNode, validators, approvalThreshold and approvalSender');
    }
    const an = policy.accountableNode;
    if (!an || typeof an.nodeId !== 'string' || !an.nodeId || !an.publicKey) {
        throw new Error('Invalid policy file: policy.accountableNode must have a nodeId and a publicKey');
    }
    if (!Array.isArray(policy.validators) || policy.validators.length < BOOTSTRAP_MIN_VALIDATORS) {
        throw new Error(`Invalid policy file: policy.validators must list at least ${BOOTSTRAP_MIN_VALIDATORS} validators, got ${Array.isArray(policy.validators) ? policy.validators.length : 0}`);
    }
    for (const v of policy.validators) {
        if (!v || typeof v.validatorId !== 'string' || !v.validatorId || !v.publicKey) {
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
    if (policy.validators.some((v, index) => policy.validators.findIndex(other => samePublicKey(other.publicKey, v.publicKey)) !== index)) {
        throw new Error('Invalid policy file: policy.validators lists a publicKey more than once');
    }
    if (policy.validators.some(v => samePublicKey(v.publicKey, an.publicKey))) {
        throw new Error('Invalid policy file: the bootstrap Accountable Node publicKey is also a bootstrap validator publicKey');
    }
    if (policy.approvalThreshold > MAX_ALLOWED_SIGNATURES) {
        throw new Error(`Invalid policy file: policy.approvalThreshold ${policy.approvalThreshold} is above ${MAX_ALLOWED_SIGNATURES}, the most signatures a transaction may carry`);
    }
}

/**
 * Read and validate a config file. A changed file takes effect at the next start of the process.
 */
function loadValidatedConfig(configPath: string, networkSource: ResolutionSource): { config: ResolvedNodeConfig; meta: ConfigResolutionMeta } {
    const file = readConfigFile(configPath);

    ensureValidNetworkName(file.network);

    // The network and its chain id are registered with the SDK here, once: every transaction is built, and everything is signed and verified, for them
    try {
        configureNetwork(file.network, file.chainId);
    } catch (error) {
        throw new AppError(ErrorCode.ERR_CONFIG_INVALID_NETWORK, `Invalid config: ${error instanceof Error ? error.message : String(error)}`, { network: file.network, chainId: file.chainId });
    }

    // Validate identity section exists
    if (!file.identity) {
        throw new AppError(
            ErrorCode.ERR_CONFIG_NOT_FOUND,
            'Config file must contain "identity" section',
            { configFile: configPath }
        );
    }

    // Validate identity fields
    const { nodeId, role, privkeyEnv } = file.identity;
    if (!nodeId || !role || !file.identity.publicKey || !privkeyEnv) {
        throw new AppError(
            ErrorCode.ERR_ENV_VAR_INVALID,
            'identity section must contain: nodeId, role, publicKey, privkeyEnv',
            { identity: file.identity }
        );
    }

    // The keys of the file, each read once into its key object
    let publicKey: SignerPublicKey;
    try {
        publicKey = readPublicKey(file.identity.publicKey, 'identity.publicKey');
    } catch (error) {
        throw new AppError(ErrorCode.ERR_INVALID_PUBLIC_KEY, `Invalid config: ${error instanceof Error ? error.message : String(error)}`, { field: 'identity.publicKey' });
    }
    const peers = readPeers(file);
    const base: NodeConfig = { ...file, identity: { ...file.identity, publicKey }, peers };

    logger.debug(`Validating identity for identity.nodeId=${nodeId}, role=${role}, publicKey=${file.identity.publicKey}, privkeyEnv=${privkeyEnv}`);

    // The secret of the node's key must belong to the public key of the config
    if (role === 'creator' || role === 'validator') {
        const secretText = process.env[privkeyEnv];

        if (!secretText) {
            throw new AppError(
                ErrorCode.ERR_ENV_VAR_MISSING,
                `Private key environment variable ${privkeyEnv} is not set`,
                { privkeyEnv, role }
            );
        }

        let matches: boolean;
        try {
            const secret = decodeSecret(secretText);
            matches = secret.scheme === publicKey.scheme && isKeyPair({ ...publicKey, keysecret: secret.keysecret });
        } catch (error) {
            throw new AppError(ErrorCode.ERR_ENV_VAR_INVALID, `The value of ${privkeyEnv} is not a valid secret string: ${error instanceof Error ? error.message : 'unknown error'}`, { privkeyEnv, role });
        }
        if (!matches) {
            throw new AppError(ErrorCode.ERR_ENV_VAR_INVALID, 'Key pair validation failed: the public key of the config does not belong to the secret', { privkeyEnv, role });
        }
        // A key of a scheme the protocol version of the network does not accept could sign nothing
        const version = NETWORK_VERSION[file.network];
        if (!CHAIN_SCHEMES[version].includes(publicKey.scheme)) {
            throw new AppError(ErrorCode.ERR_INVALID_PUBLIC_KEY, `Invalid config: the signature scheme "${publicKey.scheme}" of identity.publicKey is not accepted by protocol version ${version} of ${file.network}; the accepted schemes are ${CHAIN_SCHEMES[version].join(', ')}`, { field: 'identity.publicKey', scheme: publicKey.scheme });
        }
        logger.debug(`Key pair validation succeeded for nodeId=${nodeId}, role=${role}`);
    }

    // Validate role
    if (!['creator', 'validator'].includes(role)) {
        throw new AppError(
            ErrorCode.ERR_ENV_VAR_INVALID,
            'identity.role must be: creator or validator',
            { role, validRoles: ['creator', 'validator'] }
        );
    }

    validateSets(base.sets);
    validatePolicySource(base);
    validateCluster(base);
    checkPeerRules(nodeId, role, peers, base.cluster !== undefined);
    validateEtcd(base);
    validateCommandSocket(base.commandSocket);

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
        throw new Error(`Invalid config: rest.corsOrigins must be a list of browser origins written as scheme://host[:port] with no path or trailing slash, such as https://app.example.org; got ${JSON.stringify(corsOrigins)}`);
    }

    return {
        config: {
            ...base,
            chainId: configuredChainId(),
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
 * This ensures the config is loaded exactly once.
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

// Export individual getter functions for each config value


/**
 * The protocol version of this node's network, NETWORK_VERSION of streembit-bc-types
 */
export function Version(): number {
    return NETWORK_VERSION[getConfigInstance().network];
}

/**
 * Get the chain ID for the current network
 * @returns The chain ID number
 */
export function ChainId(): number {
    return getConfigInstance().chainId;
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
 * The creator's transaction set values. The batcher, the pool and the set service read them at every use and keep no copy.
 */
export function Sets(): SetsConfig {
    return getConfigInstance().sets;
}

/**
 * The commandSocket value of a config file, read without starting the config service: no identity check, so no
 * private key is needed. For the operator's command script, a separate short process that must not hold the
 * node's key. Returns null when the file names no command socket.
 */
export function readCommandSocket(configPath: string): string | null {
    const json = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { commandSocket?: string };
    validateCommandSocket(json.commandSocket);
    return json.commandSocket ?? null;
}

/** The path of the operator command socket, or null when the config has none: the node then takes no operator commands */
export function CommandSocket(): string | null {
    return getConfigInstance().commandSocket ?? null;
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

    let text: BootstrapPolicyFileText;
    try {
        text = JSON.parse(fs.readFileSync(filePath, 'utf8')) as BootstrapPolicyFileText;
    } catch (error) {
        throw new Error(`Policy file ${filePath} cannot be read as JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!text || typeof text !== 'object') {
        throw new Error(`Invalid policy file ${filePath}: not an object`);
    }
    const file: BootstrapPolicyFile = { ...text, policy: readPolicy(text.policy, filePath) };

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

// The contract inputs folder a devnet node with a local policy file reads
const LOCAL_POLICY_CONTRACT_INPUTS = 'devnet-1';

/**
 * A contract input file of the bootstrap (governance_rules.json, mint_rules.json, acnode_application.json), parsed:
 * from the folder of this node's policy in the registry package, contract-inputs/<policy name>/<file name>.
 */
export function GetContractInput(fileName: string): any {
    const config = getConfigInstance();
    const folder = config.policyMode === 'registry' ? config.policyFile : LOCAL_POLICY_CONTRACT_INPUTS;
    let filePath: string;
    try {
        filePath = require.resolve(`${REGISTRY_PACKAGE}/contract-inputs/${folder}/${fileName}`);
    } catch {
        throw new Error(`Contract input "${folder}/${fileName}" not found in the installed ${REGISTRY_PACKAGE} package`);
    }
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
        throw new Error(`Contract input file ${filePath} cannot be read as JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
}

export function GetPeers(): PeerConfig[] {
    return getConfigInstance().peers || [];
}

export function GetPeerByNodeId(nodeId: string): PeerConfig | undefined {
    return GetPeers().find(peer => peer.nodeId === nodeId);
}

/** The node ids of the peers a reload added, changed (address, key, roles or name) and removed */
export interface PeersChange {
    added: string[];
    changed: string[];
    removed: string[];
}

function samePeer(a: PeerConfig, b: PeerConfig): boolean {
    return a.baseUrl === b.baseUrl && a.name === b.name && (a.roles ?? []).join(',') === (b.roles ?? []).join(',') && samePublicKey(a.publicKey, b.publicKey);
}

/**
 * Read the peers section of the config file again and replace the list of the running node with it. The section is
 * checked as at start; a file that fails a check throws and the running list stays as it was. Nothing else of the
 * config is read again. Every module asks this service for a peer at the moment it uses one, so the new values
 * hold from the next request on.
 */
export function ReloadPeers(): PeersChange {
    const config = getConfigInstance();
    if (!configFilePath) {
        throw new AppError(ErrorCode.ERR_NOT_INITIALIZED, 'The config was not loaded from a file: there is no peers section to read again');
    }
    const peers = readPeers(readConfigFile(configFilePath));
    checkPeerRules(config.identity.nodeId, config.identity.role, peers, config.cluster !== undefined);

    const before = config.peers ?? [];
    const change: PeersChange = {
        added: peers.filter(peer => !before.some(old => old.nodeId === peer.nodeId)).map(peer => peer.nodeId),
        changed: peers.filter(peer => before.some(old => old.nodeId === peer.nodeId) && !samePeer(before.find(old => old.nodeId === peer.nodeId)!, peer)).map(peer => peer.nodeId),
        removed: before.filter(old => !peers.some(peer => peer.nodeId === old.nodeId)).map(old => old.nodeId)
    };
    configInstance = { ...config, peers };
    logger.info(`[config] Peers read again from ${configFilePath}: ${peers.length} peer(s), added ${change.added.join(',') || 'none'}, changed ${change.changed.join(',') || 'none'}, removed ${change.removed.join(',') || 'none'}`);
    return change;
}

/**
 * The config this node runs with, in the layout of the config file: the values as resolved at start (the data
 * directory, the chain id, the REST host and its origins) and the peers as last read, every public key as its
 * public key string. It holds no secret: identity.privkeyEnv is the name of a variable.
 */
export function LoadedConfig(): Record<string, unknown> {
    const config = getConfigInstance();
    return {
        ...config,
        identity: { ...config.identity, publicKey: encodePublicKey(config.identity.publicKey) },
        peers: (config.peers ?? []).map(peer => ({ ...peer, publicKey: encodePublicKey(peer.publicKey) }))
    };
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

/** The URL of this machine in the cluster section; null without a cluster section */
export function ClusterSelfUrl(): string | null {
    return (getConfigInstance().cluster ?? []).find(machine => machine.self === true)?.url ?? null;
}

/** The etcd members and the lease time in seconds; null without an etcd section, where the operator's commands decide */
export function EtcdLease(): { hosts: string[]; leaseSeconds: number } | null {
    const etcd = getConfigInstance().etcd;
    return etcd ? { hosts: etcd.hosts, leaseSeconds: etcd.leaseSeconds ?? ETCD_LEASE_SECONDS } : null;
}

/** The other machines of the Accountable Node's cluster (this machine's own entry left out); empty without a cluster section */
export function ClusterMachines(): ClusterMachineConfig[] {
    return (getConfigInstance().cluster ?? []).filter(machine => machine.self !== true);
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
