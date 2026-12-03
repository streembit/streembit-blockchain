/**
 * Engine service: owns the engines of this node and is the one way to them.
 *
 * A machine of the Accountable Node has two engines for its whole run: the creator engine, which builds blocks
 * from sets, and the standby engine, which writes the batch entries of the active machine. Which one handles an
 * inbound block is decided by the machine's status at that moment. A validator has the validator engine.
 *
 * A block that arrives from a peer reaches the service as the node event BLOCK_RECEIVED; the network side hands
 * it over and knows nothing of what happens to it. The service decides whether the block is the next one of this
 * node's chain (its hash, a duplicate, a conflict, a gap), gives it to the engine, and answers through the
 * event's callback. Block applications run one at a time, through exclusive().
 */

import { EngineActiveCreator } from './EngineActiveCreator';
import { EngineStandbyCreator } from './EngineStandbyCreator';
import { EngineValidator } from './EngineValidator';
import type { Engine, EngineHalt, InboundBlockEnvelope } from './Engine';
import { IsCreatorIdentity } from '../../common/services/config';
import { getNodeStatus, NodeStatus } from '../../common/services/cluster';
import nodeEvents, { NODE_EVENTS } from '../../common/services/nodeevents';
import { getTransactionBatcher } from '../../mempool/TransactionBatcher';
import type { TransactionSet } from '../../mempool/TransactionBatcher';
import { computeBlockHash } from '../../core/block/Block';
import { getBlocksCount, getBlockIndexByCount } from '../../storage';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';

let initialized = false;
let creatorEngine: EngineActiveCreator | null = null;
let standbyEngine: EngineStandbyCreator | null = null;
let validatorEngine: EngineValidator | null = null;

// The received blocks are subscribed to once, however often the service is initialised
let subscribed = false;
// What runs through exclusive() runs one after the other along this chain
let applyChain: Promise<unknown> = Promise.resolve();

/**
 * Create the engines of this node by its role. On a machine of the Accountable Node the service becomes the
 * consumer of the batcher's sets; the batcher is initialized before this. From here on the service takes the
 * blocks the network side hands over.
 */
export async function initEngineService(): Promise<void> {
    if (IsCreatorIdentity()) {
        creatorEngine = new EngineActiveCreator();
        standbyEngine = new EngineStandbyCreator();
        await creatorEngine.create();
        await standbyEngine.create();
        getTransactionBatcher().registerSetConsumer(handleSet);
        logger.info('[EngineService] Accountable Node machine: creator and standby engines created, consuming the batcher\'s sets');
    } else {
        validatorEngine = new EngineValidator();
        await validatorEngine.create();
        logger.info('[EngineService] Validator: validator engine created');
    }
    initialized = true;

    if (!subscribed) {
        subscribed = true;
        nodeEvents.on(NODE_EVENTS.BLOCK_RECEIVED, (envelope, done) => {
            receiveBlock(envelope).then(() => done(null), (error) => done(error instanceof Error ? error : new Error(String(error))));
        });
    }
}

/** The batcher's set consumer: a set goes to the creator engine, which refuses it when this machine is not active */
async function handleSet(set: TransactionSet): Promise<void> {
    if (!creatorEngine) {
        throw new Error('Consensus engine not initialized');
    }
    await creatorEngine.HandleSet(set);
}

/** The halt of this node's engine, null while it applies blocks or before the engines are created; only a validator halts */
export function engineHalt(): EngineHalt | null {
    return validatorEngine ? validatorEngine.halted() : null;
}

/**
 * Run fn after everything queued before it and before anything queued after it. Received blocks are applied
 * through this chain, and a validator checks a set through it, so a set check and a block application never run
 * at the same time on one node: the tip cannot move under a pass.
 */
export function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = applyChain.then(fn);
    applyChain = run.then(() => undefined, () => undefined);
    return run;
}

/**
 * A block received from a peer, pushed or pulled. Applications are serialized, so concurrent blocks cannot
 * interleave their writes. Resolves when the block is written or was already there; rejects with the reason.
 */
function receiveBlock(envelope: InboundBlockEnvelope): Promise<void> {
    return exclusive(() => applyReceived(envelope));
}

/**
 * Decide what a received block is to this node's chain, then give the next block to the engine.
 * - The block's hash must be the one its cursor names.
 * - A height this node already has, with the same hash: a duplicate, answered as applied.
 * - A height this node already has, with another hash: a conflict; a written block is final.
 * - More than one ahead: blocks are missing; the gap is announced so the transport pulls them, and the block is
 *   refused with ERR_SYNC_FAILED, which tells the sender that this node is only behind.
 * - The next height: the engine applies it; the cursor's state hash is checked before the block is written.
 */
async function applyReceived(envelope: InboundBlockEnvelope): Promise<void> {
    if (!envelope?.cursor || !envelope.block) {
        throw new AppError(ErrorCode.ERR_INVALID_JSON, 'Missing block envelope payload');
    }

    const computedHash = computeBlockHash(envelope.block);
    if (computedHash !== envelope.cursor.hash) {
        throw new AppError(ErrorCode.ERR_INVALID_BLOCK, 'Block hash mismatch', { expected: envelope.cursor.hash, actual: computedHash });
    }

    const localCount = await getBlocksCount();
    const height = envelope.cursor.height;

    if (height <= localCount) {
        const existing = await getBlockIndexByCount(height);
        if (existing?.hash === envelope.cursor.hash) {
            logger.debug('[EngineService] Duplicate block acknowledged', { height });
            return;
        }
        throw new AppError(ErrorCode.ERR_INVALID_BLOCK, 'Conflicting block at existing height', { height, existingHash: existing?.hash ?? '', receivedHash: envelope.cursor.hash });
    }

    if (height > localCount + 1) {
        logger.warn('[EngineService] Block height gap detected, catch-up sync required', { expectedHeight: localCount + 1, receivedHeight: height });
        nodeEvents.emit(NODE_EVENTS.BLOCK_GAP);
        throw new AppError(ErrorCode.ERR_SYNC_FAILED, 'Block height gap detected', { expectedHeight: localCount + 1, receivedHeight: height });
    }

    await applyInboundBlock(envelope);
}

/**
 * Give the next block to this node's engine. On a validator the envelope goes to the validator engine. On a
 * machine of the Accountable Node the status at this moment decides: a standby machine writes the batch entry,
 * the active machine accepts no inbound block.
 */
async function applyInboundBlock(envelope: InboundBlockEnvelope): Promise<void> {
    if (!initialized) {
        throw new Error('Consensus engine not initialized');
    }
    const status = getNodeStatus();
    const engine: Engine | null = status === NodeStatus.ACTIVE ? creatorEngine : status === NodeStatus.STANDBY ? standbyEngine : validatorEngine;
    if (!engine) {
        throw new Error('Consensus engine not initialized');
    }
    await engine.ApplyInboundBlock(envelope);
}
