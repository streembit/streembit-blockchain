import type { Engine, EngineHalt, InboundBlockEnvelope } from './Engine';

let activeEngine: Engine | null = null;

export function registerEngine(engine: Engine): void {
    activeEngine = engine;
}

export function getRegisteredEngine(): Engine {
    if (!activeEngine) {
        throw new Error('Consensus engine not initialized');
    }
    return activeEngine;
}

/** The halt of this node's engine, null while it applies blocks or before an engine is registered */
export function engineHalt(): EngineHalt | null {
    return activeEngine ? activeEngine.halted() : null;
}

/** Apply what a peer sent: the envelope goes to this node's engine, which handles it by the node's role */
export async function applyInboundBlock(envelope: InboundBlockEnvelope): Promise<void> {
    const engine: Engine = getRegisteredEngine();
    await engine.ApplyInboundBlock(envelope);
}
