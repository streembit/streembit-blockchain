/**
 * Streembit - application start (Phase 1)
 *
 * Starts the node in three steps, each a function the bootstrap scripts can also call:
 *  - initNodeConfig: the config and the logger
 *  - openNodeStorage: the storage and the registry
 *  - startNodeRuntime: the services, the engines, the peer mesh, the HTTP server and the block consumer
 *
 * main() then registers the listener for the machine's status and joins the cluster: the cluster service
 * announces when this machine becomes active or standby, and the services that only the active machine runs
 * (the mint scheduler, the lookup client) are started and stopped on that event.
 *
 * This file coordinates only: it calls the init of each service and holds no logic of theirs. The process
 * signals (SIGINT, SIGTERM) are handled in index.ts.
 */

import {
    Network, ChainId, DataDir, RestConfig,
    ConfigResolution, initConfig, LogMaxFileSize, LogMaxFileCount,
    type ConfigInitParams, type NetworkName,
    IsValidatorIdentity, IsCreatorIdentity
} from "../common/services/config";
import { initCluster, joinCluster, onNodeStatusChange, getNodeStatus, NodeStatus } from "../common/services/cluster";
import { logger, initLogger } from "../common/util/logger";
import { makeStorage } from "../storage/factory";
import { configureStorage } from "../storage/index";
import { initEngineService } from '../consensus/engine/EngineService';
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
import { startMintScheduler, stopMintScheduler } from "../consensus/engine/MintEpochScheduler";
import { startLookupClient, stopLookupClient } from "../accountable_node/LookupClient";

const ALLOWED_FLAGS = new Set(["--config", "--data-dir", "--network", "--rest-host"]);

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
        logger.info("[appstart] config sources", { ...resolutionMeta });

        // 1) Load configuration - using service pattern with individual getter functions
        const network = Network();
        const chainId = ChainId();
        logger.info(`[appstart] network=${network} chainId=${chainId}`);
        const dataDir = DataDir();
        logger.info(`[appstart] dataDir=${dataDir}`);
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
 * external server and the block consumer. The mint scheduler and the lookup client are not started here: they
 * follow the machine's status (onNodeStatus).
 */
export async function startNodeRuntime(): Promise<void> {
        // The status this machine starts with, held by the cluster service
        await initCluster();

        const isValidator: boolean = IsValidatorIdentity();
        logger.info(`[appstart] isValidator=${isValidator}`);

        const identity = await getCurrentNodeIdentity();
        logger.info("[appstart] current node identity resolved", { nodeId: identity.nodeId, role: identity.role });

        // The machine that produces blocks: the creator role, and not a standby machine of the Accountable Node's cluster
        const isCreator: boolean = getNodeStatus() === NodeStatus.ACTIVE;
        const isStandby: boolean = getNodeStatus() === NodeStatus.STANDBY;
        logger.info(`[appstart] isCreator=${isCreator} isStandby=${isStandby}`);

        // The signature checks of intake, set checks and inbound blocks run on worker threads
        initVerifyPool();

        if (isCreator) {
            //Initialize these for accountable nodes - NOT for validators
            // Load accountable nodes from registry
            const accountableNodes = await getAccountableNodes();
            logger.debug(`[appstart] Loaded ${accountableNodes.length} accountable nodes`);

            // populate the deposits list
            const deposits = await getDeposits();
            logger.debug(`[appstart] Loaded ${deposits ? deposits.length : '0'} accountable node deposits`);

            // initialize the validator service
            await initValidatorSrvc();
        }

        if (IsCreatorIdentity()) {
            // The mempool runs on every machine of the Accountable Node: the pool is the queue, the batcher pulls
            // sets from it for the engine service, which becomes the batcher's set consumer below.
            const transactionPool = initTransactionPool();
            logger.info(`[appstart] TransactionPool initialized with size limit: ${transactionPool.getStats().maxSize}`);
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

        // The engine service creates the engines of this node and hands sets and inbound blocks to the right one
        await initEngineService();
        logger.info(`Consensus engine started in mode: ${mode}`);

        // The publisher decides by the node's role whether it starts, and by the machine's status whether it publishes
        Synchronizer.startPublisher();

        // Contract service handlers must listen before any block can be applied: crash recovery,
        // inbound publishes on the external server and catch-up sync all replay contract calls,
        // and a contract's service request with no listener times out and fails the block.
        logger.info("Initializing contract service handlers...");
        initializeContractServiceHandlers();
        logger.info("Contract service handlers initialized");

        // Start the external P2P server (signed peer endpoints: publish, blocks, latest, attest)
        await startExternalServer();
        logger.info('[appstart] External P2P server started');

        // Start consuming blocks from transport (catch-up sync + periodic tip polling)
        await Synchronizer.startConsumer();
        logger.info('[appstart] Block consumer started');

        // REST API server startup
        const restConfig = RestConfig();
        logger.info(`[appstart] REST config: publicPort=${restConfig.publicPort}`);
}

/**
 * The machine became active or standby: start or stop the services that only the active machine of the
 * Accountable Node runs. The mint scheduler submits the mint transactions; the lookup client is the bridge between
 * the contracts' lookup request cells and the lookup worker, and is off without a lookup config. A failure is
 * logged and the node keeps running: this is called from the status event, where nothing awaits it.
 */
export async function onNodeStatus(status: NodeStatus): Promise<void> {
    try {
        if (status === NodeStatus.ACTIVE) {
            logger.info("[appstart] This machine is active: starting the mint scheduler and the lookup client");
            await startMintScheduler();
            await startLookupClient();
        } else {
            logger.info("[appstart] This machine is standby: stopping the mint scheduler and the lookup client");
            stopMintScheduler();
            stopLookupClient();
        }
    } catch (error) {
        logger.error(`[appstart] The services of the ${status} status failed to start or stop: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** A node: its base, its runtime, then its place in the cluster */
export async function main() {
    try {
        await initNodeConfig();
        await openNodeStorage();
        await startNodeRuntime();

        // Everything is initialised: listen for the machine's status, then join the cluster, which announces it
        onNodeStatusChange(status => { void onNodeStatus(status); });
        await joinCluster();
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        const errorCode = error instanceof Error ? (error as any).code : undefined;
        logger.error(`[appstart] Fatal error during initialization: ${errorMsg}`, { error, code: errorCode });
        await logger.dispose();
        process.exit(1);
    }
}
