/**
 * processMint - Handles MINT system transaction state changes
 * CRITICAL: Must be deterministic for replay
 */

import {
    MintTx, Transaction, TxType, NSkey, AssetId, MintRuleset, MintReward,
    ContractCallTransaction, ContractLocation, SYSTEM_MINT_ADDRESS
} from 'streembit-bc-types';
import { getBalance } from '../../core/account/Account';
import { dec, Dec } from '../../common/services/decimal';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { get, requireView } from '../../storage';
import { encodeDeterministic, decodeDeterministic, decodeDeterministicJSON, encodeDeterministicJSON } from 'streembit-bc-sdk';
import { getGenesisTimestamp, getMintedTotal, loadMintRecipients, verifyMintSchedule } from '../../core/mint/util';
import { Execute } from '../../core/contract/ContractEngine';
import { handleBalanceChanges } from './BatchOpHelper';

const ACCOUNTABLE_NODE_CONTRACT = 'accountable_node_v1';
const VALIDATOR_CONTRACT = 'validator_v1';
const CREDIT_REWARDS_METHOD = 'creditRewards';

interface RewardInput {
    address: string;
    amount: string;
}

interface RewardCredit {
    address: string;
    locked: string;
    payout: string;
}

/**
 * Route one reward bucket through its deposit-holding contract.
 * The contract locks each reward into the participant's deposit until the governance target is reached,
 * credits itself with the locked total and reports the payout remainder per participant.
 * Payouts are accumulated into the payouts map for the caller to credit.
 */
async function creditThroughContract(mintTx: MintTx, contractName: string, rewards: RewardInput[], payouts: Map<string, Dec>): Promise<void> {
    const addressData = await get(NSkey.contractByName(contractName));
    if (!addressData) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Contract ${contractName} not found for reward credit`, { contractName });
    }
    const contractAddress = decodeDeterministic(addressData);

    // System-originated contract call: sender is the system mint, type is the mint type.
    // No user transaction can carry this sender, the contract rejects any other caller.
    const callTx: ContractCallTransaction = {
        version: mintTx.version,
        chainId: mintTx.chainId,
        type: TxType.SBRIT_MINT,
        from: SYSTEM_MINT_ADDRESS,
        to: contractAddress,
        amount: '0',
        asset: AssetId.SBRIT,
        sequence: 0,
        timestamp: mintTx.timestamp,
        salt: mintTx.salt,
        signature: mintTx.signature,
        data: encodeDeterministicJSON({ rewards }, { asHex: true }),
        method: CREDIT_REWARDS_METHOD,
        codeHash: '',
        sandboxHash: '',
        cid: contractAddress,
        location: ContractLocation.FS
    };

    const execution = await Execute(callTx);
    if (!execution.success) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Reward credit failed at ${contractName}: ${execution.error}`, { contractName, error: execution.error });
    }

    const credits: RewardCredit[] = execution.result?.credits;
    if (!Array.isArray(credits) || credits.length !== rewards.length) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Reward credit at ${contractName} returned ${credits?.length ?? 0} credits for ${rewards.length} rewards`, { contractName });
    }

    // Defense in depth: every credit must account for exactly its reward
    for (let i = 0; i < rewards.length; i++) {
        const credit = credits[i];
        if (credit.address !== rewards[i].address || !dec(credit.locked).plus(credit.payout).eq(rewards[i].amount)) {
            throw new AppError(ErrorCode.ERR_INVALID_MINT, `Reward credit mismatch at ${contractName} for ${rewards[i].address}: locked ${credit.locked} + payout ${credit.payout} != ${rewards[i].amount}`, { contractName, address: rewards[i].address });
        }
        if (dec(credit.payout).gt('0')) {
            const current = payouts.get(credit.address) ?? dec('0');
            payouts.set(credit.address, current.plus(credit.payout));
        }
    }

    await requireView().applyOps(execution.ops);
    await handleBalanceChanges(execution.balanceChanges);

    logger.debug(`[MintStateBuilder] ${contractName} credited ${rewards.length} rewards, locked total ${execution.result?.totalLocked}`);
}

/** Scheduled mints are fee-free (spec): nothing is debited and nothing credited to the attester */
export async function processMint(tx: Transaction): Promise<void> {
    // Type guard with validation
    if (tx.type !== TxType.SBRIT_MINT) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Wrong processor called for transaction type: ${tx.type}`, { expected: TxType.SBRIT_MINT, actual: tx.type });
    }

    const mintTx = tx as MintTx;

    // 1. Verify epochId not already processed (anti-double-mint)
    const lastEpochData = await get(NSkey.mintLastProcessedEpoch());
    if (lastEpochData) {
        const lastEpoch = parseInt(decodeDeterministic(lastEpochData), 10);
        if (mintTx.epochId <= lastEpoch) {
            throw new AppError(ErrorCode.ERR_DOUBLE_MINT, `Epoch ${mintTx.epochId} already minted (last processed: ${lastEpoch})`, { epochId: mintTx.epochId, lastProcessed: lastEpoch });
        }
    }

    // 2. Verify allocations sum to issuedTotal (defense in depth)
    const totalAllocated = mintTx.allocations.reduce((sum, a) => sum.plus(a.amount), dec('0'));

    if (!totalAllocated.eq(mintTx.issuedTotal)) {
        throw new AppError(ErrorCode.ERR_INVALID_MINT, `Allocations sum mismatch: ${totalAllocated.toString()} != ${mintTx.issuedTotal}`, { totalAllocated: totalAllocated.toString(), issuedTotal: mintTx.issuedTotal });
    }

    // 3. Load mint rules to verify transaction used correct policy
    const rulesData = await get(NSkey.governanceMintRules(mintTx.policyVersion));
    if (!rulesData) {
        throw new AppError(ErrorCode.ERR_MINT_RULES_NOT_FOUND, `Mint rules version ${mintTx.policyVersion} not found`, { policyVersion: mintTx.policyVersion });
    }

    const rules = decodeDeterministicJSON<MintRuleset>(rulesData);

    // 3a. CRITICAL: Verify the mint against the published schedule and the ACTIVE participants (defense in depth, deterministic)
    // The slot (epochId) must have ended at the tx timestamp, the allocations must be exactly one per ACTIVE participant
    // with the exact piece of its role, issuedTotal must match and the mint must not take the minted total above the maximum supply
    const genesisTimestamp = await getGenesisTimestamp();
    const mintedTotal = await getMintedTotal();
    verifyMintSchedule(mintTx, rules, genesisTimestamp, await loadMintRecipients(), mintedTotal);

    // 4. Route creator and validator rewards through their deposit-holding contracts.
    //    While a deposit is below the governance target the contract locks most of the reward and pays out a small part; after that the reward is paid out in full.
    const payouts = new Map<string, Dec>();

    const creatorRewards: RewardInput[] = mintTx.allocations.filter(a => a.reason === MintReward.CREATOR).map(a => ({ address: a.address, amount: a.amount }));
    const validatorRewards: RewardInput[] = mintTx.allocations.filter(a => a.reason === MintReward.VALIDATOR).map(a => ({ address: a.address, amount: a.amount }));

    const view = requireView();

    if (creatorRewards.length > 0) {
        await creditThroughContract(mintTx, ACCOUNTABLE_NODE_CONTRACT, creatorRewards, payouts);
    }
    if (validatorRewards.length > 0) {
        await creditThroughContract(mintTx, VALIDATOR_CONTRACT, validatorRewards, payouts);
    }

    // 4a. Credit payouts, one write per address on the balance the view holds
    for (const [address, amount] of payouts) {
        const currentBalance = await getBalance(address, AssetId.SBRIT);
        const newBalance = dec(currentBalance).plus(amount);
        await view.put(NSkey.accountBalance(address, AssetId.SBRIT), encodeDeterministic(newBalance.toString()));
    }

    // 5. Mark epoch as processed
    await view.put(NSkey.mintLastProcessedEpoch(), encodeDeterministic(mintTx.epochId.toString()));

    // 5a. Count the SBRIT minted: issuance ends at the maximum supply
    await view.put(NSkey.mintTotalMinted(), encodeDeterministic(dec(mintedTotal).plus(mintTx.issuedTotal).toString()));

    // 6. DETERMINISTIC: Use transaction timestamp, NOT Date.now()
    await view.put(NSkey.mintLastProcessingTime(), encodeDeterministic(mintTx.timestamp.toString()));

    // Log summary AFTER state building (not during)
    logger.debug(`[MintStateBuilder] Minted ${mintTx.issuedTotal} SBRIT for slot ${mintTx.epochId} using policy v${mintTx.policyVersion} (${mintTx.allocations.length} recipients)`);
}
