/**
 * SBRIT mint schedule utility
 *
 * Single source of the slot arithmetic, the allocation rule and the recipient set used by the mint
 * scheduler, the mint transaction creator, the mint transaction validator and the mint state builder.
 *
 * The published mint rules (governance_v1.publishMintRules) carry one constant schedule: consecutive
 * slots of `intervalMilliSeconds` counted from the chain origin, which is the genesis timestamp
 * stored in chain state, with `amountPerInterval` scheduled for each slot. Slots are numbered from 1
 * and are mintable once they have ended. The mint transaction's epochId is the slot number.
 *
 * Allocation of one slot: each ACTIVE Accountable Node receives `accountableNodeShare` percent of the
 * scheduled amount; each ACTIVE validator receives `validatorShare` percent, or an equal part of the
 * remainder after the Accountable Node allocations when that is less. What is not allocated is not minted.
 *
 * An Accountable Node names its reward address in the mint: any address of one of its registered keys
 * (publicKeys). A validator is paid at its deposit_from address.
 *
 * Issuance ends at MINT_MAX_SUPPLY: the SBRIT minted is counted in chain state (NSkey.mintTotalMinted) and a mint
 * that would take the total above the maximum is not issued. There is no end date.
 */

import { MintRuleset, MintTx, MintReward, NSkey, MINT_MAX_SUPPLY } from 'streembit-bc-types';
import { get } from '../../storage';
import { decodeDeterministic, createUserAddress } from 'streembit-bc-sdk';
import { readActiveAccountableNodes, readActiveValidators } from '../../common/services/registry';
import { dec } from '../../common/services/decimal';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';

/**
 * SBRIT amount precision used for reward pieces. Two decimals below the 8 of an SBRIT amount, so that the
 * percentage paid out while a deposit fills (creditRewards of the deposit contracts) is itself a valid amount.
 */
export const MINT_AMOUNT_DECIMALS = 6;

export interface MintSlot {
    slot: number;           // slot number, 1-based
    startOffset: number;    // slot start, ms from genesis
    endOffset: number;      // slot end, ms from genesis; the slot is mintable at or after this offset
}

export interface MintRecipient {
    id: string;             // Accountable Node ID or validator ID
    address: string;        // reward address
}

export interface MintNodeRecipient {
    id: string;             // Accountable Node ID
    address: string;        // deposit.depositFrom, the address the node registered from
    addresses: string[];    // the addresses of the node's registered keys: a reward to any one of them is the node's
}

export interface MintRecipients {
    accountableNodes: MintNodeRecipient[];
    validators: MintRecipient[];
}

export interface MintDistribution {
    accountableNodePiece: string;   // amount per Accountable Node allocation
    accountableNodeTotal: string;
    validatorPiece: string;         // amount per validator allocation
    validatorTotal: string;
    issuedTotal: string;            // accountableNodeTotal + validatorTotal
}

/**
 * Chain origin: the genesis timestamp in chain state, written from the policy file
 */
export async function getGenesisTimestamp(): Promise<number> {
    const raw = await get(NSkey.genesisTimestamp());
    if (!raw) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, 'Genesis timestamp not found in chain state');
    }
    const timestamp = parseInt(decodeDeterministic(raw), 10);
    if (!Number.isInteger(timestamp) || timestamp <= 0) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Invalid genesis timestamp in chain state: ${timestamp}`);
    }
    return timestamp;
}

/**
 * Number of the latest slot that has ended at the given offset from genesis. 0 when no slot has ended yet.
 */
export function getLatestEndedSlot(rules: MintRuleset, offset: number): number {
    const interval = getInterval(rules);
    if (!Number.isInteger(offset) || offset < 0) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint offset must be a non-negative integer, got ${offset}`);
    }
    return Math.floor(offset / interval);
}

/**
 * Resolve a slot number to its time window
 */
export function getMintSlot(rules: MintRuleset, slot: number): MintSlot {
    const interval = getInterval(rules);
    if (!Number.isInteger(slot) || slot < 1) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint slot must be a positive integer, got ${slot}`);
    }
    return { slot, startOffset: (slot - 1) * interval, endOffset: slot * interval };
}

/**
 * Total SBRIT minted on the chain, from chain state. '0' before the first mint.
 */
export async function getMintedTotal(): Promise<string> {
    const raw = await get(NSkey.mintTotalMinted());
    return raw ? decodeDeterministic(raw) : '0';
}

/**
 * A mint of issuedTotal on top of mintedTotal would take the total above the maximum supply
 */
export function exceedsMaxSupply(mintedTotal: string, issuedTotal: string): boolean {
    return dec(mintedTotal).plus(issuedTotal).gt(MINT_MAX_SUPPLY);
}

/**
 * Deterministic reward distribution of one slot.
 * Each Accountable Node receives accountableNodeShare percent of the scheduled amount. Each validator receives
 * validatorShare percent, or an equal part of the remainder when that is less. Each piece is truncated to
 * MINT_AMOUNT_DECIMALS. What is not allocated is not issued.
 */
export function computeMintDistribution(rules: MintRuleset, accountableNodeCount: number, validatorCount: number): MintDistribution {
    if (!Number.isInteger(accountableNodeCount) || accountableNodeCount < 0 || !Number.isInteger(validatorCount) || validatorCount < 0) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Recipient counts must be non-negative integers, got Accountable Nodes ${accountableNodeCount}, validators ${validatorCount}`);
    }
    if (!Number.isInteger(rules.accountableNodeShare) || rules.accountableNodeShare < 0 || !Number.isInteger(rules.validatorShare) || rules.validatorShare < 0) {
        throw new AppError(ErrorCode.ERR_MINT_RULES_NOT_FOUND, `Mint rules carry invalid shares: accountableNodeShare ${rules.accountableNodeShare}, validatorShare ${rules.validatorShare}`);
    }

    const amount = dec(rules.amountPerInterval);

    const accountableNodePiece = accountableNodeCount > 0 ? amount.mul(rules.accountableNodeShare.toString()).div('100').truncate(MINT_AMOUNT_DECIMALS) : dec('0');
    const accountableNodeTotal = accountableNodePiece.mul(accountableNodeCount.toString());
    if (accountableNodeTotal.gt(amount)) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Accountable Node allocations ${accountableNodeTotal.toString()} exceed the scheduled amount ${amount.toString()}`, { accountableNodeCount, accountableNodeShare: rules.accountableNodeShare });
    }

    let validatorPiece = dec('0');
    if (validatorCount > 0) {
        const fullPiece = amount.mul(rules.validatorShare.toString()).div('100');
        const equalPart = amount.minus(accountableNodeTotal).div(validatorCount.toString());
        validatorPiece = (fullPiece.lte(equalPart) ? fullPiece : equalPart).truncate(MINT_AMOUNT_DECIMALS);
    }
    const validatorTotal = validatorPiece.mul(validatorCount.toString());

    return {
        accountableNodePiece: accountableNodePiece.toString(),
        accountableNodeTotal: accountableNodeTotal.toString(),
        validatorPiece: validatorPiece.toString(),
        validatorTotal: validatorTotal.toString(),
        issuedTotal: accountableNodeTotal.plus(validatorTotal).toString()
    };
}

/**
 * The participants a mint pays, read from chain state: every ACTIVE Accountable Node with the addresses of its
 * registered keys, and every ACTIVE validator with its reward address. Used to create a mint and to verify one,
 * so both sides derive the same set.
 */
export async function loadMintRecipients(): Promise<MintRecipients> {
    // Only ACTIVE nodes earn rewards; the reward address is one of the addresses of the node's registered keys
    const accountableNodes: MintNodeRecipient[] = [];
    for (const node of await readActiveAccountableNodes()) {
        if (node.deposit?.depositFrom) {
            const addresses = (Array.isArray(node.publicKeys) ? node.publicKeys : []).map(key => createUserAddress(key));
            accountableNodes.push({ id: node.nodeId, address: node.deposit.depositFrom, addresses });
        }
    }

    // Only ACTIVE validators earn rewards. The validator contract rejects any other status,
    // and one rejected address would fail the whole mint
    const validators: MintRecipient[] = [];
    for (const validator of await readActiveValidators()) {
        // The reward address is the validator's deposit_from address
        const depositFromData = await get(NSkey.validatorDeposit(validator.id));
        if (!depositFromData) {
            logger.warn('[Mint] Validator deposit_from not found', { validatorId: validator.id });
            continue;
        }
        const address = decodeDeterministic(depositFromData);
        if (address) {
            validators.push({ id: validator.id, address });
        }
    }

    return { accountableNodes, validators };
}

/**
 * Consensus check of a mint transaction against the published schedule and the recipients in chain state.
 * Used by the mint transaction validator and the mint state builder. Throws AppError on violation.
 *
 * Checks: the slot (epochId) has ended at the transaction timestamp, the allocations are exactly one per ACTIVE
 * participant with the exact piece of its role, issuedTotal equals the distribution total, and the mint does not
 * take the minted total (mintedTotal, from chain state) above the maximum supply. An Accountable Node's allocation goes to an address of one of its registered
 * keys; a validator's to its reward address.
 */
export function verifyMintSchedule(tx: MintTx, rules: MintRuleset, genesisTimestamp: number, recipients: MintRecipients, mintedTotal: string): MintSlot {
    const offset = tx.timestamp - genesisTimestamp;
    if (offset < 0) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint timestamp ${tx.timestamp} precedes the genesis timestamp ${genesisTimestamp}`, { timestamp: tx.timestamp, genesisTimestamp });
    }

    const latestEnded = getLatestEndedSlot(rules, offset);
    if (tx.epochId > latestEnded) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint slot ${tx.epochId} has not ended at timestamp ${tx.timestamp} (latest ended slot: ${latestEnded})`, { epochId: tx.epochId, latestEnded, timestamp: tx.timestamp });
    }

    const slot = getMintSlot(rules, tx.epochId);

    const expected = computeMintDistribution(rules, recipients.accountableNodes.length, recipients.validators.length);

    // The Accountable Nodes still owed their allocation, and the validator allocations still owed, counted per
    // address; a role whose piece is zero is owed nothing
    const unpaidNodes: MintNodeRecipient[] = dec(expected.accountableNodePiece).gt('0') ? [...recipients.accountableNodes] : [];
    const owed = new Map<string, number>();
    if (dec(expected.validatorPiece).gt('0')) {
        for (const recipient of recipients.validators) {
            owed.set(recipient.address, (owed.get(recipient.address) ?? 0) + 1);
        }
    }

    for (const allocation of tx.allocations) {
        if (allocation.reason === MintReward.CREATOR) {
            // The node names its reward address: any address of one of its registered keys
            const index = unpaidNodes.findIndex(node => node.addresses.includes(allocation.address));
            if (index === -1) {
                throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint allocation to ${allocation.address} (${allocation.reason}) is not owed: the address belongs to no registered key of an ACTIVE Accountable Node or the node is paid more than once`, { address: allocation.address, reason: allocation.reason });
            }
            if (!dec(allocation.amount).eq(expected.accountableNodePiece)) {
                throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint allocation ${allocation.amount} to ${allocation.address} (${allocation.reason}) does not match the piece ${expected.accountableNodePiece}`, { actual: allocation.amount, expected: expected.accountableNodePiece, reason: allocation.reason });
            }
            unpaidNodes.splice(index, 1);
            continue;
        }

        const remaining = owed.get(allocation.address) ?? 0;
        if (remaining < 1) {
            throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint allocation to ${allocation.address} (${allocation.reason}) is not owed: the address is not an ACTIVE participant of that role or is paid more than once`, { address: allocation.address, reason: allocation.reason });
        }
        if (!dec(allocation.amount).eq(expected.validatorPiece)) {
            throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint allocation ${allocation.amount} to ${allocation.address} (${allocation.reason}) does not match the piece ${expected.validatorPiece}`, { actual: allocation.amount, expected: expected.validatorPiece, reason: allocation.reason });
        }
        owed.set(allocation.address, remaining - 1);
    }

    if (unpaidNodes.length > 0) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint is missing ${unpaidNodes.length} allocation(s) for Accountable Node(s) ${unpaidNodes.map(node => node.id).join(', ')}: every ACTIVE participant must be paid`, { nodes: unpaidNodes.map(node => node.id) });
    }
    for (const [address, remaining] of owed) {
        if (remaining > 0) {
            throw new AppError(ErrorCode.ERR_INVALID_MINT, `Mint is missing ${remaining} allocation(s) for ${MintReward.VALIDATOR}|${address}: every ACTIVE participant must be paid`, { address, remaining });
        }
    }

    if (!dec(tx.issuedTotal).eq(expected.issuedTotal)) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Issued total ${tx.issuedTotal} does not match the distribution total ${expected.issuedTotal}`, { actual: tx.issuedTotal, expected: expected.issuedTotal });
    }

    if (exceedsMaxSupply(mintedTotal, tx.issuedTotal)) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `SBRIT issuance has ended: the mint of ${tx.issuedTotal} would take the minted total ${mintedTotal} above the maximum supply ${MINT_MAX_SUPPLY}`, { epochId: tx.epochId, issuedTotal: tx.issuedTotal, mintedTotal });
    }

    return slot;
}

// ============= internal helpers =============

function getInterval(rules: MintRuleset): number {
    if (!rules || !Number.isInteger(rules.intervalMilliSeconds) || rules.intervalMilliSeconds <= 0) {
        throw new AppError(ErrorCode.ERR_MINT_RULES_NOT_FOUND, 'Mint rules do not contain a positive intervalMilliSeconds');
    }
    return rules.intervalMilliSeconds;
}
