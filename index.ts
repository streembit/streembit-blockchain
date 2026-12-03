// index.ts (root)
// Boots the node and handles the stop signals

import 'dotenv/config';
import { main } from './node/src/app/appstart';
import { logger } from './node/src/common/util/logger';
import { shutdownVerifyPool } from './node/src/common/services/verifypool';
import { stopCommandChannel } from './node/src/api/command';
import { leaveCluster } from './node/src/common/services/cluster';

async function start() {
    // Start the node
    await main();
    logger.info('Streembit node started');

    // Signal handling for graceful shutdown
    const shutdown = async (sig: string) => {
        try {
            logger.info(`[main start] received ${sig}, shutting down...`);
            // Closes the operator command socket, which removes its file on Linux
            await stopCommandChannel();
            // Gives the etcd lease up, so another machine of the Accountable Node takes over at once
            await leaveCluster();
            await shutdownVerifyPool();
            logger.info("[main start] shutdown complete");
            await logger.dispose();
            process.exit(0);
        } catch (e) {
            logger.error(`[main start] shutdown error: ${e instanceof Error ? e.message : String(e)}`);
            await logger.dispose();
            process.exit(1);
        }
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
}

start().catch(async (e) => {
    logger.error(`Fatal error: ${e instanceof Error ? e.message : String(e)}`, { error: e });
    await logger.dispose();
    process.exit(1);
});
