// index.ts (root)
// Boots the node, and optionally starts the integrated CLI (no RPC needed in Phase-1)

import 'dotenv/config';
import { main } from './node/src/app/bootstrap';
import { initCLI } from './cli/src/commands/index';
import { logger } from './node/src/common/util/logger';
import { reloadConfig, Sets } from './node/src/common/services/config';
import { getNodeStatus, NodeStatus } from './node/src/common/services/cluster';
import { getPeers, getCurrentNodeIdentity } from './node/src/common/services/registry';
import { getPeerMesh } from './node/src/api/rest/service/PeerMesh';
import { reloadValidatorSrvc } from './node/src/consensus/validators/ValidatorService';
import { getTransactionBatcher } from './node/src/mempool/TransactionBatcher';
import { getTransactionPool } from './node/src/mempool/TransactionPool';
import { shutdownVerifyPool } from './node/src/common/services/verifypool';

async function start() {
    // 1) Start the node
    await main();

    // 2) Start CLI only when requested
    const args = process.argv.slice(2);
    const shouldStartCLI = args.includes('--cli') || process.env.CLI === '1';

    if (shouldStartCLI) {
        await initCLI();
    } else {
        logger.info('Streembit node started (no CLI). Use --cli or set CLI=1 to enable the console.');
    }


    // 5) Signal handling for graceful shutdown
    const shutdown = async (sig: string) => {
        try {
            logger.info(`[main start] received ${sig}, shutting down...`);
            // await ctx.publicApi.stop();
            // await ctx.internalApi.stop();
            // await ctx.kv?.close?.(); // if adapter exposes close()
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

    // SIGHUP (systemctl reload) rereads the config file; the handler never throws or exits
    let reloading = false;
    const reload = async () => {
        if (reloading) {
            logger.warn('[config] SIGHUP ignored: a reload is already running');
            return;
        }
        reloading = true;
        try {
            const result = reloadConfig();
            if (!result.ok) {
                logger.info(`[config] reload rejected: ${result.reason}`);
                return;
            }

            if (result.changed.includes('peers')) {
                try {
                    const identity = await getCurrentNodeIdentity();
                    // The validator service copies each validator's baseUrl from the cached config when it is built;
                    // it is the only step that can fail and keeps the running service when it does, so it goes first
                    if (getNodeStatus() === NodeStatus.ACTIVE) {
                        await reloadValidatorSrvc();
                    }
                    getPeerMesh().initPeers(await getPeers(), identity.nodeId);
                } catch (e) {
                    result.revert();
                    logger.error(`[config] reload rejected: ${e instanceof Error ? e.message : String(e)}, keeping the previous config`);
                    return;
                }
            }

            // The set values are the creator's: the batcher and the pool take the new values now, the set
            // service reads the set timeout at every request
            if (result.changed.includes('sets') && getNodeStatus() === NodeStatus.ACTIVE) {
                const sets = Sets();
                getTransactionBatcher().configure(sets);
                getTransactionPool().setLimit(sets.poolLimit);
            }

            if (result.restartRequired.length > 0) {
                logger.warn(`[config] restart required to apply: ${result.restartRequired.join(',')}`);
            }

            logger.info(`[config] reloaded: changed=${result.changed.length > 0 ? result.changed.join(',') : 'none'}`);
        } catch (e) {
            logger.error(`[config] reload error: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
            reloading = false;
        }
    };

    process.on("SIGHUP", () => { void reload(); });
}

start().catch(async (e) => {
    logger.error(`Fatal error: ${e instanceof Error ? e.message : String(e)}`, { error: e });
    await logger.dispose();
    process.exit(1);
});
