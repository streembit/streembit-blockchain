import type { Engine, EngineHalt } from './Engine';

let activeEngine: Engine | null = null;

export function registerEngine(engine: Engine): void {
    activeEngine = engine;
}

export function getActiveEngine(): Engine {
    if (!activeEngine) {
        throw new Error('Consensus engine not initialized');
    }
    return activeEngine;
}

/** The halt of this node's engine, null while it applies blocks or before an engine is registered */
export function engineHalt(): EngineHalt | null {
    return activeEngine ? activeEngine.halted() : null;
}

/** Apply a block a peer sent; expectedStateHash is the creator's hash over the block's state writes, when the envelope carries it */
export async function applyInboundBlock(blockPayload: unknown, advertisedBlockCount?: number, expectedStateHash?: string): Promise<void> {
    const engine: Engine = getActiveEngine();
    await engine.ApplyInboundBlock(blockPayload, advertisedBlockCount, expectedStateHash);
}
