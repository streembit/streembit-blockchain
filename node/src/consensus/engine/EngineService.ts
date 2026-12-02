/**
 * Engine service: owns the engines of this node and is the one way to them.
 *
 * A machine of the Accountable Node has two engines for its whole run: the creator engine, which builds blocks
 * from sets, and the standby engine, which writes the batch entries of the active machine. Which one handles an
 * inbound block is decided by the machine's status at that moment. A validator has the validator engine.
 */

import { EngineActiveCreator } from './EngineActiveCreator';
import { EngineStandbyCreator } from './EngineStandbyCreator';
import { EngineValidator } from './EngineValidator';
import type { Engine, EngineHalt, InboundBlockEnvelope } from './Engine';
import { IsCreatorIdentity } from '../../common/services/config';
import { getNodeStatus, NodeStatus } from '../../common/services/cluster';
import { getTransactionBatcher } from '../../mempool/TransactionBatcher';
import type { TransactionSet } from '../../mempool/TransactionBatcher';
import { logger } from '../../common/util/logger';

let initialized = false;
let creatorEngine: EngineActiveCreator | null = null;
let standbyEngine: EngineStandbyCreator | null = null;
let validatorEngine: EngineValidator | null = null;

/**
 * Create the engines of this node by its role. On a machine of the Accountable Node the service becomes the
 * consumer of the batcher's sets; the batcher is initialized before this.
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
 * Apply what a peer sent. On a validator the envelope goes to the validator engine. On a machine of the
 * Accountable Node the status at this moment decides: a standby machine writes the batch entry, the active
 * machine accepts no inbound block.
 */
export async function applyInboundBlock(envelope: InboundBlockEnvelope): Promise<void> {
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
