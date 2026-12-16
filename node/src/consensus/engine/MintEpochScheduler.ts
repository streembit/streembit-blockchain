/**
 * Mint Epoch Scheduler
 *
 * Runs only while this machine is the active machine of the Accountable Node: the application start
 * (app/appstart.ts) starts it when the cluster service announces active and stops it when it announces standby.
 * Creates and submits mint transactions at scheduled intervals
 *
 * Service pattern - no dependency injection
 */

import { NSkey, MintRuleset, TxType, AssetId, SYSTEM_MINT_ADDRESS } from 'streembit-bc-types';
import { logger } from '../../common/util/logger';
import { get } from '../../storage';
import { createTransaction, submitToPool } from '../../core/transaction/Transaction';
import { getCurrentNodeKey } from "../../common/services/registry"
import { decodeDeterministic, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { getGenesisTimestamp, getLatestEndedSlot, getMintSlot, getMintedTotal, exceedsMaxSupply, computeMintDistribution, loadMintRecipients } from '../../core/mint/util';

// Module state
let timer: NodeJS.Timeout | null = null;
let running = false;
let schedulerActive = false;

const TICK_INTERVAL_MS = 60000; 
const TX_RETRY_DELAY_MS = 30000;

/**
 * Start the mint scheduler
 * Called by the application start when this machine becomes active
 */
export async function startMintScheduler(): Promise<void> {
    if (schedulerActive) {
        logger.warn('[MintScheduler] Already running');
        return;
    }

    schedulerActive = true;
    logger.info('[MintScheduler] Starting mint epoch scheduler');

    try {
        logger.info('[MintScheduler] First mint scheduled', { TICK_INTERVAL_MS });
        scheduleNextTick(TICK_INTERVAL_MS);

        //
    } catch (error) {
        logger.error('[MintScheduler] Failed to start scheduler', { error });
        schedulerActive = false;
        throw error;
    }
}

/**
 * Stop the mint scheduler
 * Called by the application start when this machine becomes standby, and by the scheduler itself when the issuance has ended
 */
export function stopMintScheduler(): void {
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    schedulerActive = false;
    running = false;
    logger.info('[MintScheduler] Stopped');
}

/**
 * Schedule next tick
 */
function scheduleNextTick(delay: number): void {
    if (timer) {
        clearTimeout(timer);
    }

    timer = setTimeout(() => {
        tick().catch(error => {
            logger.error('[MintScheduler] Tick failed', { error });
        });
    }, delay);

    logger.debug('[MintScheduler] Next tick scheduled', { delayMs: delay });
}

/**
 * Main scheduler tick
 * Re-arms immediately even on error to keep loop running
 */
async function tick(): Promise<void> {
    // Guard against concurrent ticks
    if (running) {
        logger.warn('[MintScheduler] Tick already running, skipping');
        return;
    }

    if (!schedulerActive) {
        logger.debug('[MintScheduler] Scheduler inactive, stopping tick loop');
        return;
    }

    running = true;

    try {

        // Reload policy (may have changed)
        const rulesVersion = await get(NSkey.governanceCurrentMintRules());
        const version: number = parseInt(rulesVersion ? decodeDeterministic(rulesVersion) : '0', 10);
        const rulesData = await get(NSkey.governanceMintRules(version));

        if (!rulesData) {
            logger.error('[MintScheduler] Mint rules not found', { version });
            scheduleNextTick(TX_RETRY_DELAY_MS);
            running = false;
            return;
        }

        const rules = decodeDeterministicJSON<MintRuleset>(rulesData);

        // Slot grid counted from genesis: a slot is mintable once it has ended
        const genesisTimestamp = await getGenesisTimestamp();
        const now = Date.now();
        const latestEnded = getLatestEndedSlot(rules, now - genesisTimestamp);

        const lastEpochData = await get(NSkey.mintLastProcessedEpoch());
        const lastEpoch = lastEpochData ? parseInt(decodeDeterministic(lastEpochData), 10) : 0;

        if (latestEnded >= 1 && latestEnded > lastEpoch) {
            // Issuance ends at the maximum supply: a mint that would take the minted total above it is not issued
            const recipients = await loadMintRecipients();
            const distribution = computeMintDistribution(rules, recipients.accountableNodes.length, recipients.validators.length);
            const mintedTotal = await getMintedTotal();
            if (exceedsMaxSupply(mintedTotal, distribution.issuedTotal)) {
                logger.info(`[MintScheduler] SBRIT issuance has ended: the mint of ${distribution.issuedTotal} for slot ${latestEnded} would take the minted total ${mintedTotal} above the maximum supply, stopping scheduler`);
                stopMintScheduler();
                return;
            }

            // Submit mint transaction for the latest ended slot; missed slots are not caught up
            logger.debug('[MintScheduler] Submitting mint transaction', { slot: latestEnded });

            // getCurrentNodeKey refuses an identity without a secret
            const submission = await createTransaction({ type: TxType.SBRIT_MINT, asset: AssetId.SBRIT, from: SYSTEM_MINT_ADDRESS, to: SYSTEM_MINT_ADDRESS, amount: '0', signer: await getCurrentNodeKey() });
            const response = await submitToPool(submission);

            // Rejected, or still pending when the wait ended: retried after TX_RETRY_DELAY_MS
            if (response.status !== 'included') {
                logger.error('[MintScheduler] Mint transaction not included', { response });
                scheduleNextTick(TX_RETRY_DELAY_MS);
                running = false;
                return;
            }

            logger.debug('[MintScheduler] Mint transaction accepted', { response });
        }

        // Schedule the tick for the end of the next slot
        const nextSlotNumber = Math.max(latestEnded, lastEpoch) + 1;
        const nextSlot = getMintSlot(rules, nextSlotNumber);

        const delay = Math.max(genesisTimestamp + nextSlot.endOffset - Date.now(), 1000);
        logger.debug('[MintScheduler] Next slot scheduled', { slot: nextSlotNumber, delayMs: delay });
        scheduleNextTick(delay);

        //
    } catch (error) {
        logger.error('[MintScheduler] Tick error', { error });
        // Schedule retry on error
        scheduleNextTick(TX_RETRY_DELAY_MS);
    } finally {
        running = false;
    }
}
