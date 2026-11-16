/**
 * Account Management Service
 *
 * Centralized service for account operations, balance queries, and metadata.
 * This provides a high-level API that abstracts storage details for use by
 * CLI, REST API, consensus, and other components.
 *
 * CRITICAL: All monetary values use decimal strings, NOT BigInt
 * Service Pattern: Direct imports, no dependency injection
 */

import * as Store from '../../storage/index';
import { validateAmount } from 'streembit-bc-sdk';
import { dec } from '../../common/services/decimal';
import { validateAddress } from 'streembit-bc-sdk';
import { encodeDeterministic, decodeDeterministic } from 'streembit-bc-sdk'; 
import { logger } from '../../common/util/logger';
import { AssetId, NSkey, BatchOp } from 'streembit-bc-types';
import type { AccountMeta } from 'streembit-bc-types';

/**
 * Transfer operation for batch processing
 */
export interface TransferOp {
    from: string;
    to: string;
    amount: string;
    asset: AssetId;
}

// ============= Balance Operations =============

/**
 * Get account balance for a specific asset
 * @returns Balance as decimal string, "0" if no balance
 */
export async function getBalance(address: string, asset: AssetId): Promise<string> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    const key = NSkey.accountBalance(address, asset);
    const data = await Store.get(key);

    if (!data) return '0';

    const balance = decodeDeterministic(data);

    // Validate it's a valid decimal string
    try {
        const amt = dec(balance);
        // Balance can be zero or positive
        if (amt.lt('0')) {
            throw new Error(`Corrupted balance data for ${address}/${asset}: negative balance ${balance}`);
        }
    } catch (e) {
        // Invalid decimal format
        throw new Error(`Corrupted balance data for ${address}/${asset}: ${balance}`);
    }

    return balance;
}

/**
 * Set account balance for a specific asset
 * @param amount Must be a valid decimal string >= 0
 */
export async function setBalance(address: string, asset: AssetId, amount: string): Promise<void> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    // Validate amount (must be >= 0)
    const amt = dec(amount);
    if (amt.lt('0')) {
        throw new Error(`Balance cannot be negative: ${amount}`);
    }

    const key = NSkey.accountBalance(address, asset);

    // If balance is 0, delete the key to save space
    if (amt.eq('0')) {
        await Store.del(key);
    } else {
        const value = encodeDeterministic(amount);
        await Store.put(key, value);
    }
}

/**
 * Check if account has at least the specified balance
 */
export async function hasBalance(address: string, asset: AssetId, amount: string): Promise<boolean> {
    const balance = await getBalance(address, asset);
    return dec(balance).gte(amount);
}

// ============= Sequence Operations =============

/**
 * Get account sequence number (for replay protection)
 * @returns Current sequence number, 0 if account has no sequence yet
 */
export async function getSequence(address: string): Promise<number> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    const key = NSkey.accountSequence(address);
    const data = await Store.get(key);

    if (!data) return 0;

    const sequenceStr = new TextDecoder().decode(data).trim();
    const sequence = parseInt(sequenceStr, 10);

    if (!Number.isInteger(sequence) || sequence < 0) {
        throw new Error(`Corrupted sequence data for ${address}: ${sequenceStr}`);
    }

    return sequence;
}

/**
 * Set account sequence number
 * @param sequence Must be a non-negative integer
 */
export async function setSequence(address: string, sequence: number): Promise<void> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    if (!Number.isInteger(sequence) || sequence < 0) {
        throw new Error(`Invalid sequence: ${sequence}. Must be a non-negative integer`);
    }

    const key = NSkey.accountSequence(address);
    const value = new TextEncoder().encode(sequence.toString());

    await Store.put(key, value);

    logger.debug('Account sequence updated', { address, sequence });
}

/**
 * Increment account sequence number atomically
 * IMPORTANT: Only call this AFTER a transaction from this account has been successfully applied
 * Per spec: Increment by 1 AFTER a valid outgoing tx is applied
 * @returns The new sequence number after incrementing
 */
export async function incrementSequence(address: string): Promise<number> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    const currentSequence = await getSequence(address);
    const newSequence = currentSequence + 1;

    await setSequence(address, newSequence);

    logger.debug('Account sequence incremented', { address, oldSequence: currentSequence, newSequence });

    return newSequence;
}

/**
 * Verify transaction sequence matches current account sequence
 * Per spec: tx.sequence MUST equal state[from].sequence
 * @param address Account address
 * @param txSequence Sequence number from transaction
 * @returns true if sequence is valid (matches current stored sequence)
 */
export async function verifyNewSequence(address: string, txSequence: number): Promise<boolean> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    const currentSequence = await getSequence(address);

    //  Sequence for the NEW transaction must match current stored sequence + 1
    //  The rule is: the TX ceator MUST increase the current sequence by 1 for the new TX
    return txSequence === (currentSequence + 1);
}

// ============= Transfer Operations =============

/**
 * Transfer funds from one account to another
 * Atomic operation that debits sender and credits recipient
 */
export async function transfer(from: string, to: string, amount: string, asset: AssetId): Promise<void> {
    if (!validateAddress(from)) {
        throw new Error(`Invalid from address: ${from}`);
    }
    if (!validateAddress(to)) {
        throw new Error(`Invalid to address: ${to}`);
    }
    if (!validateAmount(amount)) {
        throw new Error(`Invalid amount: ${amount}`);
    }

    const amt = dec(amount);
    if (amt.lte('0')) {
        throw new Error('Transfer amount must be positive');
    }

    // Get current balances
    const fromBalance = dec(await getBalance(from, asset));
    const toBalance = dec(await getBalance(to, asset));

    // Check sufficient balance
    if (fromBalance.lt(amt)) {
        throw new Error(`Insufficient balance: ${fromBalance.toString()} < ${amount}`);
    }

    // Calculate new balances
    const newFromBalance = fromBalance.minus(amt);
    const newToBalance = toBalance.plus(amt);

    // Prepare batch operations
    const ops: BatchOp[] = [];

    // Update sender balance
    const fromKey = NSkey.accountBalance(from, asset);
    if (newFromBalance.eq('0')) {
        ops.push({ type: 'del', key: fromKey });
    } else {
        ops.push({
            type: 'put',
            key: fromKey,
            value: new TextEncoder().encode(newFromBalance.toString())
        });
    }

    // Update recipient balance
    const toKey = NSkey.accountBalance(to, asset);
    ops.push({
        type: 'put',
        key: toKey,
        value: new TextEncoder().encode(newToBalance.toString())
    });

    // Execute atomically
    await Store.batch(ops);

    logger.info('Transfer completed', { from, to, amount, asset });
}

/**
 * Credit an account (add to balance)
 */
export async function credit(address: string, amount: string, asset: AssetId): Promise<void> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }
    if (!validateAmount(amount)) {
        throw new Error(`Invalid amount: ${amount}`);
    }

    const amt = dec(amount);
    if (amt.lte('0')) {
        throw new Error('Credit amount must be positive');
    }

    const currentBalance = dec(await getBalance(address, asset));
    const newBalance = currentBalance.plus(amt);

    await setBalance(address, asset, newBalance.toString());

    logger.info('Account credited', { address, amount, asset, newBalance: newBalance.toString() });
}

/**
 * Debit an account (subtract from balance)
 */
export async function debit(address: string, amount: string, asset: AssetId): Promise<void> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }
    if (!validateAmount(amount)) {
        throw new Error(`Invalid amount: ${amount}`);
    }

    const amt = dec(amount);
    if (amt.lte('0')) {
        throw new Error('Debit amount must be positive');
    }

    const currentBalance = dec(await getBalance(address, asset));
    if (currentBalance.lt(amt)) {
        throw new Error(`Insufficient balance: ${currentBalance.toString()} < ${amount}`);
    }

    const newBalance = currentBalance.minus(amt);
    await setBalance(address, asset, newBalance.toString());

    logger.info('Account debited', { address, amount, asset, newBalance: newBalance.toString() });
}

// ============= Account Metadata =============

/**
 * Get account metadata
 */
export async function getAccountMeta(address: string): Promise<AccountMeta | null> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    const key = NSkey.accountMeta(address);
    const data = await Store.get(key);

    if (!data) return null;

    try {
        const json = new TextDecoder().decode(data);
        return JSON.parse(json) as AccountMeta;
    } catch (error) {
        logger.error('Failed to parse account metadata', { address, error });
        return null;
    }
}

/**
 * Set account metadata
 */
export async function setAccountMeta(address: string, meta: AccountMeta): Promise<void> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    const key = NSkey.accountMeta(address);
    const value = new TextEncoder().encode(JSON.stringify(meta));

    await Store.put(key, value);

    logger.info('Account metadata updated', { address, meta });
}

/**
 * Check if account exists (has metadata or any balance)
 */
export async function accountExists(address: string): Promise<boolean> {
    const meta = await getAccountMeta(address);
    if (meta) return true;

    // Check if account has a balance
    const sbrit = await getBalance(address, AssetId.SBRIT);

    return dec(sbrit).gt('0');
}

/**
 * Check if address is a contract
 */
export async function isContract(address: string): Promise<boolean> {
    const meta = await getAccountMeta(address);
    return meta?.type === 'contract';
}

// ============= Query Helpers =============

/**
 * Get all balances for an account
 * Note: This is inefficient without an index, suitable for CLI/debugging
 */
export async function getAllBalances(address: string): Promise<Map<string, string>> {
    if (!validateAddress(address)) {
        throw new Error(`Invalid address: ${address}`);
    }

    const balances = new Map<string, string>();

    // Check known assets (extend this list as needed)
    const assets: AssetId[] = [AssetId.SBRIT];

    for (const asset of assets) {
        const balance = await getBalance(address, asset);
        if (dec(balance).gt('0')) {
            balances.set(asset, balance);
        }
    }

    return balances;
}

/**
 * Get total value in a specific asset (for future use with exchange rates)
 */
export async function getTotalValue(address: string, targetAsset: AssetId): Promise<string> {
    const balances = await getAllBalances(address);

    // For now, just return the balance of the target asset
    // In the future, this would convert all assets to target asset using exchange rates
    return balances.get(targetAsset) || '0';
}
