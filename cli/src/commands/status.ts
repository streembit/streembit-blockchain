// cli/src/commands/status.ts
import { CommandDef } from './index';

export const statusCommand: CommandDef = {
    name: 'status',
    summary: 'Show node/mempool status (Phase-1 example).',
    handler: (_args) => {
        // Prefer using services returned by bootstrap.main(), if available:
        //TODO
        /*
        const pool = ctx?.services?.mempool;
        if (pool?.getStats) {
            const s = pool.getStats();
            console.log(
                [
                    'Mempool:',
                    `  size: ${s.size}`,
                    `  oldestTxAge(ms): ${s.oldestTxAge}`,
                    `  newestTxAge(ms): ${s.newestTxAge}`,
                ].join('\n')
            );
        } else {
            console.log('Status: node running. (Attach mempool/chain services to show richer stats.)');
        }
        */
    },
};
