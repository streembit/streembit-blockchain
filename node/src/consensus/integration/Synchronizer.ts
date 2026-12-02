/**
 * Block Synchronizer
 *
 * Coordinates block propagation with the transport layer. A block in the store is final: its batch carries
 * its published marker, nothing is rolled back, and a peer that missed a block fetches it by catch-up sync.
 *
 * Responsibilities:
 * - Hand the blocks the active machine of the Accountable Node writes to the transport
 * - Start and stop the block consumer (catch-up sync and inbound blocks)
 *
 * NOT responsible for:
 * - Transport implementation details (HTTP mesh, peer fan-out, etc.)
 * - Message delivery guarantees
 * - Network connectivity
 */

import type { Block } from 'streembit-bc-types';
import { logger } from '../../common/util/logger';
import { IsCreatorIdentity } from '../../common/services/config';
import { getNodeStatus, NodeStatus } from '../../common/services/cluster';
import { getBlocksCount } from '../../storage';
import { publishBlock as publishBlockToTransport, startBlockConsumer, stopBlockConsumer } from '../../net/http/HttpBlockTransport';
import eventBus, { EVENTS } from 'streembit-bc-events';


// The publishes run one after the other in block order: each is queued behind the one before it
let publishChain: Promise<void> = Promise.resolve();

/**
 * Publish a block: hand it to the transport, which signs it once and puts it into every peer's send queue,
 * and return. Each queue sends one block at a time in height order; a slow or dead peer delays only its own
 * queue, never the creator or the other peers. A peer whose queue is full skips the block and recovers it by
 * catch-up sync. Only the creator calls this; the block is already committed with its published marker.
 */
export async function publishBlock(block: Block, blockCount: number): Promise<void> {
    await publishBlockToTransport(block, blockCount);
}

/**
 * Start consuming blocks from the transport
 */
export async function startConsumer(): Promise<void> {
    const localCount = await getBlocksCount();

    await startBlockConsumer(localCount);
    logger.info('[Synchronizer] Consumer started');
}


/**
 * A block was written: hand it to the transport, when this machine is the active one at this moment. A standby
 * machine writes the blocks it receives and pushes none. A failure is logged; the peers recover the block by
 * catch-up sync.
 */
const onBlockFinalized = (block: Block, height: number): void => {
    if (getNodeStatus() !== NodeStatus.ACTIVE) {
        return;
    }
    publishChain = publishChain
        .then(() => publishBlock(block, height))
        .catch(error => logger.error(`[Synchronizer] block ${height} not handed to the transport: ${error instanceof Error ? error.message : String(error)}`));
};

/**
 * Start the publisher. Every node calls this; the publisher decides. A validator never publishes, so nothing is
 * started on it. A machine of the Accountable Node listens for the blocks it writes and hands each to the peers
 * only while it is the active machine.
 */
export function startPublisher(): void {
    if (!IsCreatorIdentity()) {
        return;
    }
    eventBus.on(EVENTS.BLOCK_FINALIZED, onBlockFinalized);
    logger.info('[Synchronizer] Publisher started');
}

/**
 * Stop publishing
 */
export function stopPublisher(): void {
    eventBus.off(EVENTS.BLOCK_FINALIZED, onBlockFinalized);
    logger.info('[Synchronizer] Publisher stopped');
}


/**
 * Stop consuming blocks
 */
export async function stopConsumer(): Promise<void> {
    await stopBlockConsumer();
    logger.info('[Synchronizer] Consumer stopped');
}

