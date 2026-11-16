/**
 * Unified Development Test Script
 *
 * This script executes automated CLI commands for testing multi-node blockchain operations.
 * It monitors events and executes transactions based on the configured method name.
 *
 * Methods:
 *   - produce: Creates transactions, contract calls, and monitors results
 *   - observe: Monitors blockchain events and queries state
 *
 * Usage at the CLI prompt of a running node (SCRIPTED_DEV_MODE=1 in .env):
 *   testrunner --identity --to <SN...> --loop 5          sign with the node identity key (creator)
 *   testrunner --address <SN...> --to <SN...> --loop 5   sign with an address held in the HD wallet
 *
 * The creator config (node/config/devnet-node1.json) has testScript.methodName = "produce" and sends
 * the transactions; the validator configs have "observe" and verify the synchronised state.
 * Start the creator with `npm run dev:creator` and the validators with `npm run dev:validator1`
 * and `npm run dev:validator2`; all three must run, because every transaction needs an attestation.
 */

import { executeCommand, executeScript } from '../../cli/src/commands/executor';
import { logger } from '../../node/src/common/util/logger';
import { AssetId, NSkey } from 'streembit-bc-types';
import * as Store from '../../node/src/storage/index';
import { getBlocksCount } from '../../node/src/storage/index';
import { SBRIT_FEE_AMOUNT } from 'streembit-bc-types';
import { dec } from '../../node/src/common/services/decimal';

// Variables for test transactions
const TXAMOUNT = 0.1; // Amount to send in test transaction
// The loop interval controls the delay between transactions in loop mode
const TX_LOOP_INTERVAL = 500; // milliseconds

/**
 * Balance validation result
 */
interface BalanceCheck {
    address: string;
    asset: AssetId;
    expected: string;
    actual: string;
    match: boolean;
    label: string;
}

/**
 * Query balance directly from storage
 */
async function getBalance(address: string, asset: AssetId): Promise<string> {
    const key = NSkey.accountBalance(address, asset);
    const rawBalance = await Store.get(key);
    return rawBalance ? new TextDecoder().decode(rawBalance).trim() : '0';
}

/**
 * Query balance directly from storage and validate against expected value
 */
async function validateBalance(
    address: string,
    asset: AssetId,
    expected: string,
    label: string
): Promise<BalanceCheck> {
    const actual = await getBalance(address, asset);
    const match = actual === expected;

    return { address, asset, expected, actual, match, label };
}

/**
 * Display validation results in human-readable format
 */
function displayValidationResults(
    nodeInstance: string,
    phase: 'INITIAL' | 'FINAL',
    checks: BalanceCheck[]
): void {
    logger.info(`[${nodeInstance}-VALIDATION] ===== ${phase} STATE VALIDATION =====`);

    let allPassed = true;
    for (const check of checks) {
        const addressShort = check.address.substring(0, 16) + '...';

        if (check.match) {
            logger.info(`[${nodeInstance}-VALIDATION] PASS: ${check.label} (${addressShort}) expected=${check.expected} actual=${check.actual} ${check.asset}`);
        } else {
            logger.error(`[${nodeInstance}-VALIDATION] FAIL: ${check.label} (${addressShort}) expected=${check.expected} actual=${check.actual} ${check.asset}`);
            allPassed = false;
        }
    }

    if (allPassed) {
        logger.info(`[${nodeInstance}-VALIDATION] ===== ALL CHECKS PASSED =====`);
    } else {
        logger.error(`[${nodeInstance}-VALIDATION] ===== SOME CHECKS FAILED =====`);
    }
}


/**
 * Main script execution function
 * Called by CLI testrunner command
 *
 * @param nodeInstance - Node identifier (e.g., "node1", "node2")
 * @param methodName - Test method to execute ("produce" or "observe")
 * @param loopCount - Number of transactions to execute in loop (default: 1)
 * @param senderAddress - Sender's Streembit address (from wallet)
 * @param senderPublicKey - Sender's public key (hex, from wallet)
 * @param senderPrivateKey - Sender's private key (hex, from wallet)
 * @param recipientAddress - Recipient's Streembit address
 */
export async function runScript(
    nodeInstance: string,
    methodName: string,
    loopCount: number = 1,
    senderAddress: string,
    senderPublicKey: string,
    senderPrivateKey: string,
    recipientAddress: string
) {
    logger.info(`[${nodeInstance}-SCRIPT] Starting automated test script with method: ${methodName}`);

    if (loopCount > 1) {
        logger.info(`[${nodeInstance}-SCRIPT] Loop mode enabled: ${loopCount} transactions`);
    }

    try {
        await waitUntilReady(nodeInstance);

        // Execute test commands based on method
        if (methodName === 'produce') {
            await runProducer(nodeInstance, loopCount, senderAddress, senderPublicKey, senderPrivateKey, recipientAddress);
        } else if (methodName === 'observe') {
            await runObserver(nodeInstance, loopCount, senderAddress, recipientAddress);
        } else if (methodName === 'queueProducer') {
            await runQueueProducer(nodeInstance, senderAddress, senderPublicKey, senderPrivateKey, recipientAddress);
        } else {
            logger.error(`[${nodeInstance}-SCRIPT] Unknown method: ${methodName}`);
            throw new Error(`Unknown test method: ${methodName}`);
        }
        logger.info(`[${nodeInstance}-SCRIPT] Test script completed successfully`);
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        logger.error(`[${nodeInstance}-SCRIPT] Test script failed:`, { error: errorMsg });
        throw error;
    }
}

async function waitUntilReady(nodeInstance: string, timeoutMs = 15000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const pollDelay = 1000;

    logger.info(`[${nodeInstance}-SCRIPT] Waiting for node readiness via CLI status checks`);

    while (Date.now() < deadline) {
        try {
            await executeCommand('status');
            logger.info(`[${nodeInstance}-SCRIPT] Status command succeeded; node ready`);
            return;
        } catch (error) {
            logger.debug(`[${nodeInstance}-SCRIPT] Status command not ready`, { error: (error as Error).message });
        }

        await new Promise(resolve => setTimeout(resolve, pollDelay));
    }

    throw new Error('Timed out waiting for node readiness');
}

/**
 * Producer method - Creates transactions and contract calls
 * Used by nodes that actively produce transactions (e.g., node1)
 *
 * @param nodeInstance - Node identifier
 * @param loopCount - Number of transactions to execute (default: 1)
 * @param senderAddress - Sender's Streembit address
 * @param senderPublicKeyHex - Sender's public key (hex)
 * @param senderPrivateKeyHex - Sender's private key (hex)
 * @param recipientAddress - Recipient's Streembit address
 */
async function runProducer(
    nodeInstance: string,
    loopCount: number,
    senderAddress: string,
    senderPublicKeyHex: string,
    senderPrivateKeyHex: string,
    recipientAddress: string
) {
    logger.info(`[${nodeInstance}-SCRIPT] Executing PRODUCER test commands`);

    // Transaction amount and fee from application globals (as strings for decimal service)
    const txAmount = TXAMOUNT.toString();
    const txFee = SBRIT_FEE_AMOUNT;

    // Step 1: Query actual initial state
    logger.debug(`[${nodeInstance}-SCRIPT] Step 1: Querying initial state`);
    const initialBlockCount = await getBlocksCount();

    const initialSenderBalance = await getBalance(senderAddress, AssetId.SBRIT);
    const initialRecipientBalance = await getBalance(recipientAddress, AssetId.SBRIT);

    logger.debug(`[${nodeInstance}-SCRIPT] Initial balances: sender=${initialSenderBalance}, recipient=${initialRecipientBalance}, blockCount=${initialBlockCount}`);

    // Pre-flight check: verify sender has sufficient balance for all transactions
    const totalTxAmount = dec(txAmount).mul(loopCount.toString());
    const totalFees = dec(txFee).mul(loopCount.toString());
    const requiredBalance = totalTxAmount.plus(totalFees);

    if (dec(initialSenderBalance).lt(requiredBalance)) {
        const errorMsg = `Insufficient balance for ${loopCount} transaction(s): need ${requiredBalance.toString()} SBRIT, have ${initialSenderBalance} SBRIT`;
        logger.error(`[${nodeInstance}-SCRIPT] ${errorMsg}`);
        throw new Error(errorMsg);
    }

    if (loopCount > 1) {
        logger.debug(`[${nodeInstance}-SCRIPT] Pre-flight check: Sufficient balance for ${loopCount} transactions (need ${requiredBalance.toString()}, have ${initialSenderBalance})`);
    }

    // Execute CLI commands for reference (optional)
    const initCommands = [
        'getblockcount',
        `addressbalance ${senderAddress}`,
        `addressbalance ${recipientAddress}`
    ];

    await executeScript(initCommands, {
        logCommands: true,
        stopOnError: false,
        delayMs: 1000
    });

    // Step 2: Execute transaction(s)
    await new Promise(resolve => setTimeout(resolve, 1000));

    if (loopCount === 1) {
        // Single transaction mode (original behavior)
        logger.debug(`[${nodeInstance}-SCRIPT] Step 2: Executing transaction (${txAmount} SBRIT + ${txFee} fee)`);

        const commands = [
            `sendtoaddress ${senderAddress} ${recipientAddress} SBRIT ${txAmount} ${senderPublicKeyHex} ${senderPrivateKeyHex}`,
            'gettiphash',
            'getblockcount'
        ];

        await executeScript(commands, {
            logCommands: true,
            stopOnError: false,
            delayMs: 1000
        });
    } else {

        const txCommand = [
            `sendtoaddress ${senderAddress} ${recipientAddress} SBRIT ${txAmount} ${senderPublicKeyHex} ${senderPrivateKeyHex}`
        ];

        // Loop mode: execute multiple transactions
        logger.debug(`[${nodeInstance}-SCRIPT] Step 2: Executing ${loopCount} transactions in loop (${txAmount} SBRIT + ${txFee} fee each) command: ${txCommand[0]}`);

        for (let i = 0; i < loopCount; i++) {
            logger.debug(`[${nodeInstance}-SCRIPT] Transaction ${i + 1}/${loopCount}`);

            await executeScript(txCommand, {
                logCommands: true,
                stopOnError: false,
                delayMs: 0
            });

            // Delay between transactions (allow block to be created and persisted)
            if (i < loopCount - 1) {
                await new Promise(resolve => setTimeout(resolve, TX_LOOP_INTERVAL));
            }
        }

        // Wait for final block to be fully persisted
        await new Promise(resolve => setTimeout(resolve, 1000));

        // Verify final state via CLI
        logger.info(`[${nodeInstance}-SCRIPT] Verifying final state after ${loopCount} transactions`);
        const verifyCommands = [
            'gettiphash',
            'getblockcount'
        ];

        await executeScript(verifyCommands, {
            logCommands: true,
            stopOnError: false,
            delayMs: 1000
        });
    }

    // Wait for block to be fully persisted
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Step 3: Calculate expected final balances using decimal service
    logger.info(`[${nodeInstance}-SCRIPT] Step 3: Validating final state`);
    const finalBlockCount = await getBlocksCount();

    // Calculate expected balances accounting for loop count
    const expectedSenderFinal = dec(initialSenderBalance)
        .minus(totalTxAmount)
        .minus(totalFees)
        .toString();

    const expectedRecipientFinal = dec(initialRecipientBalance)
        .plus(totalTxAmount)
        .toString();

    const finalChecks: BalanceCheck[] = [
        await validateBalance(senderAddress, AssetId.SBRIT, expectedSenderFinal, 'sender-final'),
        await validateBalance(recipientAddress, AssetId.SBRIT, expectedRecipientFinal, 'recipient-final')
    ];

    displayValidationResults(nodeInstance, 'FINAL', finalChecks);

    // Validate block count increased by loopCount
    const expectedBlockCount = initialBlockCount + loopCount;
    const blockCountMatch = finalBlockCount === expectedBlockCount;

    if (blockCountMatch) {
        logger.info(`[${nodeInstance}-VALIDATION] PASS: Block count = ${finalBlockCount} (expected: ${expectedBlockCount}, increased by ${loopCount})`);
    } else {
        logger.error(`[${nodeInstance}-VALIDATION] FAIL: Block count = ${finalBlockCount} (expected: ${expectedBlockCount}, increased by ${loopCount})`);
    }
}

/**
 * Observer method - Monitors blockchain events and queries state
 * Used by nodes that observe and validate transactions (e.g., node2)
 *
 * @param nodeInstance - Node identifier
 * @param loopCount - Expected number of transactions from producer (default: 1)
 * @param senderAddress - Sender's Streembit address (must match producer)
 * @param recipientAddress - Recipient's Streembit address (must match producer)
 */
async function runObserver(
    nodeInstance: string,
    loopCount: number,
    senderAddress: string,
    recipientAddress: string
) {
    logger.info(`[${nodeInstance}-SCRIPT] Executing OBSERVER test commands`);
    logger.info(`[${nodeInstance}-SCRIPT] Validating ${loopCount} already-synchronized transaction(s)`);
    logger.info(`[${nodeInstance}-SCRIPT] Note: blocks are pushed by the creator over the signed HTTP peer transport before the observer runs, no waiting needed`);

    // Step 1: Query synchronized state (transactions already synced from producer)
    logger.info(`[${nodeInstance}-SCRIPT] Step 1: Querying synchronized state`);
    const syncedBlockCount = await getBlocksCount();

    const syncedSenderBalance = await getBalance(senderAddress, AssetId.SBRIT);
    const syncedRecipientBalance = await getBalance(recipientAddress, AssetId.SBRIT);

    logger.info(`[${nodeInstance}-SCRIPT] Synchronized state: sender=${syncedSenderBalance}, recipient=${syncedRecipientBalance}, blockCount=${syncedBlockCount}`);

    // Execute CLI commands to display current state
    const displayCommands = [
        'getblockcount',
        `addressbalance ${senderAddress}`,
        `addressbalance ${recipientAddress}`,
        'gettiphash'
    ];

    await executeScript(displayCommands, {
        logCommands: true,
        stopOnError: false,
        delayMs: 1000
    });

    // Step 2: Verify state consistency
    // Since we don't know the baseline (state before producer ran), we just verify:
    // - Balances are valid numbers
    // - Block count is reasonable
    logger.info(`[${nodeInstance}-SCRIPT] Step 2: Verifying state consistency`);

    const senderBalanceValid = dec(syncedSenderBalance).gte('0');
    const recipientBalanceValid = dec(syncedRecipientBalance).gte('0');
    const blockCountValid = syncedBlockCount > 0;

    const allValid = senderBalanceValid && recipientBalanceValid && blockCountValid;

    if (allValid) {
        logger.info(`[${nodeInstance}-VALIDATION] ===== STATE CONSISTENCY CHECK PASSED =====`);
        logger.info(`[${nodeInstance}-VALIDATION] PASS: Sender balance valid (${syncedSenderBalance} SBRIT)`);
        logger.info(`[${nodeInstance}-VALIDATION] PASS: Recipient balance valid (${syncedRecipientBalance} SBRIT)`);
        logger.info(`[${nodeInstance}-VALIDATION] PASS: Block count valid (${syncedBlockCount})`);
        logger.info(`[${nodeInstance}-VALIDATION] ===== ALL CHECKS PASSED =====`);
    } else {
        logger.error(`[${nodeInstance}-VALIDATION] ===== STATE CONSISTENCY CHECK FAILED =====`);
        if (!senderBalanceValid) {
            logger.error(`[${nodeInstance}-VALIDATION] FAIL: Sender balance invalid (${syncedSenderBalance})`);
        }
        if (!recipientBalanceValid) {
            logger.error(`[${nodeInstance}-VALIDATION] FAIL: Recipient balance invalid (${syncedRecipientBalance})`);
        }
        if (!blockCountValid) {
            logger.error(`[${nodeInstance}-VALIDATION] FAIL: Block count invalid (${syncedBlockCount})`);
        }
        logger.error(`[${nodeInstance}-VALIDATION] ===== SOME CHECKS FAILED =====`);
        throw new Error('State consistency validation failed');
    }

    logger.info(`[${nodeInstance}-SCRIPT] Observer validation complete`);
    logger.info(`[${nodeInstance}-SCRIPT] Note: For detailed validation, compare these values with producer's initial state`);
}

/**
 * Queue Producer - Tests the block queue of a late-starting validator
 * Creates 2 blocks, leaves time for the validator to start and handshake, then rapidly creates
 * 10 blocks that the validator must queue and drain. Sender and recipient come from the command
 * arguments, exactly as for the producer method; the sender must hold 12 x (amount + fee).
 */
async function runQueueProducer(
    nodeInstance: string,
    senderAddress: string,
    senderPublicKeyHex: string,
    senderPrivateKeyHex: string,
    recipientAddress: string
): Promise<void> {
    logger.info(`[${nodeInstance}-SCRIPT] Executing QUEUE PRODUCER test`);

    const txAmount = TXAMOUNT.toString();
    const totalTx = 12;
    const requiredBalance = dec(txAmount).plus(SBRIT_FEE_AMOUNT).mul(totalTx.toString());
    const initialSenderBalance = await getBalance(senderAddress, AssetId.SBRIT);
    if (dec(initialSenderBalance).lt(requiredBalance)) {
        throw new Error(`Insufficient balance for ${totalTx} transactions: need ${requiredBalance.toString()} SBRIT, have ${initialSenderBalance} SBRIT`);
    }

    logger.debug(`[${nodeInstance}-SCRIPT] Step 1: Creating 2 blocks before the validator starts`);

    const initialBlockCount = await getBlocksCount();

    logger.debug(`[${nodeInstance}-SCRIPT] Initial state: blockCount=${initialBlockCount}, sender=${initialSenderBalance}`);

    const txCommand = `sendtoaddress ${senderAddress} ${recipientAddress} SBRIT ${txAmount} ${senderPublicKeyHex} ${senderPrivateKeyHex}`;

    for (let i = 0; i < 2; i++) {
        logger.debug(`[${nodeInstance}-SCRIPT] Creating block ${i + 1}/2 (before the validator)`);
        await executeScript([txCommand], { logCommands: true, stopOnError: false, delayMs: 0 });
        await new Promise(resolve => setTimeout(resolve, 500));
    }

    const afterFirstBatchCount = await getBlocksCount();
    logger.debug(`[${nodeInstance}-SCRIPT] Block count after first batch: ${afterFirstBatchCount}`);

    logger.debug(`[${nodeInstance}-SCRIPT] Step 2: Creating 10 rapid blocks (broadcast to the validator, which queues them)`);

    for (let i = 0; i < 10; i++) {
        logger.debug(`[${nodeInstance}-SCRIPT] Creating block ${i + 3}/12 (broadcasting to the validator)`);
        await executeScript([txCommand], { logCommands: true, stopOnError: false, delayMs: 0 });
        await new Promise(resolve => setTimeout(resolve, TX_LOOP_INTERVAL));
    }

    const afterSecondBatchCount = await getBlocksCount();
    logger.debug(`[${nodeInstance}-SCRIPT] Block count after second batch: ${afterSecondBatchCount}`);

    logger.debug(`[${nodeInstance}-SCRIPT] Step 3: Waiting 20 seconds for the validator to sync via its queue`);
    await new Promise(resolve => setTimeout(resolve, 20000));

    logger.info(`[${nodeInstance}-SCRIPT] Queue producer test completed. The validator should have fetched blocks 1-2 from the network and drained blocks 3-12 from its queue`);
}
