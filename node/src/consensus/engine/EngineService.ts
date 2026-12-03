/**
 * Engine service: owns the engines of this node and is the one way to them.
 *
 * A machine of the Accountable Node has two engines for its whole run: the creator engine, which builds blocks
 * from sets, and the standby engine, which writes the batch entries of the active machine. Which one handles an
 * inbound block is decided by the machine's status at that moment. A validator has the validator engine.
 *
 * A block that arrives from a peer reaches the service as the node event BLOCK_RECEIVED; the network side hands
 * it over and knows nothing of what happens to it. The service gives the block to the engine of this node, which
 * decides what the block is to the chain and applies it, and answers through the event's callback. The service
 * holds no block logic. Block applications run one at a time, through exclusive().
 *
 * When the machine is about to stop being the active one by its own choice, the cluster service asks with the
 * node event LEAVE_ACTIVE_REQUEST. The service stops the batcher from cutting a further set, waits until the set
 * in work is released, and answers.
 */

import { EngineActiveCreator } from './EngineActiveCreator';
import { EngineStandbyCreator } from './EngineStandbyCreator';
import { EngineValidator } from './EngineValidator';
import type { Engine, InboundBlockEnvelope } from './Engine';
import { IsCreatorIdentity } from '../../common/services/config';
import { getNodeStatus, NodeStatus } from '../../common/services/cluster';
import nodeEvents, { NODE_EVENTS } from '../../common/services/nodeevents';
import type { LeaveActiveDone } from '../../common/services/nodeevents';
import { getTransactionBatcher } from '../../mempool/TransactionBatcher';
import type { TransactionSet } from '../../mempool/TransactionBatcher';
import { logger } from '../../common/util/logger';

let initialized = false;
let creatorEngine: EngineActiveCreator | null = null;
let standbyEngine: EngineStandbyCreator | null = null;
let validatorEngine: EngineValidator | null = null;

// The received blocks are subscribed to once, however often the service is initialised
let subscribed = false;
// The leave-active request is subscribed to once, on a machine of the Accountable Node
let leaveSubscribed = false;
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
        if (!leaveSubscribed) {
            leaveSubscribed = true;
            nodeEvents.on(NODE_EVENTS.LEAVE_ACTIVE_REQUEST, (done) => {
                void finishSetInWork(done);
            });
        }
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

/**
 * The machine is about to stop being active: no further set is cut, the set in work is finished, then the
 * request is answered. The cluster service makes the machine standby inside the answer, so a set cut after the
 * batcher runs again is refused by the creator engine. done is called exactly once.
 */
async function finishSetInWork(done: LeaveActiveDone): Promise<void> {
    const batcher = getTransactionBatcher();
    batcher.pause();
    try {
        await batcher.idle();
    } finally {
        done();
        batcher.resume();
    }
}

/** The batcher's set consumer: a set goes to the creator engine, which refuses it when this machine is not active */
async function handleSet(set: TransactionSet): Promise<void> {
    if (!creatorEngine) {
        throw new Error('Consensus engine not initialized');
    }
    await creatorEngine.HandleSet(set);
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
 * A block received from a peer, pushed or pulled, goes to this node's engine, which decides what the block is to
 * the chain and applies it. On a validator that is the validator engine. On a machine of the Accountable Node the
 * status at the moment of the application decides: a standby machine writes the batch entry, the active machine
 * accepts no inbound block. Applications are serialized, so concurrent blocks cannot interleave their writes.
 * Resolves when the block is written or was already there; rejects with the reason.
 */
function receiveBlock(envelope: InboundBlockEnvelope): Promise<void> {
    return exclusive(async () => {
        if (!initialized) {
            throw new Error('Consensus engine not initialized');
        }
        const status = getNodeStatus();
        const engine: Engine | null = status === NodeStatus.ACTIVE ? creatorEngine : status === NodeStatus.STANDBY ? standbyEngine : validatorEngine;
        if (!engine) {
            throw new Error('Consensus engine not initialized');
        }
        await engine.ApplyInboundBlock(envelope);
    });
}
