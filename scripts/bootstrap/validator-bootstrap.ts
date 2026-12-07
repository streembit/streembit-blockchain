/**
 * Streembit Blockchain Bootstrap Script - a genesis validator
 *
 * Runs on the validator's own machine with the validator's own key only, while the Accountable Node runs
 * scripts/bootstrap/bootstrap.ts. The validator node runs normally (it syncs and attests the bootstrap sets);
 * on top of it this script:
 *
 * 1. Waits until the validator contract and the governance rules have synced
 * 2. Registers the validator (a fee-free BOOTSTRAP_CALL to validator_v1.register), submitted to the Accountable
 *    Node's public API
 * 3. Watches the Accountable Node's coordinator for the genesis approval (approveApplication), checks it and signs
 *    it with the validator key, until this node holds the block that makes the Accountable Node ACTIVE
 * 4. Verifies the result in its own stored state (this validator and the Accountable Node ACTIVE), prints it with
 *    the block count and the tip hash, and ends; a result that does not verify ends the script with an error
 *
 * Prerequisites:
 * - CONFIG_PATH: the validator's config, with its identity (role validator), the policy file (policyMode, policyFile) and the
 *   Accountable Node as a peer with the creator role and a baseUrl
 * - The identity's private key in the environment variable its privkeyEnv names
 *
 * Usage: node dist/scripts/bootstrap/validator-bootstrap.js
 */

// Load .env file FIRST (before any other imports that use env vars)
import 'dotenv/config';

import { existsSync } from 'fs';

import { initNodeConfig, openNodeStorage, startNodeRuntime } from '../../node/src/app/appstart';
import { shutdownVerifyPool } from '../../node/src/common/services/verifypool';
import { logger } from '../../node/src/common/util/logger';
import { BootstrapCallTxCreator } from '../../node/src/core/transaction/txcreators/BootstrapCallTxCreator';
import { ContractCallTxCreator } from '../../node/src/core/transaction/txcreators/ContractCallTxCreator';
import { listPendingAt, uploadSignatureAt } from '../../node/src/api/rest/service/MultisigClient';
import { ChainId, GetNodeIdentity, GetBootstrapPolicy, GetPeerByNodeId } from '../../node/src/common/services/config';
import * as Store from '../../node/src/storage/index';
import { NSkey, ContractFiles, TxType, AccountableNodeStatus } from 'streembit-bc-types';
import type { BootstrapPolicy, BootstrapCompletion, ValidatorData, AccountableNodeData, PendingMultisigTx, TxSignParam } from 'streembit-bc-types';
import { createUserAddress, createContractAddress, txToString, hexToBytes, decodeDeterministicJSON, decodeSecret, samePublicKey } from 'streembit-bc-sdk';
import { configureApi, submitTransaction } from 'streembit-bc-sdk/api';

const TX_WAIT_MS = 60_000;
const POLL_MS = 500;
const COORDINATOR_POLL_MS = 5_000;
const PROGRESS_LOG_MS = 30_000;

interface ValidatorKey {
    validatorId: string;
    address: string;
    signer: TxSignParam;    // the key pair: the public key of the identity and its secret
}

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

/** The validator's identity key: the config identity and its private key from the environment */
function getValidatorKey(): ValidatorKey {
    const identity = GetNodeIdentity();
    const secretText = process.env[identity.privkeyEnv];
    if (!secretText) {
        throw new Error(`Private key environment variable ${identity.privkeyEnv} not set for node identity ${identity.nodeId}`);
    }
    return { validatorId: identity.nodeId, address: createUserAddress(identity.publicKey), signer: { ...identity.publicKey, keysecret: decodeSecret(secretText).keysecret } };
}

/** This node must be a bootstrap policy validator, with the policy's key for its id; otherwise it has nothing to sign */
function verifyIdentityIsPolicyValidator(key: ValidatorKey, policy: BootstrapPolicy): void {
    const listed = policy.validators.find(v => v.validatorId === key.validatorId);
    if (GetNodeIdentity().role !== 'validator' || !listed || !samePublicKey(listed.publicKey, key.signer)) {
        throw new Error(`This node (${key.validatorId}) is not a bootstrap policy validator with its policy key`);
    }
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

/** The bootstrap is over for this validator: the completion record and the Accountable Node ACTIVE, in the synced state */
async function isAccountableNodeActive(policy: BootstrapPolicy): Promise<boolean> {
    const completion = await readJSON<BootstrapCompletion>(NSkey.bootstrapCompletion());
    const node = await readJSON<AccountableNodeData>(NSkey.accountableNodeData(policy.accountableNode.nodeId));
    return completion !== null && node?.status === AccountableNodeStatus.ACTIVE;
}

// ============================================================================
// STEPS
// ============================================================================

/** The validator node: config, storage and runtime; it syncs from the Accountable Node and attests its sets */
async function StartNode(): Promise<void> {
    await initNodeConfig({ configPath: getConfigPath() });
    await openNodeStorage();
    await startNodeRuntime();
    console.log('Validator node runtime started');
}

/** The validator contract and the governance rules have reached this node's state */
async function WaitForContracts(): Promise<void> {
    console.log('\nWaiting for the validator contract and the governance rules to sync...');
    await waitUntil('the validator contract and the governance rules', async () =>
        (await Store.get(NSkey.contractByName('validator_v1'))) !== undefined && (await Store.get(NSkey.governanceRules())) !== undefined);
    console.log('Validator contract and governance rules synced');
}

/** The validator's registration, a fee-free bootstrap call built on this node's state, submitted to the Accountable Node */
async function RegisterValidator(key: ValidatorKey, policy: BootstrapPolicy): Promise<void> {
    if (await readJSON<ValidatorData>(NSkey.validatorData(key.validatorId))) {
        console.log(`\nValidator ${key.validatorId} is already registered`);
        return;
    }
    const peer = GetPeerByNodeId(policy.accountableNode.nodeId);
    if (!peer?.baseUrl) {
        throw new Error(`The Accountable Node ${policy.accountableNode.nodeId} has no peer entry with a baseUrl in this config`);
    }

    console.log(`\nRegistering validator ${key.validatorId}...`);
    const validatorContract = createContractAddress(ContractFiles.VALIDATOR, policy.accountableNode.publicKey, ChainId());
    const tx = await new BootstrapCallTxCreator().createTx({ type: TxType.BOOTSTRAP_CALL, from: key.address, to: validatorContract, amount: '0', asset: 'SBRIT', method: 'register', data: { validatorId: key.validatorId, signing_pubkey: { keysource: key.signer.keysource, publickey: key.signer.publickey, scheme: key.signer.scheme } }, signer: key.signer });

    configureApi(peer.baseUrl);
    const result = await submitTransaction(txToString(tx));
    console.log(`Registration: transaction ${result.txid} ${result.status}`);

    await waitUntil(`validator ${key.validatorId} registered`, async () => (await readJSON<ValidatorData>(NSkey.validatorData(key.validatorId))) !== null, TX_WAIT_MS);
}

/**
 * A genesis approval this validator may sign: an approveApplication BOOTSTRAP_CALL to the Accountable Node contract,
 * for the policy's Accountable Node, sent from the approval sender's address, collected under the policy's
 * validators and threshold, and this validator ACTIVE. Returns the reason when it is not.
 */
async function approvalRequestRefusal(record: PendingMultisigTx, key: ValidatorKey, policy: BootstrapPolicy): Promise<string | null> {
    const tx = record.unsignedTx;
    const accountableNodeContract = createContractAddress(ContractFiles.ACCOUNTABLE_NODE, policy.accountableNode.publicKey, ChainId());
    const sender = policy.validators.find(v => v.validatorId === policy.approvalSender);
    if (tx.type !== TxType.BOOTSTRAP_CALL || tx.method !== 'approveApplication' || tx.to !== accountableNodeContract) {
        return `not an approveApplication bootstrap call to the Accountable Node contract ${accountableNodeContract}`;
    }
    let nodeId: unknown;
    try {
        nodeId = decodeDeterministicJSON<{ nodeId?: unknown }>(hexToBytes(tx.data)).nodeId;
    } catch {
        return 'the call data cannot be decoded';
    }
    if (nodeId !== policy.accountableNode.nodeId) {
        return `the node ${String(nodeId)} is not the bootstrap policy Accountable Node ${policy.accountableNode.nodeId}`;
    }
    if (!sender || tx.from !== createUserAddress(sender.publicKey)) {
        return `not sent from the approval sender ${policy.approvalSender}`;
    }
    if (record.thresholdM !== policy.approvalThreshold || !record.authorizedSigners.some(signer => samePublicKey(signer, key.signer))) {
        return 'not collected under the bootstrap policy validators and threshold';
    }
    if ((await readJSON<ValidatorData>(NSkey.validatorData(key.validatorId)))?.status !== 'ACTIVE') {
        return `validator ${key.validatorId} is not ACTIVE yet`;
    }
    return null;
}

/** Watch the coordinator, one poll at a time, and sign the genesis approval once; stop when the Accountable Node is ACTIVE */
async function SignAccountableNodeApproval(key: ValidatorKey, policy: BootstrapPolicy): Promise<void> {
    console.log('\nWatching the Accountable Node coordinator for the genesis approval...');
    const coordinator = policy.accountableNode.nodeId;
    const signed = new Set<string>();
    const refused = new Map<string, string>();

    while (!(await isAccountableNodeActive(policy))) {
        try {
            for (const record of await listPendingAt(coordinator, 'pending')) {
                if (signed.has(record.id) || record.signatures.some(s => samePublicKey(s, key.signer))) {
                    signed.add(record.id);
                    continue;
                }
                const reason = await approvalRequestRefusal(record, key, policy);
                if (reason) {
                    if (refused.get(record.id) !== reason) {
                        console.log(`Pending request ${record.id} not signed: ${reason}`);
                        refused.set(record.id, reason);
                    }
                    continue;
                }
                const [signature] = await new ContractCallTxCreator().getRawTxSignatures(record.unsignedTx, [key.signer]);
                const response = await uploadSignatureAt(coordinator, record.id, signature);
                signed.add(record.id);
                console.log(`Genesis approval ${record.id} signed: ${response.record.signatures.length} of ${response.record.thresholdM} signatures${response.submission ? `, submission ${response.submission.status}` : ''}`);
            }
        } catch (error) {
            console.log(`Coordinator poll failed, retrying: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep(COORDINATOR_POLL_MS);
    }
    console.log('The Accountable Node is ACTIVE and the bootstrap is complete');
}

/**
 * The result as this validator's own stored state holds it: the completion record, the Accountable Node ACTIVE
 * and this validator ACTIVE, printed with the block count and the tip hash. Throws naming every check that failed.
 */
async function ReportBootstrapResult(key: ValidatorKey, policy: BootstrapPolicy): Promise<void> {
    const completion = await readJSON<BootstrapCompletion>(NSkey.bootstrapCompletion());
    const node = await readJSON<AccountableNodeData>(NSkey.accountableNodeData(policy.accountableNode.nodeId));
    const own = await readJSON<ValidatorData>(NSkey.validatorData(key.validatorId));

    console.log('\n=== Bootstrap state ===');
    console.log(`Validator ${key.validatorId}: ${own?.status ?? 'not registered'}`);
    console.log(`Accountable Node ${policy.accountableNode.nodeId}: ${node ? String(node.status).toUpperCase() : 'not registered'}`);
    console.log(`Bootstrap: ${completion ? `complete at ${new Date(completion.completedAt).toISOString()}` : 'open'}`);
    console.log(`Blocks: ${await Store.getBlocksCount()}`);
    console.log(`Tip: ${await Store.getTipHash()}`);

    const failures: string[] = [];
    if (!completion) {
        failures.push('the bootstrap completion record is missing');
    }
    if (node?.status !== AccountableNodeStatus.ACTIVE) {
        failures.push(`Accountable Node ${policy.accountableNode.nodeId} is not ACTIVE`);
    }
    if (own?.status !== 'ACTIVE') {
        failures.push(`validator ${key.validatorId} is not ACTIVE`);
    }
    if (failures.length > 0) {
        throw new Error(`The bootstrap did not complete: ${failures.join('; ')}`);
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

async function bootstrapValidator(): Promise<void> {
    try {
        console.log('Bootstrap of a genesis validator ...');
        await StartNode();

        const policy = GetBootstrapPolicy();
        const key = getValidatorKey();
        verifyIdentityIsPolicyValidator(key, policy);

        await WaitForContracts();
        await RegisterValidator(key, policy);
        await SignAccountableNodeApproval(key, policy);
        await ReportBootstrapResult(key, policy);
        console.log('\nBootstrap complete. This script ends here; start the node as a normal node (devnet: npm run dev:validator1, npm run dev:validator2).');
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

bootstrapValidator();
