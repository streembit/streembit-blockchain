/**
 * Validator Service - set attestation with network-based validation
 *
 * Provider pattern with ValidatorManager for clean separation of concerns.
 *
 * Architecture:
 * - NetworkValidatorProvider: Remote set attestation via signed HTTP request to the validator's P2P endpoint
 * - ValidatorManager: Selection by the set's first txid over the sorted candidates, fallback to the next ones
 *
 * The candidate list is the ACTIVE validators of the chain state, and while the bootstrap is open the bootstrap
 * policy's validators (which attest the bootstrap before they are ACTIVE), that have a peer entry with a baseUrl. It is
 * loaded at Init and refreshed when a finalized block carries a contract call, which is how a validator registers
 * or changes status. A validator's peer entry is read from the config, so a new or changed one needs a restart.
 *
 * Service pattern implementation - no dependency injection
 */

import {
    Transaction,
    SetAttestation,
    ValidatorInfo,
    TxType,
    Block,
    SignerPublicKey,
    DetachedSignatures
} from "streembit-bc-types";
import { samePublicKey } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from "../../common/errors/index";
import { logger } from "../../common/util/logger";
import { getCurrentNodeIdentity, readActiveValidators, readValidator } from "../../common/services/registry";
import { readBootstrapPolicy, readBootstrapCompletion } from '../../core/utils/genesis_helper';
import { Consensus, GetPeerByNodeId } from "../../common/services/config";
import nodeEvents, { NODE_EVENTS } from '../../common/services/nodeevents';
import eventBus, { EVENTS } from 'streembit-bc-events';
import {
    NetworkValidatorProvider,
    ValidatorManager,
    type SetResult
} from './ValidatorProviders';
import type { ValidatorAvailability } from '../../common/types/nodeTypes';
import type { ValidatorAvailabilityDone } from '../../common/services/nodeevents';


const ACTIVE_STATUS = 'ACTIVE';

/**
 * The validators that may attest: the ACTIVE validators of the chain state (the registry's readActiveValidators),
 * and while the bootstrap is open (the policy recorded, no completion record) the bootstrap policy's validators
 * that are not ACTIVE yet, with their policy keys.
 */
async function loadCandidateValidators(): Promise<ValidatorInfo[]> {
    const candidates = await readActiveValidators();
    const policy = await readBootstrapPolicy();
    if (policy && !(await readBootstrapCompletion())) {
        for (const v of policy.validators) {
            if (!candidates.some(c => c.id === v.validatorId)) {
                candidates.push({ id: v.validatorId, publicKeys: [v.publicKey] });
            }
        }
    }
    return candidates;
}

/**
 * The network providers of the chain validators: one per ACTIVE validator with a peer entry with baseUrl.
 * The endpoint comes from the peers configuration since the on-chain registry stores no endpoint.
 */
function buildNetworkProviders(chainValidators: ValidatorInfo[]): NetworkValidatorProvider[] {
    const providers: NetworkValidatorProvider[] = [];
    for (const v of chainValidators) {
        const peer = GetPeerByNodeId(v.id);
        if (!peer?.baseUrl) {
            logger.warn(`[Validator Srvc] Chain validator ${v.id} has no peer entry with baseUrl in config, skipping network provider`);
            continue;
        }
        providers.push(new NetworkValidatorProvider(v, peer.baseUrl));
    }
    return providers;
}

/** The address the fees of the block's transactions go to: the attester's address, which the attestation names in its compact form */
export async function attesterFeeAddress(attestation: SetAttestation): Promise<string> {
    return attestation.publickey[0];
}

/**
 * True when the block attester may attest: an ACTIVE validator of the chain state with that key among its registered keys, or,
 * while the bootstrap is open, a bootstrap policy validator with its policy key (genesis validators attest
 * the bootstrap before they are ACTIVE). Reads state only, so every node answers the same at the same block,
 * whatever its config says. The policy is read only when the attester is not an ACTIVE validator.
 */
export async function isEligibleAttester(validatorId: string, attestorPubKey: SignerPublicKey): Promise<boolean> {
    try {
        const data = await readValidator(validatorId);
        if (data && data.status === ACTIVE_STATUS && Array.isArray(data.publicKeys) && data.publicKeys.some(registered => samePublicKey(registered, attestorPubKey))) {
            return true;
        }
    } catch {
        return false;
    }
    const policy = await readBootstrapPolicy();
    if (!policy || (await readBootstrapCompletion())) {
        return false;
    }
    return policy.validators.some(v => v.validatorId === validatorId && samePublicKey(v.publicKey, attestorPubKey));
}


// VALIDATOR SERVICE


interface IValidatorService {
    attestSet(setNumber: number, parentHash: string, transactions: Transaction[], detached: DetachedSignatures, txids: string[]): Promise<SetResult>;
    Init(): Promise<void>;
}

/**
 * Validator Service
 * Holds the ValidatorManager and keeps its candidate list current
 */
class ValidatorService implements IValidatorService {
    private manager: ValidatorManager | null = null;
    private creatorId: string = '';
    private refreshing: Promise<void> | null = null;
    // A refresh was requested while one was running; the running one loops once more before it ends
    private refreshRequested: boolean = false;

    /**
     * Load the candidates and start the manager.
     */
    async Init(): Promise<void> {
        // The validators that may attest: ACTIVE ones, and the bootstrap policy's while the bootstrap is open
        const chainValidators = await loadCandidateValidators();
        if (chainValidators.length === 0) {
            throw new AppError(ErrorCode.ERR_NO_VALIDATORS, 'No ACTIVE validator in the chain state and no open bootstrap policy: the creator cannot produce blocks without a validator');
        }

        // Get current node identity
        const identity = await getCurrentNodeIdentity();
        this.creatorId = identity.nodeId;

        const networkProviders = buildNetworkProviders(chainValidators);

        // Create validator manager
        this.manager = new ValidatorManager(networkProviders);

        // A contract call in a finalized block may register a validator or change its status
        eventBus.on(EVENTS.BLOCK_FINALIZED, this.onBlockFinalized);

        // A peer that refused one of this creator's blocks is announced by the peer mesh
        nodeEvents.on(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, this.onBlockRefused);

        // The status route asks for the validators' availability
        nodeEvents.on(NODE_EVENTS.VALIDATOR_AVAILABILITY_REQUEST, this.onAvailabilityRequest);

        logger.info(`[Validator Srvc] Initialized with ${networkProviders.length} network validator(s)`);
    }

    /**
     * A peer whose chain one of this creator's blocks did not apply on is out of set selection until a probe
     * shows it holding the creator's block above that height (a mirror peer is not a candidate). A refusal for a
     * gap (ERR_SYNC_FAILED: the peer is behind and catches up by sync) and a failure without a code (an HTTP
     * error) say nothing about the peer's chain and exclude nothing.
     */
    private readonly onBlockRefused = (peerId: string, height: number, reason: string, code: string | undefined): void => {
        if (code === undefined || code === ErrorCode.ERR_SYNC_FAILED) {
            return;
        }
        this.recordDisagreement(peerId, `block ${height} rejected (${code}): ${reason}`, height - 1);
    };

    private readonly onAvailabilityRequest = (done: ValidatorAvailabilityDone): void => {
        done(this.availability());
    };

    private readonly onBlockFinalized = (block: Block): void => {
        if (block.transactions.some(tx => tx.type === TxType.CONTRACT_CALL || tx.type === TxType.BOOTSTRAP_CALL)) {
            void this.refreshCandidates();
        }
    };

    /**
     * Reload the ACTIVE validators from state and hand them to the manager. One refresh at a time; a request
     * that arrives during a refresh is not dropped: one more refresh runs when the current one ends, so the
     * state the last request saw is always loaded. Resolves when the candidates reflect this request.
     */
    private refreshCandidates(): Promise<void> {
        if (this.refreshing) {
            this.refreshRequested = true;
            return this.refreshing;
        }
        this.refreshing = (async () => {
            do {
                this.refreshRequested = false;
                try {
                    const chainValidators = await loadCandidateValidators();
                    this.manager?.updateNetworkProviders(buildNetworkProviders(chainValidators));
                } catch (error) {
                    logger.error(`[Validator Srvc] Candidate refresh failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            } while (this.refreshRequested);
            this.refreshing = null;
        })();
        return this.refreshing;
    }

    async attestSet(setNumber: number, parentHash: string, transactions: Transaction[], detached: DetachedSignatures, txids: string[]): Promise<SetResult> {
        if (!this.manager) {
            throw new AppError(
                ErrorCode.ERR_NOT_INITIALIZED,
                'Validator service not initialized. Call initValidatorSrvc() first.'
            );
        }

        // The previous block may have changed the validator list; the set is selected from the refreshed one
        if (this.refreshing) {
            await this.refreshing;
        }

        return this.manager.attestSet(setNumber, parentHash, transactions, detached, txids, this.creatorId);
    }

    recordDisagreement(validatorId: string, reason: string, parentHeight: number): void {
        this.manager?.excludeValidator(validatorId, reason, parentHeight);
    }

    /** Number of network validators, the configured minimum, the unavailable and excluded ids, every validator's state and the set counters; empty before Init */
    availability(): ValidatorAvailability {
        return this.manager ? this.manager.availability() : { total: 0, minimum: Consensus().minValidators, unavailable: [], disagreed: [], notApplied: [], states: [], sets: { attested: 0, failed: 0 } };
    }

    /** Stop the manager's availability probing and the candidate refresh; attestations already in progress complete. */
    async destroy(): Promise<void> {
        eventBus.off(EVENTS.BLOCK_FINALIZED, this.onBlockFinalized);
        nodeEvents.off(NODE_EVENTS.BLOCK_REFUSED_BY_PEER, this.onBlockRefused);
        nodeEvents.off(NODE_EVENTS.VALIDATOR_AVAILABILITY_REQUEST, this.onAvailabilityRequest);
        if (this.manager) {
            await this.manager.destroy();
        }
    }
}


//
// SERVICE EXPORTS (Singleton Pattern)
//

// Singleton instance
let service: ValidatorService | null = null;

/**
 * Get the initialized service
 * Throws error if not initialized
 */
function getService(): ValidatorService {
    if (!service) {
        throw new AppError(
            ErrorCode.ERR_NOT_INITIALIZED,
            'Validator service not initialized. Call initValidatorSrvc() first.'
        );
    }
    return service;
}

/**
 * Initialize the validator service
 * Called by the application start (app/appstart.ts) when this machine becomes the active machine of the
 * Accountable Node, and by the Accountable Node's bootstrap script; shutdownValidatorSrvc is its counterpart when
 * the machine becomes standby
 *
 * This function:
 * 1. Loads the validators that may attest (network validators - no private keys)
 * 2. Creates singleton service instance with ValidatorManager
 */
export async function initValidatorSrvc(): Promise<void> {
    try {
        // Create singleton service instance
        service = new ValidatorService();

        // Initialize the service
        await service.Init();
    } catch (error) {
        logger.error('[Validator Srvc] Failed to initialize validator service', { error });
        throw error;
    }
}

/**
 * Obtain the attestation of a set, with the validator's reasons for its invalid transactions, from the selected validator, with fallback over the next candidates.
 * transactions are in their compact form and detached is the set's collection of the public keys and signatures of
 * their signers, sent beside them. txids are the set's transaction ids in set order, computed once at pool admission.
 */
export async function attestSet(setNumber: number, parentHash: string, transactions: Transaction[], detached: DetachedSignatures, txids: string[]): Promise<SetResult> {
    return getService().attestSet(setNumber, parentHash, transactions, detached, txids);
}

/**
 * The validator's verdicts differed from the creator's on the parent at parentHeight: take it out of set
 * selection until a probe shows it on the creator's tip above that height
 */
export function recordDisagreement(validatorId: string, reason: string, parentHeight: number): void {
    getService().recordDisagreement(validatorId, reason, parentHeight);
}

/**
 * Number of network validators, the unavailable and excluded ids and the set counters, for the public status route.
 * Returns null on a node without the validator service (a validator node).
 */
export function getValidatorAvailability(): ValidatorAvailability | null {
    return service ? service.availability() : null;
}

/**
 * Shutdown validator service
 * Cleans up availability probing and releases resources
 */
export async function shutdownValidatorSrvc(): Promise<void> {
    if (service) {
        await service.destroy();
        service = null;
        logger.info('[Validator Srvc] Validator service shut down');
    }
}
