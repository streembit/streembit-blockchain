/**
 * Validator Node - Standalone validator that answers set requests
 *
 * Usage: Start node with config file identity.role = "validator"
 *
 * This module enables a node to run in validator-only mode:
 * - Answers set requests received on the signed HTTP P2P endpoint POST /p2p/set
 * - Checks every transaction of the set on this node's state at the parent block the creator names
 * - Returns one signed attestation per set: the verdicts in set order
 *
 * Transport: creator nodes send signed HTTP requests to this node's external
 * REST server (see api/rest/routes/p2p/set.ts). This module holds the
 * validator instance and the transport-agnostic set handler.
 *
 * Validator nodes don't create blocks, they only check sets and apply the blocks the creator sends.
 */

import { Validator } from "./Validator";
import { logger } from "../../common/util/logger";
import { getCurrentNodeIdentity, getCurrentNodeKey } from "../../common/services/registry";
import { getTipHash } from '../../storage';
import { Sets, SetDeadlineMs } from '../../common/services/config';
import { verifySignatures } from '../../common/services/verifypool';
import { resolveTransactions } from '../../core/transaction/Transaction';
import type { Transaction } from 'streembit-bc-types';
import { exclusive } from '../engine/EngineService';
import nodeEvents, { NODE_EVENTS } from '../../common/services/nodeevents';
import type { NotAppliedDone, SetReceivedDone } from '../../common/services/nodeevents';
import type { BlockNotApplied, SetRequestPayload, SetReplyPayload } from '../../common/types/nodeTypes';
import eventBus, { EVENTS, REQUEST_ERROR_REASON } from 'streembit-bc-events';


let validatorInstance: Validator | null = null;
let validatorId: string | null = null;

// The next block of the Accountable Node that this validator could not apply; null while it applies blocks.
// While it is set the validator attests no set. Set by the node event BLOCK_NOT_APPLIED at every failed try,
// cleared when a block is written: the next block a stuck validator can write is the one that failed.
let notApplied: BlockNotApplied | null = null;

const onBlockNotApplied = (failure: BlockNotApplied): void => {
    if (!notApplied || notApplied.hash !== failure.hash) {
        logger.error(`[ValidatorNode] Unable to apply block ${failure.height} ${failure.hash}: ${failure.reason}; attestation is suspended until that block is applied`);
    }
    notApplied = failure;
};

const onBlockWritten = (): void => {
    if (notApplied) {
        logger.info(`[ValidatorNode] Block ${notApplied.height} is applied; attestation resumes`);
        notApplied = null;
    }
};

/** A route asks for the next block of the Accountable Node this validator could not apply, for the tip reply and the status route; null while it applies blocks */
const onNotAppliedRequest = (done: NotAppliedDone): void => {
    done(notApplied);
};

/** A set arrived on the set route: it is checked here and the route gets the reply; handleSetRequest always resolves */
const onSetReceived = (request: SetRequestPayload, done: SetReceivedDone): void => {
    void handleSetRequest(request).then(done);
};

/** The refusal of a set while a block could not be applied */
function suspended(setNumber: number, failure: BlockNotApplied): string {
    return `set ${setNumber} refused: this node is unable to apply block ${failure.height} ${failure.hash}: ${failure.reason}`;
}

/**
 * Initialize validator node mode
 * Reads validator identity from config/environment and prepares the validator
 * instance used by the /p2p/set endpoint on the external REST server.
 */
export async function initValidatorNode(): Promise<void> {
    // Get validator identity from environment
    const identity = await getCurrentNodeIdentity();

    if (identity.role !== 'validator') {
        throw new Error('Node identity must have role="validator" to run in validator mode');
    }

    validatorId = identity.nodeId;

    // Create validator instance with the node's key pair; getCurrentNodeKey refuses an identity without a secret
    validatorInstance = new Validator(identity.nodeId, await getCurrentNodeKey());

    // The engine announces a block it could not apply; a written block ends that state
    nodeEvents.off(NODE_EVENTS.BLOCK_NOT_APPLIED, onBlockNotApplied);
    nodeEvents.on(NODE_EVENTS.BLOCK_NOT_APPLIED, onBlockNotApplied);
    eventBus.off(EVENTS.BLOCK_FINALIZED, onBlockWritten);
    eventBus.on(EVENTS.BLOCK_FINALIZED, onBlockWritten);

    // The routes hand over a set, and ask for the block that could not be applied, through the node events
    nodeEvents.off(NODE_EVENTS.SET_RECEIVED, onSetReceived);
    nodeEvents.on(NODE_EVENTS.SET_RECEIVED, onSetReceived);
    nodeEvents.off(NODE_EVENTS.NOT_APPLIED_REQUEST, onNotAppliedRequest);
    nodeEvents.on(NODE_EVENTS.NOT_APPLIED_REQUEST, onNotAppliedRequest);

    logger.info(`[ValidatorNode] Started validator node: ${validatorId} publicKey: ${validatorInstance.publicKey}`);
    logger.info(`[ValidatorNode] Serving set requests on POST /p2p/set`);
}

/**
 * Wait until this node's tip is the parent the creator named, at most maxWaitMs. The creator pushes its tip
 * before sending the set, so the block is usually being applied when the set arrives. The BLOCK_FINALIZED
 * listener is registered before the tip is read, and a block finalized between a read and the wait is caught
 * by the counter, so no block is missed. Returns the tip at the end, equal to parentHash on success. On an empty
 * chain getTipHash returns the fixed parent the creator names for the first block.
 */
async function waitForParent(parentHash: string, maxWaitMs: number): Promise<string> {
    let finalized = 0;
    let wake: (() => void) | null = null;
    const onFinalized = (): void => {
        finalized += 1;
        if (wake) {
            wake();
        }
    };
    eventBus.on(EVENTS.BLOCK_FINALIZED, onFinalized);
    const deadline = Date.now() + maxWaitMs;

    try {
        for (;;) {
            const seen = finalized;
            const tip = await getTipHash();
            if (tip === parentHash) {
                return tip;
            }
            if (finalized !== seen) {
                continue;
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                return tip;
            }
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    wake = null;
                    resolve();
                }, remaining);
                wake = () => {
                    clearTimeout(timer);
                    wake = null;
                    resolve();
                };
            });
        }
    } finally {
        eventBus.off(EVENTS.BLOCK_FINALIZED, onFinalized);
    }
}

/**
 * Handle a set request from an accountable node
 * Transport-agnostic handler; the /p2p/set HTTP route hands the set over with the node event SET_RECEIVED.
 * Always resolves with a reply payload; failures are carried in the payload
 * (success: false) rather than thrown, matching the request/reply contract.
 * The validator waits at most half the set timeout for the parent block, so a "parent missing" reply reaches
 * the creator before the creator's own timeout. The set's deadline is counted from its receipt here, with the
 * same formula the creator uses (SetDeadlineMs): a set that cannot be answered within it is dropped, since
 * the creator has moved on. The check runs exclusively with block application (the engine service's apply chain),
 * so the tip cannot move under a pass.
 * The set's transactions are in their compact form, with the public keys and signatures of their signers beside
 * them in one collection. A set whose collection does not hold exactly what its transactions name, or does not
 * match them, is refused as a whole with a failure reply: no verdict is given on an incomplete set.
 */
async function handleSetRequest(request: SetRequestPayload): Promise<SetReplyPayload> {
    try {
        const validator = validatorInstance;
        if (!validator || !validatorId) {
            return { success: false, reason: REQUEST_ERROR_REASON.SYSTEM, error: 'Validator not initialized' };
        }

        if (request.validatorId !== validatorId) {
            return { success: false, reason: REQUEST_ERROR_REASON.SYSTEM, error: `set ${request.setNumber} is addressed to ${request.validatorId}, this node is ${validatorId}` };
        }

        if (notApplied) {
            return { success: false, reason: REQUEST_ERROR_REASON.SYSTEM, error: suspended(request.setNumber, notApplied) };
        }

        const received = Date.now();
        const deadlineMs = SetDeadlineMs(request.transactions.length);
        const deadline = received + deadlineMs;

        logger.debug(`[ValidatorNode] set ${request.setNumber} from creator ${request.creatorId}: ${request.transactions.length} transaction(s) on parent ${request.parentHash}, deadline ${deadlineMs} ms`);

        let resolved: Transaction[];
        try {
            resolved = resolveTransactions(request.transactions, request.detached);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            logger.warn(`[ValidatorNode] set ${request.setNumber} refused: its detached part: ${reason}`);
            return { success: false, reason: REQUEST_ERROR_REASON.VALIDATION, error: `set ${request.setNumber} refused: its detached part: ${reason}` };
        }

        // The signature checks go to the worker threads while this node waits for the parent, if it must
        const [signatureChecks, tip] = await Promise.all([
            verifySignatures(resolved),
            waitForParent(request.parentHash, Math.floor(Sets().setTimeoutMs / 2))
        ]);
        if (tip !== request.parentHash) {
            logger.warn(`[ValidatorNode] set ${request.setNumber}: parent missing, have ${tip} need ${request.parentHash}`);
            return { success: false, reason: REQUEST_ERROR_REASON.SYSTEM, error: `parent missing: have ${tip} need ${request.parentHash}` };
        }

        const { attestation, detached, reasons } = await exclusive(async () => {
            // A block that arrived while this set waited may have failed: the set is not attested
            if (notApplied) {
                throw new Error(suspended(request.setNumber, notApplied));
            }
            const current = await getTipHash();
            if (current !== request.parentHash) {
                throw new Error(`parent missing: have ${current} need ${request.parentHash}`);
            }
            if (Date.now() > deadline) {
                throw new Error(`set ${request.setNumber} dropped: its deadline of ${deadlineMs} ms passed before the check started`);
            }
            const checked = await validator.checkSet(request.setNumber, request.parentHash, request.transactions, resolved, request.detached, request.creatorId, signatureChecks);
            if (Date.now() > deadline) {
                throw new Error(`set ${request.setNumber} dropped: the check took ${Date.now() - received} ms, over its deadline of ${deadlineMs} ms`);
            }
            return checked;
        });

        const validCount = attestation.verdicts.filter(v => v.valid).length;
        logger.debug(`[ValidatorNode] set ${request.setNumber} attested: ${validCount}/${attestation.verdicts.length} valid`);

        return { success: true, attestation, detached, reasons };

    } catch (error) {
        return {
            success: false,
            reason: REQUEST_ERROR_REASON.SYSTEM,
            error: error instanceof Error ? error.message : String(error)
        };
    }
}

/**
 * Shutdown validator node
 */
export async function shutdownValidatorNode(): Promise<void> {
    logger.info('[ValidatorNode] Shutting down validator node');

    nodeEvents.off(NODE_EVENTS.BLOCK_NOT_APPLIED, onBlockNotApplied);
    eventBus.off(EVENTS.BLOCK_FINALIZED, onBlockWritten);
    nodeEvents.off(NODE_EVENTS.SET_RECEIVED, onSetReceived);
    nodeEvents.off(NODE_EVENTS.NOT_APPLIED_REQUEST, onNotAppliedRequest);
    notApplied = null;
    validatorInstance = null;
    validatorId = null;
}
