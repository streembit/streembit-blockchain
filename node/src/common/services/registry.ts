/**
 * Registry Service
 *
 * Manages node identities and public keys for the blockchain network.
 * Provides access to:
 * - Current node's identity (including private key from env)
 * - Other validators' and creators' public keys
 *
 * Service pattern implementation - direct imports, no dependency injection
 */


import * as Store from '../../storage/index';
import {
    GetPeers,
    GetPeerByNodeId,
    GetNodeIdentity,
    Network,
    PeerConfig
} from './config';
import { NodeIdentity, PeerInfo, PeerRole, NSkey, AccountableNodeData, AccountableNodeStatus, TxType, type Transaction, type ValidatorInfo, type ValidatorData, type SignerPublicKey, type TxSignParam } from 'streembit-bc-types';
import { decodeSecret, isKeyPair, samePublicKey, publicKeyOwnsAddress } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../errors/index';
import { logger } from '../util/logger';
import { decodeDeterministicJSON } from 'streembit-bc-sdk';
import { readBootstrapPolicy, readBootstrapCompletion } from '../../core/utils/genesis_helper';
import { validateTransactionSignatures } from '../../core/transaction/validators/signatureValidator';


interface IRegistryProvider {
    getCurrentNodeIdentity(): Promise<NodeIdentity>;
}

const VALID_ROLES = new Set(['validator', 'creator']);

const ACTIVE_VALIDATOR_STATUS = 'ACTIVE';

function requireEnvVariable(key: string): string {
    const value = process.env[key];
    if (!value) {
        throw new AppError(
            ErrorCode.ERR_ENV_VAR_MISSING,
            `Missing required environment variable ${key}`,
            { variable: key }
        );
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new AppError(
            ErrorCode.ERR_ENV_VAR_INVALID,
            `Environment variable ${key} cannot be empty`,
            { variable: key }
        );
    }
    return trimmed;
}


/**
 * RegistryProvider - Single unified provider for registry data
 *
 * Data sources (in order of precedence):
 * 1. Blockchain storage (on-chain validator/creator registry) - primary source
 * 2. Local config + environment (for current node identity)
 * 3. Bootstrap fallback (current node identity when chain is empty)
 *
 * This is the single source of truth for all registry data.
 */
class RegistryProvider implements IRegistryProvider {
    private nodeIdentity: NodeIdentity | null = null;

    constructor() {
        //logger.debug('[Registry] Initialized - reading from blockchain storage with config fallback');
    }

    async getCurrentNodeIdentity(): Promise<NodeIdentity> {
        if (!this.nodeIdentity) {
            // Current node identity always comes from local config + environment
            const identityConfig = GetNodeIdentity();
            // The secret string of .env is read once; the node keeps the secret itself
            const secret = decodeSecret(requireEnvVariable(identityConfig.privkeyEnv));

            const rawRole = identityConfig.role.toLowerCase();
            if (!VALID_ROLES.has(rawRole)) {
                throw new AppError(
                    ErrorCode.ERR_ENV_VAR_INVALID,
                    `identity.role must be one of: ${Array.from(VALID_ROLES).join(', ')}`,
                    { role: rawRole, validRoles: Array.from(VALID_ROLES) }
                );
            }

            const valid = secret.scheme === identityConfig.publicKey.scheme && isKeyPair({ ...identityConfig.publicKey, keysecret: secret.keysecret });
            if (!valid) {
                throw new Error(`Node ${identityConfig.nodeId} public/private key pair is invalid`);
            }

            logger.debug('[Registry] node identity keypair is valid');

            this.nodeIdentity = {
                nodeId: identityConfig.nodeId,
                publicKey: identityConfig.publicKey,
                keysecret: secret.keysecret,
                role: rawRole
            };

            return this.nodeIdentity;
        }
        else {
            return this.nodeIdentity;
        }
    }  
}


/**
 * Get current node's full identity (includes the secret of its key, from .env)
 */
export async function getCurrentNodeIdentity(): Promise<NodeIdentity> {
    return getProvider().getCurrentNodeIdentity();
}

/** The key pair this node signs with: the public key of its identity and its secret. Throws when the identity has no secret. */
export async function getCurrentNodeKey(): Promise<TxSignParam> {
    const identity = await getCurrentNodeIdentity();
    if (!identity.nodeId || !identity.keysecret) {
        throw new AppError(ErrorCode.ERR_NOT_INITIALIZED, 'Node identity is not configured with a key to sign with');
    }
    return { ...identity.publicKey, keysecret: identity.keysecret };
}

// ============= Accountable Node and validator records =============
// The only code that loads and decodes the Accountable Node records and the ACTIVE validator list. Every lookup
// below, the mint, the deposit rule, the validator service and the pending store call these; the contracts reach
// the lookups through the sandbox's registry service (ContractEngine answers its events with the functions here).

/** The node record at NSkey.accountableNodeData(nodeId), decoded; null when absent */
export async function readAccountableNode(nodeId: string): Promise<AccountableNodeData | null> {
    const raw = await Store.get(NSkey.accountableNodeData(nodeId));
    return raw ? decodeDeterministicJSON<AccountableNodeData>(raw) : null;
}

/** The records of the nodes on NSkey.accountableNodeList() whose status is ACTIVE */
export async function readActiveAccountableNodes(): Promise<AccountableNodeData[]> {
    const listRaw = await Store.get(NSkey.accountableNodeList());
    const nodeIds: string[] = listRaw ? decodeDeterministicJSON<string[]>(listRaw) : [];
    const nodes: AccountableNodeData[] = [];
    for (const nodeId of nodeIds) {
        const node = await readAccountableNode(nodeId);
        if (!node) {
            logger.warn(`[Registry] Accountable Node ${nodeId} in list but data not found`);
            continue;
        }
        if (node.status === AccountableNodeStatus.ACTIVE) {
            nodes.push(node);
        }
    }
    return nodes;
}

/**
 * The validator record at NSkey.validatorData(validatorId), decoded; null when absent.
 * The contract writes it with encoding.toJSON (plain JSON), so JSON.parse.
 */
export async function readValidator(validatorId: string): Promise<ValidatorData | null> {
    const raw = await Store.get(NSkey.validatorData(validatorId));
    return raw ? JSON.parse(Buffer.from(raw).toString('utf-8')) as ValidatorData : null;
}

/** The validators on NSkey.validatorList() whose status is ACTIVE, with their registered public keys */
export async function readActiveValidators(): Promise<ValidatorInfo[]> {
    try {
        const listData = await Store.get(NSkey.validatorList());
        if (!listData) {
            return [];
        }

        const validatorIds: string[] = JSON.parse(Buffer.from(listData).toString('utf-8'));
        const validatorsArray: ValidatorInfo[] = [];

        for (const validatorId of validatorIds) {
            const data = await readValidator(validatorId);
            if (!data) {
                logger.warn(`[Validator Srvc] Validator ${validatorId} in list but data not found`);
                continue;
            }

            if (data.status === ACTIVE_VALIDATOR_STATUS) {
                // NO privateKey - these are remote validators
                validatorsArray.push({ id: validatorId, publicKeys: registeredKeys(data) });
                logger.debug(`[Validator Srvc] Loaded chain validator: ${validatorId}`);
            }
        }

        return validatorsArray;
    } catch (error) {
        logger.error('[Validator Srvc] Failed to load chain validators', { error });
        return [];
    }
}

/** The registered keys of an Accountable Node or validator record, an empty list for a record without them */
function registeredKeys(record: AccountableNodeData | ValidatorData): SignerPublicKey[] {
    return Array.isArray(record.publicKeys) ? record.publicKeys : [];
}

/**
 * True when the public key is one of the registered keys (publicKeys) of an ACTIVE Accountable Node in the state.
 * verifyANSignature and the mint validator call it.
 */
export async function isActiveAccountableNodeKey(publicKey: SignerPublicKey): Promise<boolean> {
    return (await readActiveAccountableNodes()).some(node => registeredKeys(node).some(key => samePublicKey(key, publicKey)));
}

/** The ID of the ACTIVE Accountable Node that has a registered key owning the address; null when none */
export async function accountableNodeIdOfAddress(address: string): Promise<string | null> {
    const owner = (await readActiveAccountableNodes()).find(node => registeredKeys(node).some(key => publicKeyOwnsAddress(address, key)));
    return owner ? owner.nodeId : null;
}

/** The registered key of the Accountable Node that owns the address; null when the node or such a key does not exist */
export async function accountableNodeKeyOfAddress(nodeId: string, address: string): Promise<SignerPublicKey | null> {
    const node = await readAccountableNode(nodeId);
    return (node ? registeredKeys(node).find(key => publicKeyOwnsAddress(address, key)) : undefined) ?? null;
}

/** The registered key of the validator that owns the address; null when the validator or such a key does not exist */
export async function validatorKeyOfAddress(validatorId: string, address: string): Promise<SignerPublicKey | null> {
    const validator = await readValidator(validatorId);
    return (validator ? registeredKeys(validator).find(key => publicKeyOwnsAddress(address, key)) : undefined) ?? null;
}

/** Every registered public key of the ACTIVE validators */
export async function activeValidatorKeys(): Promise<SignerPublicKey[]> {
    return (await readActiveValidators()).flatMap(validator => validator.publicKeys);
}

/**
 * True when the block creator may produce blocks: an ACTIVE Accountable Node of the chain state with that key among
 * its registered keys (publicKeys), or, while the bootstrap is open, the bootstrap policy's Accountable Node with
 * its policy key (it produces the bootstrap blocks before it is ACTIVE). Reads state only, so every node answers
 * the same at the same block. The policy is read only when the creator is not an ACTIVE Accountable Node.
 */
export async function isEligibleCreator(creatorId: string, creatorPubKey: SignerPublicKey): Promise<boolean> {
    try {
        const node = await readAccountableNode(creatorId);
        if (node && node.status === AccountableNodeStatus.ACTIVE && registeredKeys(node).some(key => samePublicKey(key, creatorPubKey))) {
            return true;
        }
    } catch {
        return false;
    }
    const policy = await readBootstrapPolicy();
    if (!policy || (await readBootstrapCompletion())) {
        return false;
    }
    return policy.accountableNode.nodeId === creatorId && samePublicKey(policy.accountableNode.publicKey, creatorPubKey);
}

/**
 * Verify that a transaction is signed by the Accountable Node: one signature, by a registered key of an ACTIVE
 * Accountable Node, or, on a BOOTSTRAP_CALL, by the bootstrap policy's Accountable Node, which is not ACTIVE
 * until the bootstrap completes. The signature is then verified. Throws on failure.
 * Contracts reach it through the sandbox's verifyANSignature (event contract:registry.verifyANSignature), the
 * deploy and upgrade validators call it directly.
 */
export async function verifyANSignature(tx: Transaction): Promise<void> {
    if (!Array.isArray(tx.signature) || tx.signature.length !== 1 || !tx.signature[0] || !Array.isArray(tx.signature[0].publickey)) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, 'The transaction must carry exactly one signature, by an Accountable Node', { field: 'signature' });
    }
    // The signer's public key: the key fields of the one envelope
    const envelope = tx.signature[0];
    const key: SignerPublicKey = { keysource: envelope.keysource, publickey: envelope.publickey, scheme: envelope.scheme };

    let signedByAN = false;
    if (tx.type === TxType.BOOTSTRAP_CALL) {
        const policy = await readBootstrapPolicy();
        signedByAN = policy !== null && samePublicKey(policy.accountableNode.publicKey, key);
    }
    if (!signedByAN) {
        signedByAN = await isActiveAccountableNodeKey(key);
    }
    if (!signedByAN) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, `Signer ${key.publickey.join(',')} is not an Accountable Node`, { field: 'signature', publickey: key });
    }

    const result = validateTransactionSignatures(tx);
    if (!result.valid) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, result.error?.message ?? 'Signature validation failed', { field: 'signature' });
    }
}

/**
 * Get the current network
 */
export function getNetwork(): string {
    return Network() || 'devnet';
}


function mapPeerConfig(config: PeerConfig): PeerInfo {
    return {
        nodeId: config.nodeId,
        name: config.name,
        publicKey: config.publicKey,
        baseUrl: config.baseUrl,
        roles: config.roles,
    };
}

export async function getPeers(): Promise<PeerInfo[]> {
    return GetPeers().map(mapPeerConfig);
}

export async function getPeer(nodeId: string): Promise<PeerInfo | null> {
    const peer = GetPeerByNodeId(nodeId);
    return peer ? mapPeerConfig(peer) : null;
}

export async function peerHasRole(nodeId: string, role: PeerRole): Promise<boolean> {
    const peer = GetPeerByNodeId(nodeId);
    if (!peer) return false;
    return peer.roles.includes(role);
}


//  SERVICE SINGLETON

// Lazy initialization - provider is created only when first accessed
let provider: IRegistryProvider | null = null;

/**
 * Get the initialized provider (internal use only)
 * Throws error if not initialized
 */
function getProvider(): IRegistryProvider {
    if (!provider) {
        throw new AppError(
            ErrorCode.ERR_NOT_INITIALIZED,
            'Registry not initialized. Call initRegistry() first from bootstrap.'
        );
    }

    return provider;
}

/**
 * Initialize the registry provider
 * Must be called by bootstrap before using any registry functions
 *
 * Creates a single unified provider that:
 * - Reads from blockchain storage as primary source
 * - Falls back to config for bootstrap scenarios
 * - Caches results for performance
 */
export async function initRegistry(): Promise<void> {
    try {
        // Create single unified provider
        provider = new RegistryProvider();
        //logger.info(`[Registry] Initialized for ${currentNetwork} - blockchain storage with config fallback`);
    }
    catch (error) {
        logger.error('[Registry] Failed to initialize registry', { error });
        throw error;
    }
}
