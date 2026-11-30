/**
 * Block Synchronizer
 *
 * Coordinates block propagation with the transport layer. A block in the store is final: its batch carries
 * its published marker, nothing is rolled back, and a peer that missed a block fetches it by catch-up sync.
 *
 * Responsibilities:
 * - Hand the creator's blocks to the transport
 * - Start and stop the block consumer (catch-up sync and inbound blocks)
 *
 * NOT responsible for:
 * - Transport implementation details (HTTP mesh, peer fan-out, etc.)
 * - Message delivery guarantees
 * - Network connectivity
 */

import type { Block } from 'streembit-bc-types';
import { applyInboundBlock } from '../engine/engine-service';
import { logger } from '../../common/util/logger';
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

    // Handler for incoming blocks; the block's batch carries its published marker
    const handler = async (block: Block, blockCount: number, _producerId: string) => {
        await applyInboundBlock(block, blockCount);
        logger.debug('[Synchronizer] Applied inbound block', { blockCount });
    };

    await startBlockConsumer(localCount, handler);
    logger.info('[Synchronizer] Consumer started');
}


/** A block was written: hand it to the transport. A failure is logged; the peers recover the block by catch-up sync */
const onBlockFinalized = (block: Block, height: number): void => {
    publishChain = publishChain
        .then(() => publishBlock(block, height))
        .catch(error => logger.error(`[Synchronizer] block ${height} not handed to the transport: ${error instanceof Error ? error.message : String(error)}`));
};

/**
 * Start publishing the blocks this node writes. Only the Accountable Node calls this.
 */
export function startPublisher(): void {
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

