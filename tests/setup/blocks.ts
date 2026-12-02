// tests/setup/blocks.ts
// Helpers for tests that hand a block to an engine the way a peer does.

import type { Block } from 'streembit-bc-types';
import type { InboundBlockEnvelope } from '../../node/src/consensus/engine/Engine';
import { computeBlockHash } from '../../node/src/core/block/Block';

/**
 * The envelope a peer sends with a block: the cursor with the block's height, its hash and the creator's state
 * hash (left out to build an envelope without one), the parent hash, and the block as it arrives over HTTP, plain JSON.
 */
export function inboundEnvelope(block: Block, height: number, stateHash?: string): InboundBlockEnvelope {
    const hash = computeBlockHash(block);
    const cursor = stateHash === undefined ? { height, hash } : { height, hash, stateHash };
    return { cursor, parentHash: block.header.parentHash, block: JSON.parse(JSON.stringify(block)) as Block };
}
