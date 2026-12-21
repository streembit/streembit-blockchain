/**
 * Streembit Blockchain Bootstrap Script - the Accountable Node
 *
 * Runs on the Accountable Node's machine with the Accountable Node's own key only. No Foundation key and no
 * validator private key is used; every bootstrap transaction is fee-free by type.
 *
 * 1. Cleans this node's database, opens the store (which writes the bootstrap policy and the genesis timestamp of
 *    the policy file) and starts block production and the HTTP server; the mint scheduler and the lookup client
 *    are not started
 * 2. Waits until a bootstrap policy validator is available to attest
 * 3. Deploys the governance, Accountable Node and validator contracts (BOOTSTRAP_DEPLOY); the first is block 1
 * 4. Initializes them, publishes the governance and mint rules, registers the Accountable Node (BOOTSTRAP_CALL);
 *    on devnet the application is registered with the node ID and public key of the bootstrap policy
 * 5. Waits for the bootstrap policy validators' registrations and approves each of them
 * 6. Parks the unsigned genesis approval (approveApplication) for the validators' signatures
 * 7. Waits for the bootstrap completion record and the Accountable Node ACTIVE
 * 8. Verifies the result in its stored state (the Accountable Node and every policy validator ACTIVE), prints it
 *    with the block count and the tip hash, waits until the validators hold the last block, and ends; a result
 *    that does not verify ends the script with an error
 *
 * The validators run scripts/bootstrap/validator-bootstrap.ts on their own machines: they register and sign
 * the genesis approval. Launch order and configs: scripts/bootstrap/README.md.
 *
 * Prerequisites:
 * - CONFIG_PATH: the Accountable Node's config, with its identity and the policy file (policyMode, policyFile)
 * - The identity's private key in the environment variable its privkeyEnv names
 * - The contract input files of the policy in the streembit-blockchain-registry package, compiled contracts in dist/
 *
 * Usage: node dist/scripts/bootstrap/bootstrap.js [--fnindex <n>]   runs the first n steps
 */

// Load .env file FIRST (before any other imports that use env vars)
import 'dotenv/config';

import { rm } from 'fs/promises';
import { existsSync } from 'fs';

import { initNodeConfig, openNodeStorage } from '../../node/src/app/appstart';
import { initVerifyPool, shutdownVerifyPool } from '../../node/src/common/services/verifypool';
import { initCluster, joinCluster } from '../../node/src/common/services/cluster';
import { logger } from '../../node/src/common/util/logger';
import { initTransactionPool } from '../../node/src/mempool/TransactionPool';
import { initTransactionBatcher } from '../../node/src/mempool/TransactionBatcher';
import { getPeerMesh } from '../../node/src/api/rest/service/PeerMesh';
import { initBlockTransport } from '../../node/src/net/http/HttpBlockTransport';
import { initEngineService } from '../../node/src/consensus/engine/EngineService';
import { initializeContractServiceHandlers } from '../../node/src/core/contract/ContractEngine';
import { startExternalServer } from '../../node/src/api/rest/index';
import * as Synchronizer from '../../node/src/consensus/integration/Synchronizer';
import { createTransaction, submitToPool } from '../../node/src/core/transaction/Transaction';
import { BootstrapCallTxCreator } from '../../node/src/core/transaction/txcreators/BootstrapCallTxCreator';
import { createPending, getPending, isThresholdReached, markStale, collectedSignatures } from '../../node/src/coordinator/pendingstore';
import { ContractCallTxCreator } from '../../node/src/core/transaction/txcreators/ContractCallTxCreator';
import { getSequence } from '../../node/src/core/account/Account';
import { submitRecord } from '../../node/src/api/rest/routes/multisig/handlers';
import { initValidatorSrvc, getValidatorAvailability } from '../../node/src/consensus/validators/ValidatorService';
import { DataDir, Network, GetNodeIdentity, GetBootstrapPolicy, GetContractInput } from '../../node/src/common/services/config';
import * as Store from '../../node/src/storage/index';
import { NSkey, ContractFiles, TxType, AccountableNodeStatus } from 'streembit-bc-types';
import type { BootstrapPolicy, BootstrapCompletion, ValidatorData, AccountableNodeData, TransactionSubmission, TxSignParam } from 'streembit-bc-types';
import { createUserAddress, createContractAddress, decodeSecret, encodePublicKey, samePublicKey } from 'streembit-bc-sdk';

// Contract inputs: the files of this node's policy in the registry package
const GOVERNANCE_RULES_FILE = 'governance_rules.json';
const GOVERNANCE_MINT_RULES_FILE = 'mint_rules.json';
const ACNODE_APPLICATION_FILE = 'acnode_application.json';

// The system contracts and their registry names (the file name without .js)
const SYSTEM_CONTRACTS = [
    { file: ContractFiles.GOVERNANCE, name: 'governance_v1' },
    { file: ContractFiles.ACCOUNTABLE_NODE, name: 'accountable_node_v1' },
    { file: ContractFiles.VALIDATOR, name: 'validator_v1' }
] as const;

// A transaction's state change normally lands within seconds; the validators' registrations wait for people
const TX_WAIT_MS = 60_000;
const POLL_MS = 500;
const PROGRESS_LOG_MS = 30_000;
// How often the Accountable Node checks its genesis approval request: retry a failed submission, replace an expired or stale request
const APPROVAL_CHECK_MS = 30_000;

interface AccountableNodeKey {
    address: string;
    signer: TxSignParam;    // the key pair: the public key of the identity and its secret
}

interface BootstrapState {
    governance?: string;
    accountableNode?: string;
    validator?: string;
    nodeId?: string;
    approvalId?: string;
}

const state: BootstrapState = {};

// ============================================================================
// SETUP
// ============================================================================

function getConfigPath(): string {
    const configPath = process.env.CONFIG_PATH || '';
    if (!configPath) {
        throw new Error('CONFIG_PATH environment variable must be set');
    }
    if (!existsSync(configPath)) {
        throw new Error(`Configuration file not found: ${configPath}`);
    }
    return configPath;
}

function validateFiles(): void {
    const required: string[] = [...SYSTEM_CONTRACTS.map(c => c.file), ContractFiles.SANDBOX];
    const missing = required.filter(file => !existsSync(file));
    if (missing.length > 0) {
        throw new Error(`Missing required files: ${missing.join(', ')}`);
    }
}

/** The Accountable Node's identity key: the config identity and the secret string of its key from the environment */
function getAccountableNodeKey(): AccountableNodeKey {
    const identity = GetNodeIdentity();
    const secretText = process.env[identity.privkeyEnv];
    if (!secretText) {
        throw new Error(`Private key environment variable ${identity.privkeyEnv} not set for node identity ${identity.nodeId}`);
    }
    return { address: createUserAddress(identity.publicKey), signer: { ...identity.publicKey, keysecret: decodeSecret(secretText).keysecret } };
}

/** The config's identity must be the bootstrap policy's Accountable Node */
function verifyIdentityIsPolicyAccountableNode(key: AccountableNodeKey, policy: BootstrapPolicy): void {
    if (GetNodeIdentity().role !== 'creator' || !samePublicKey(key.signer, policy.accountableNode.publicKey)) {
        throw new Error(`This node (${GetNodeIdentity().nodeId}) is not the bootstrap policy Accountable Node ${policy.accountableNode.nodeId}`);
    }
}

/**
 * What the bootstrap needs of the node, in the node's own start order: block production (the verify pool, the
 * validator service, the pool and the batcher, the engine as the batcher's set consumer, the contract service
 * handlers) and the HTTP server with the peer mesh, since the validators fetch the blocks, submit their
 * registrations and upload their approval signatures over it. The bootstrap produces the bootstrap blocks only:
 * the mint scheduler and the lookup client are not started; they start with the node (npm run dev:creator).
 */
async function StartBootstrapRuntime(): Promise<void> {
    // The status this machine starts with, held by the cluster service: standby until joinCluster below
    await initCluster();

    if (process.env.CONSENSUS_MODE !== 'instant') {
        throw new Error(`Unknown consensus mode: ${process.env.CONSENSUS_MODE}`);
    }

    initVerifyPool();
    await initValidatorSrvc();
    initTransactionPool();
    initTransactionBatcher();

    // The peer mesh under the transport asks the config service for the peers at every use
    await initBlockTransport();

    // The engine service creates the engines and becomes the batcher's set consumer
    await initEngineService();

    Synchronizer.startPublisher();

    initializeContractServiceHandlers();
    await startExternalServer();
    await Synchronizer.startConsumer();

    // The bootstrap must be the active machine to produce its blocks; no status listener is registered here, so the mint scheduler and the lookup client stay off
    await joinCluster();
}

/**
 * Config, then delete this node's database (a new bootstrap starts a new chain), then the storage, which writes
 * the bootstrap policy of the policy file, and the bootstrap runtime: its validator service reads that policy
 */
async function StartNode(): Promise<void> {
    await initNodeConfig({ configPath: getConfigPath() });

    // The contract inputs of the policy must be readable before the database is deleted
    for (const file of [GOVERNANCE_RULES_FILE, GOVERNANCE_MINT_RULES_FILE, ACNODE_APPLICATION_FILE]) {
        GetContractInput(file);
    }

    const dataDir = DataDir();
    if (existsSync(dataDir)) {
        console.log(`Deleting database at: ${dataDir}`);
        await rm(dataDir, { recursive: true, force: true });
    }

    await openNodeStorage();

    await StartBootstrapRuntime();
    console.log('Bootstrap runtime started: block production and the HTTP server, no minting');
}

// ============================================================================
// HELPERS
// ============================================================================

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function readJSON<T>(key: string): Promise<T | null> {
    const raw = await Store.get(key);
    return raw ? JSON.parse(Buffer.from(raw).toString()) as T : null;
}

/** Poll until the condition holds; with a timeout it throws, without one it logs its progress and keeps waiting */
async function waitUntil(what: string, condition: () => Promise<boolean>, timeoutMs?: number): Promise<void> {
    const start = Date.now();
    let lastLog = start;
    while (!(await condition())) {
        const now = Date.now();
        if (timeoutMs !== undefined && now - start > timeoutMs) {
            throw new Error(`Timeout after ${timeoutMs} ms waiting for ${what}`);
        }
        if (now - lastLog >= PROGRESS_LOG_MS) {
            console.log(`Still waiting for ${what} (${Math.round((now - start) / 1000)} s)`);
            lastLog = now;
        }
        await sleep(POLL_MS);
    }
}

/** Submit a signed transaction with the public keys and signatures of its signers; included or still pending is accepted, a rejection stops the bootstrap */
async function submit(submission: TransactionSubmission, operation: string): Promise<void> {
    const result = await submitToPool(submission);
    if (result.status === 'rejected') {
        throw new Error(`${operation} rejected: ${(result.errors ?? []).join('; ')}`);
    }
    console.log(`${operation}: transaction ${result.txid} ${result.status}`);
}

/** A BOOTSTRAP_CALL signed by the Accountable Node */
async function bootstrapCall(key: AccountableNodeKey, contract: string, method: string, data: unknown): Promise<void> {
    const submission = await createTransaction({ type: TxType.BOOTSTRAP_CALL, from: key.address, to: contract, amount: '0', asset: 'SBRIT', method, data, signer: key.signer });
    await submit(submission, `${method} at ${contract}`);
}

function requireAddress(address: string | undefined, name: string): string {
    if (!address) {
        throw new Error(`${name} address not set: run the earlier steps first`);
    }
    return address;
}

// ============================================================================
// STEPS
// ============================================================================

/**
 * At least one bootstrap policy validator is available to attest: no block is produced without one. A validator
 * counts only once it has answered a probe: before its first probe returns it is listed available without having been reached.
 */
async function WaitForValidators(): Promise<void> {
    console.log('\nWaiting for a bootstrap policy validator to be available...');
    await waitUntil('an available bootstrap policy validator', async () => {
        const availability = getValidatorAvailability();
        return availability !== null && availability.states.some(s => s.state === 'available' && s.lastContact !== null);
    });
    console.log('A validator is available');
}

/** The three system contracts, deployed by the Accountable Node (BOOTSTRAP_DEPLOY) */
async function DeploySystemContracts(key: AccountableNodeKey): Promise<void> {
    for (const contract of SYSTEM_CONTRACTS) {
        console.log(`\nDeploying ${contract.name}...`);
        const address = createContractAddress(contract.file, key.signer);
        const submission = await createTransaction({ type: TxType.BOOTSTRAP_DEPLOY, from: key.address, to: address, amount: '0', asset: 'SBRIT', signer: key.signer, contractCodePath: contract.file });
        await submit(submission, `Deploy ${contract.name}`);
        await waitUntil(`${contract.name} in the contract registry`, async () => (await Store.get(NSkey.contractByName(contract.name))) !== undefined, TX_WAIT_MS);
        console.log(`${contract.name} deployed at ${address}`);
    }
    state.governance = createContractAddress(ContractFiles.GOVERNANCE, key.signer);
    state.accountableNode = createContractAddress(ContractFiles.ACCOUNTABLE_NODE, key.signer);
    state.validator = createContractAddress(ContractFiles.VALIDATOR, key.signer);
}

/** The three contracts' initialize, once each */
async function InitializeContracts(key: AccountableNodeKey): Promise<void> {
    for (const [name, address] of [['governance', state.governance], ['accountable node', state.accountableNode], ['validator', state.validator]] as const) {
        const cid = requireAddress(address, `${name} contract`);
        console.log(`\nInitializing the ${name} contract...`);
        await bootstrapCall(key, cid, 'initialize', {});
        await waitUntil(`the ${name} contract initialized`, async () => (await Store.get(NSkey.contractState(cid, 'policy/initialized'))) !== undefined, TX_WAIT_MS);
    }
}

async function PublishGovernanceRules(key: AccountableNodeKey): Promise<void> {
    console.log('\nPublishing the governance rules...');
    const rulesData = GetContractInput(GOVERNANCE_RULES_FILE);
    await bootstrapCall(key, requireAddress(state.governance, 'governance contract'), 'publishRules', rulesData);
    await waitUntil('the governance rules', async () => (await Store.get(NSkey.governanceRules())) !== undefined, TX_WAIT_MS);
}

async function PublishMintRules(key: AccountableNodeKey): Promise<void> {
    console.log('\nPublishing the mint rules...');
    const mintRulesData = GetContractInput(GOVERNANCE_MINT_RULES_FILE);
    await bootstrapCall(key, requireAddress(state.governance, 'governance contract'), 'publishMintRules', mintRulesData);
    await waitUntil('the mint rules', async () => (await Store.get(NSkey.governanceCurrentMintRules())) !== undefined, TX_WAIT_MS);
}

/** The Accountable Node's application, registered from its identity address (no deposit: it accrues from rewards) */
async function RegisterAccountableNode(key: AccountableNodeKey, policy: BootstrapPolicy): Promise<void> {
    console.log('\nRegistering the Accountable Node application...');
    const applicationData = GetContractInput(ACNODE_APPLICATION_FILE);
    // Devnet only: the application file holds the real applicant, so the node ID and the key come from the devnet policy
    if (Network() === 'devnet' && applicationData.nodeId !== policy.accountableNode.nodeId) {
        console.log(`Devnet: registering the application of ${applicationData.nodeId} with the node ID and public key of the bootstrap policy Accountable Node ${policy.accountableNode.nodeId}`);
        applicationData.nodeId = policy.accountableNode.nodeId;
        applicationData.publicKeys = [encodePublicKey(policy.accountableNode.publicKey)];
    }
    if (applicationData.nodeId !== policy.accountableNode.nodeId) {
        throw new Error(`The application nodeId ${applicationData.nodeId} is not the bootstrap policy Accountable Node ${policy.accountableNode.nodeId}`);
    }
    state.nodeId = applicationData.nodeId;
    await bootstrapCall(key, requireAddress(state.accountableNode, 'accountable node contract'), 'register', applicationData);
    await waitUntil('the Accountable Node application', async () => (await Store.get(NSkey.accountableNodeData(applicationData.nodeId))) !== undefined, TX_WAIT_MS);
}

/** Every bootstrap policy validator registers itself from its own machine; then the Accountable Node approves each */
async function ApproveValidators(key: AccountableNodeKey, policy: BootstrapPolicy): Promise<void> {
    console.log(`\nWaiting for the registrations of ${policy.validators.length} bootstrap policy validator(s)...`);
    await waitUntil('the bootstrap policy validators to register', async () => {
        for (const v of policy.validators) {
            if (!(await readJSON<ValidatorData>(NSkey.validatorData(v.validatorId)))) {
                return false;
            }
        }
        return true;
    });

    for (const v of policy.validators) {
        const data = await readJSON<ValidatorData>(NSkey.validatorData(v.validatorId));
        if (data?.status === 'ACTIVE') {
            console.log(`Validator ${v.validatorId} is already ACTIVE`);
            continue;
        }
        console.log(`Approving validator ${v.validatorId}...`);
        await bootstrapCall(key, requireAddress(state.validator, 'validator contract'), 'approve', { validator_id: v.validatorId });
        await waitUntil(`validator ${v.validatorId} ACTIVE`, async () => (await readJSON<ValidatorData>(NSkey.validatorData(v.validatorId)))?.status === 'ACTIVE', TX_WAIT_MS);
    }
}

/** The unsigned genesis approval, sent from the approval sender's address, parked for the validators' signatures */
async function RequestAccountableNodeApproval(policy: BootstrapPolicy): Promise<void> {
    const sender = policy.validators.find(v => v.validatorId === policy.approvalSender);
    if (!sender) {
        throw new Error(`The approval sender ${policy.approvalSender} is not a bootstrap policy validator`);
    }
    const nodeId = requireAddress(state.nodeId, 'Accountable Node id');
    const unsignedTx = await new BootstrapCallTxCreator().createUnsignedTx({ type: TxType.BOOTSTRAP_CALL, from: createUserAddress(sender.publicKey), to: requireAddress(state.accountableNode, 'accountable node contract'), amount: '0', asset: 'SBRIT', method: 'approveApplication', data: { nodeId } });
    const record = await createPending(unsignedTx);
    state.approvalId = record.id;
    console.log(`\nGenesis approval ${record.id} parked: ${record.thresholdM} of ${record.authorizedSigners.length} validator signatures needed, the approval sender ${policy.approvalSender} among them`);
}

/**
 * The validators sign; the coordinator submits at the threshold; the completion record ends the bootstrap.
 * Every APPROVAL_CHECK_MS the request is checked: pending at its threshold (a failed submission) is submitted
 * again; expired or stale is replaced by a new request, which the validators sign afresh.
 */
async function WaitForAccountableNodeApproval(policy: BootstrapPolicy): Promise<void> {
    const nodeId = requireAddress(state.nodeId, 'Accountable Node id');
    console.log('\nWaiting for the validators to sign the genesis approval...');
    const isComplete = async (): Promise<boolean> => {
        const completion = await readJSON<BootstrapCompletion>(NSkey.bootstrapCompletion());
        const node = await readJSON<AccountableNodeData>(NSkey.accountableNodeData(nodeId));
        return completion !== null && node?.status === AccountableNodeStatus.ACTIVE;
    };
    let lastCheck = Date.now();
    while (true) {
        try {
            if (await isComplete()) {
                break;
            }
            if (Date.now() - lastCheck >= APPROVAL_CHECK_MS) {
                lastCheck = Date.now();
                await checkApprovalRequest(policy);
            }
        } catch (error) {
            console.log(`Genesis approval check failed, next check in ${APPROVAL_CHECK_MS / 1000} s: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep(POLL_MS);
    }
    console.log('The Accountable Node is ACTIVE and the bootstrap is complete');
}

/**
 * One check of the genesis approval request, decided by the chain state and the record's own fields:
 * - missing, stale, past its expiresAt (any status), or its sender's sequence moved on without completion:
 *   a new request is parked (a still pending record is marked stale first, so the sender's slot is free)
 * - at its threshold with the sender's sequence not moved: the unchanged transaction with its existing
 *   signatures is submitted again (pending: through submitRecord; submitted: directly, its status unchanged)
 */
async function checkApprovalRequest(policy: BootstrapPolicy): Promise<void> {
    const record = await getPending(requireAddress(state.approvalId, 'genesis approval request'));
    if (!record || record.status === 'stale' || Date.now() >= record.expiresAt) {
        console.log(`Genesis approval ${state.approvalId} is ${record ? (record.status === 'stale' ? 'stale' : 'expired') : 'missing'}: parking a new request`);
        await RequestAccountableNodeApproval(policy);
        return;
    }

    const sequenceMoved = (await getSequence(record.unsignedTx.from)) >= record.unsignedTx.sequence;
    if (sequenceMoved) {
        // The completion was checked just before: the request's sequence was used without completing the bootstrap
        if (record.status === 'pending') {
            await markStale(record.id);
        }
        console.log(`Genesis approval ${record.id}: the sender's sequence moved on without completion: parking a new request`);
        await RequestAccountableNodeApproval(policy);
        return;
    }

    if (!isThresholdReached(record)) {
        return;
    }
    if (record.status === 'pending') {
        console.log(`Genesis approval ${record.id} holds its signatures but is not submitted: submitting again`);
        const outcome = await submitRecord(record, 'bootstrap script');
        console.log(`Submission ${outcome.submission.status}${outcome.submission.reason ? `: ${outcome.submission.reason}` : ''}`);
    } else if (record.status === 'submitted') {
        console.log(`Genesis approval ${record.id} was submitted but has not landed: submitting the same transaction again`);
        const submission = await new ContractCallTxCreator().combineTxWithSigs(record.unsignedTx, collectedSignatures(record));
        const result = await submitToPool(submission);
        console.log(`Submission ${result.status}${result.errors ? `: ${result.errors.join('; ')}` : ''}`);
    }
}

async function DisplaySummary(policy: BootstrapPolicy): Promise<void> {
    const completion = await readJSON<BootstrapCompletion>(NSkey.bootstrapCompletion());
    console.log('\n=== Bootstrap state ===');
    console.log(`Governance contract: ${state.governance ?? '-'}`);
    console.log(`Accountable Node contract: ${state.accountableNode ?? '-'}`);
    console.log(`Validator contract: ${state.validator ?? '-'}`);
    for (const v of policy.validators) {
        const data = await readJSON<ValidatorData>(NSkey.validatorData(v.validatorId));
        console.log(`Validator ${v.validatorId}: ${data?.status ?? 'not registered'}`);
    }
    const node = state.nodeId ? await readJSON<AccountableNodeData>(NSkey.accountableNodeData(state.nodeId)) : null;
    console.log(`Accountable Node ${policy.accountableNode.nodeId}: ${node ? String(node.status).toUpperCase() : 'not registered'}`);
    console.log(`Bootstrap: ${completion ? `complete at ${new Date(completion.completedAt).toISOString()}` : 'open'}`);
    console.log(`Blocks: ${await Store.getBlocksCount()}`);
    console.log(`Tip: ${await Store.getTipHash()}`);
}

/**
 * The result of a full bootstrap, read from this node's stored state: the completion record, the Accountable Node
 * ACTIVE and every bootstrap policy validator ACTIVE. Throws naming every check that failed.
 */
async function VerifyBootstrapResult(policy: BootstrapPolicy): Promise<void> {
    const failures: string[] = [];
    if (!(await readJSON<BootstrapCompletion>(NSkey.bootstrapCompletion()))) {
        failures.push('the bootstrap completion record is missing');
    }
    const node = await readJSON<AccountableNodeData>(NSkey.accountableNodeData(policy.accountableNode.nodeId));
    if (node?.status !== AccountableNodeStatus.ACTIVE) {
        failures.push(`Accountable Node ${policy.accountableNode.nodeId} is ${node ? String(node.status).toUpperCase() : 'not registered'}, not ACTIVE`);
    }
    for (const v of policy.validators) {
        const data = await readJSON<ValidatorData>(NSkey.validatorData(v.validatorId));
        if (data?.status !== 'ACTIVE') {
            failures.push(`validator ${v.validatorId} is ${data?.status ?? 'not registered'}, not ACTIVE`);
        }
    }
    if (failures.length > 0) {
        throw new Error(`The bootstrap did not complete: ${failures.join('; ')}`);
    }
    console.log(`\nVerified: Accountable Node ${policy.accountableNode.nodeId} is ACTIVE, ${policy.validators.length} of ${policy.validators.length} validators are ACTIVE, the bootstrap is complete`);
}

/**
 * The last block reaches the validators before this script ends: wait until every policy validator has
 * acknowledged the tip, at most TX_WAIT_MS, and report each one. A validator that did not acknowledge it
 * fetches it when the nodes are started.
 */
async function WaitForBlockDelivery(policy: BootstrapPolicy): Promise<void> {
    const tip = await Store.getTipHash();
    const count = await Store.getBlocksCount();
    console.log(`\nWaiting for the validators to acknowledge block ${count}...`);
    const acknowledged = (): Set<string> => new Set(getPeerMesh().peerSendStats().filter(s => s.lastAck?.hash === tip).map(s => s.peerId));
    const deadline = Date.now() + TX_WAIT_MS;
    while (Date.now() < deadline) {
        await getPeerMesh().sendQueuesDrained();
        if (policy.validators.every(v => acknowledged().has(v.validatorId))) {
            break;
        }
        await sleep(POLL_MS);
    }
    const done = acknowledged();
    for (const v of policy.validators) {
        console.log(done.has(v.validatorId) ? `Validator ${v.validatorId} acknowledged block ${count}` : `Validator ${v.validatorId} did not acknowledge block ${count}: it fetches the block when the nodes are started`);
    }
}

/** End the script: the worker threads and the logger are closed as the node's own shutdown closes them */
async function Terminate(): Promise<never> {
    await shutdownVerifyPool();
    await logger.dispose();
    process.exit(0);
}

// ============================================================================
// MAIN
// ============================================================================

function parseCliArgs(): { fnindex?: number } {
    const args = process.argv.slice(2);
    const result: { fnindex?: number } = {};
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--fnindex') {
            const value = args[i + 1];
            const parsed = value ? parseInt(value, 10) : NaN;
            if (isNaN(parsed) || parsed < 1) {
                throw new Error(`--fnindex must be a positive integer, got: ${value}`);
            }
            result.fnindex = parsed;
            i++;
        }
    }
    return result;
}

function createBootstrapSteps(key: AccountableNodeKey, policy: BootstrapPolicy): Array<() => Promise<void>> {
    return [
        () => WaitForValidators(),                          // Step 1
        () => DeploySystemContracts(key),                   // Step 2
        () => InitializeContracts(key),                     // Step 3
        () => PublishGovernanceRules(key),                  // Step 4
        () => PublishMintRules(key),                        // Step 5
        () => RegisterAccountableNode(key, policy),         // Step 6
        () => ApproveValidators(key, policy),               // Step 7
        () => RequestAccountableNodeApproval(policy),       // Step 8
        () => WaitForAccountableNodeApproval(policy),       // Step 9
        () => DisplaySummary(policy)                        // Step 10
    ];
}

async function bootstrap(): Promise<void> {
    try {
        console.log('Bootstrap of the Accountable Node ...');
        const cliArgs = parseCliArgs();
        validateFiles();

        await StartNode();

        const policy = GetBootstrapPolicy();
        const key = getAccountableNodeKey();
        verifyIdentityIsPolicyAccountableNode(key, policy);

        const steps = createBootstrapSteps(key, policy);
        const stepsToExecute = cliArgs.fnindex ? Math.min(cliArgs.fnindex, steps.length) : steps.length;
        console.log(`Executing ${stepsToExecute} of ${steps.length} bootstrap steps`);
        for (let i = 0; i < stepsToExecute; i++) {
            await steps[i]();
        }

        if (stepsToExecute === steps.length) {
            await VerifyBootstrapResult(policy);
            await WaitForBlockDelivery(policy);
            console.log('\nBootstrap complete. This script ends here; start the node as a normal node (devnet: npm run dev:creator).');
        } else {
            await getPeerMesh().sendQueuesDrained();
            console.log(`\nPartial bootstrap: ${stepsToExecute} of ${steps.length} steps executed. Blocks: ${await Store.getBlocksCount()}, tip: ${await Store.getTipHash()}`);
        }
        await Terminate();
    } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : String(error));
        if (error instanceof Error && error.stack) {
            console.error('\nStack trace:');
            console.error(error.stack);
        }
        process.exit(1);
    }
}

bootstrap();
