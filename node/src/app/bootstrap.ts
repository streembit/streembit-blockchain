/**
 * Streembit — Bootstrap (Phase-1)
 *
 * Responsibilities:
 *  - Load config (network, chainId, ports, dataDir)
 *  - Build DI context (clock, crypto, storage, REST servers, propagation client)
 *  - Start inbound REST servers (public + internal)
 *  - Start consensus engine loop (instant mode) when ready
 *  - Handle graceful shutdown (SIGINT/SIGTERM)
 *
 * NOTE:
 *  - All imports from adapters/ should stay in di.ts. This file coordinates only.
 *  - Keep bootstrap minimal; no business logic here.
 */

import {
    Network, ChainId, DataDir, RestConfig,
    ConfigResolution, initConfig, LogMaxFileSize, LogMaxFileCount,
    type ConfigInitParams, type NetworkName,
    IsValidatorIdentity, IsActiveCreator, IsStandby
} from "../common/services/config";
import { logger, initLogger } from "../common/util/logger";
import { makeStorage } from "../storage/factory";
import { configureStorage } from "../storage/index";
import { Engine } from "../consensus/engine/Engine";
import { EngineActiveCreator } from '../consensus/engine/EngineActiveCreator';
import { EngineValidator } from '../consensus/engine/EngineValidator';
import { EngineStandbyCreator } from '../consensus/engine/EngineStandbyCreator';
import { registerEngine } from '../consensus/engine/engine-service';
import { initTransactionPool } from "../mempool/TransactionPool";
import { initTransactionBatcher } from "../mempool/TransactionBatcher";
import { initializeContractServiceHandlers } from "../core/contract/ContractEngine";
import { startExternalServer } from "../api/rest/index";
import { getPeerMesh } from "../api/rest/service/PeerMesh";
import { initRegistry, getCurrentNodeIdentity, getAccountableNodes, getDeposits, getPeers } from "../common/services/registry";
import { writeBootstrapPolicy } from "../core/utils/genesis_helper";
import { initValidatorSrvc } from "../consensus/validators/ValidatorService";
import { initVerifyPool } from "../common/services/verifypool";
import { initValidatorNode } from "../consensus/validators/ValidatorNode";
import * as Synchronizer from '../consensus/integration/Synchronizer';
import { initBlockTransport } from "../net/http/HttpBlockTransport";
import { startMintScheduler } from "../consensus/engine/MintEpochScheduler";
import { startLookupClient } from "../accountable_node/LookupClient";

void startMintScheduler;

const ALLOWED_FLAGS = new Set(["--config", "--data-dir", "--network", "--rest-host", "--cli", "--standby"]);

// for TypeScript compiler

/**
 * Parse CLI arguments and return config initialization parameters
 * This is the single entry point for CLI argument parsing
 */
function parseCliArgs(): ConfigInitParams {
    const argv = process.argv.slice(2);
    const params: ConfigInitParams = {};

    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (!token.startsWith("--")) {
            continue;
        }

        const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

        // Validate flag
        if (!ALLOWED_FLAGS.has(flag)) {
            throw new Error(`Unknown CLI flag: ${flag}`);
        }

        // Skip --cli flag (used for CLI mode detection)
        if (flag === "--cli") {
            continue;
        }

        // --standby takes no value: this machine of the Accountable Node starts as a standby machine
        if (flag === "--standby") {
            params.standby = true;
            continue;
        }

        // Extract value
        let value: string;
        if (token.includes("=")) {
            value = token.substring(token.indexOf("=") + 1);
            if (!value) {
                throw new Error(`Flag ${flag} requires a value`);
            }
        } else {
            const next = argv[i + 1];
            if (!next || next.startsWith("--")) {
                throw new Error(`Flag ${flag} requires a value`);
            }
            value = next;
            i += 1;
        }

        // Map to config params
        switch (flag) {
            case "--config":
                params.configPath = value;
                break;
            case "--network":
                params.network = value as NetworkName;
                break;
            case "--data-dir":
                params.dataDir = value;
                break;
            case "--rest-host":
                params.restHost = value;
                break;
        }
    }

    return params;
}


/**
 * The node's config and logger. The Accountable Node's bootstrap script deletes the data directory after this
 * (DataDir() is known, the database is not open yet), then opens the storage before the runtime.
 */
export async function initNodeConfig(params?: ConfigInitParams): Promise<void> {
        // The given params (a bootstrap script), else the CLI arguments; until initLogger runs the logger writes to stdout
        const cliParams = params ?? parseCliArgs();
        initConfig(cliParams);

        // Logger sinks: stdout, the rotated log file and Better Stack when its env variables are set
        initLogger({ logFile: "streembit_bc_log", maxFileSize: LogMaxFileSize(), maxFileCount: LogMaxFileCount() });

        const resolutionMeta = ConfigResolution();
        logger.info("[bootstrap] config sources", { ...resolutionMeta });

        // 1) Load configuration - using service pattern with individual getter functions
        const network = Network();
        const chainId = ChainId();
        logger.info(`[bootstrap] network=${network} chainId=${chainId}`);
        const dataDir = DataDir();
        logger.info(`[bootstrap] dataDir=${dataDir}`);
}

/**
 * The node's storage and registry, at the configured data directory. The runtime's validator service reads the
 * bootstrap policy, which this writes into a store that has none.
 */
export async function openNodeStorage(): Promise<void> {
        const dataDir = DataDir();
        logger.info("Initializing storage...");

        // Create storage path based on network config
        const storagePath = dataDir;
        const storage = await makeStorage('leveldb', {
            leveldb: { path: storagePath }
        });
        configureStorage(storage);

        logger.debug(`Storage initialized at: ${storagePath}`);

        // A store without a policy gets the bootstrap policy and the genesis timestamp of the policy file
        await writeBootstrapPolicy();

        // initialize the registry provider
        await initRegistry();
}

/**
 * The node's runtime, on the config and storage initNodeConfig and openNodeStorage prepared: the validator service and mempool (creator), the peer
 * mesh and block transport, the validator node listener (validator), the engine, the contract handlers, the
 * external server, the block consumer and the mint scheduler (creator).
 */
export async function startNodeRuntime(): Promise<void> {
        const isValidator: boolean = IsValidatorIdentity();
        logger.info(`[bootstrap] isValidator=${isValidator}`);

        const identity = await getCurrentNodeIdentity();
        logger.info("[bootstrap] current node identity resolved", { nodeId: identity.nodeId, role: identity.role });

        // The machine that produces blocks: the creator role, and not a standby machine of the Accountable Node's cluster
        const isCreator: boolean = IsActiveCreator();
        const isStandby: boolean = IsStandby();
        logger.info(`[bootstrap] isCreator=${isCreator} isStandby=${isStandby}`);

        // The signature checks of intake, set checks and inbound blocks run on worker threads
        initVerifyPool();

        if (isCreator) {
            //Initialize these for accountable nodes - NOT for validators
            // Load accountable nodes from registry
            const accountableNodes = await getAccountableNodes();
            logger.debug(`[bootstrap] Loaded ${accountableNodes.length} accountable nodes`);

            // populate the deposits list
            const deposits = await getDeposits();
            logger.debug(`[bootstrap] Loaded ${deposits ? deposits.length : '0'} accountable node deposits`);

            // initialize the validator service
            await initValidatorSrvc();

            // The mempool runs on the creator only: the pool is the queue, the batcher pulls sets from it for
            // the engine, which registers as the batcher's set consumer below.
            const transactionPool = initTransactionPool();
            logger.info(`[bootstrap] TransactionPool initialized with size limit: ${transactionPool.getStats().maxSize}`);
            initTransactionBatcher();
        }

        // Initialize the HTTP peer mesh and block transport
        logger.info("Initializing peer mesh and block transport...");
        const peers = await getPeers();
        getPeerMesh().initPeers(peers, identity.nodeId);
        await initBlockTransport();
        logger.info("Peer mesh and block transport initialized");

        // If validator mode, start validator node listener
        if (isValidator === true) {
            logger.info("Starting validator node (VALIDATOR_MODE=true)...");
            await initValidatorNode();
            logger.info("Validator node started and listening for set requests");
        }

        // Initialize consensus engine for full nodes (before consumer starts)
        logger.info("Node is configured as FULL_NODE");

        const mode = process.env.CONSENSUS_MODE;

        // The engine by the node's role: the active creator builds the blocks from sets, a standby machine writes the
        // batch entries the active machine ships, the validator replays the blocks it receives
        const engine: Engine = isCreator ? new EngineActiveCreator() : isStandby ? new EngineStandbyCreator() : new EngineValidator();

        registerEngine(engine);
        await engine.create();
        logger.info(`Consensus engine started in mode: ${mode}`);

        if (isCreator) {
            // start the publisher at the Synchroniser
            Synchronizer.startPublisher();
        }

        // Contract service handlers must listen before any block can be applied: crash recovery,
        // inbound publishes on the external server and catch-up sync all replay contract calls,
        // and a contract's service request with no listener times out and fails the block.
        logger.info("Initializing contract service handlers...");
        initializeContractServiceHandlers();
        logger.info("Contract service handlers initialized");

        // Start the external P2P server (signed peer endpoints: publish, blocks, latest, attest)
        await startExternalServer();
        logger.info('[bootstrap] External P2P server started');

        // Start consuming blocks from transport (catch-up sync + periodic tip polling)
        await Synchronizer.startConsumer();
        logger.info('[bootstrap] Block consumer started');

        // Start mint scheduler for creator nodes
        if (isCreator) {
            logger.info("[bootstrap] Starting mint epoch scheduler (creator node)...");
            await startMintScheduler();
            logger.info("[bootstrap] Mint epoch scheduler started");

            // The bridge between the contracts' lookup request cells and the lookup worker; off without a lookup config
            await startLookupClient();
        }

        // REST API server startup
        const restConfig = RestConfig();
        logger.info(`[bootstrap] REST config: publicPort=${restConfig.publicPort}`);
}

/** A node: its base, then its runtime */
export async function main() {
    try {
        await initNodeConfig();
        await openNodeStorage();
        await startNodeRuntime();
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        const errorCode = error instanceof Error ? (error as any).code : undefined;
        logger.error(`[bootstrap] Fatal error during initialization: ${errorMsg}`, { error, code: errorCode });
        await logger.dispose();
        process.exit(1);
    }
}
