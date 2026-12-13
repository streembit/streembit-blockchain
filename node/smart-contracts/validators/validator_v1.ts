/**
 * Validators Smart Contract v1
 *
 * Manages validator deposits, lifecycle, and slashing per whitepaper specification.
 *
 * Pattern:
 * - Event-driven sandbox architecture
 * - Named async exports as entrypoints
 * - Return { ops: BatchOp[], result } with storage mutations
 * - Governance via multi-sig verification
 * - Uses canonical NSkey namespace functions from streembit-bc-types
 * - Stores complete ValidatorData objects (not fragmented fields)
 *
 * Authorization:
 * - Governance-gated: Use treasury-style multisig verifier
 * - Validator-owned: Check deposit_from against tx.from for withdrawal/metadata changes
 *
 * Financial Logic:
 * - All transfers use sandbox account/math services
 * - Deterministic balances, prevent negative values
 */

import { storage, account, math, encoding, keys, address, transaction, registry, crypto, verifyANSignature } from '../sandbox';
import type {
    Transaction,
    BatchOp,
    ValidatorData,
    ValidatorStatus,
    ValidatorKeyChangeParams,
    ValidatorRewardAddressParams,
    ContractCallTransaction,
    ContractMethodResult,
    BalanceChange,
    GovernanceRuleset,
    BootstrapPolicy,
    SignerPublicKey
} from 'streembit-bc-types';
import { NSkey, SYSTEM_MINT_ADDRESS, TxType, MINT_DEPOSIT_FILL_PAYOUT_PERCENT } from 'streembit-bc-types';

// Suppress unused import warnings
void keys;

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Get timestamp from transaction
 */
function nowFromTx(tx: Transaction): number {
    return typeof tx?.timestamp === 'number' ? tx.timestamp : 0;
}


/**
 * Get governance policy parameters
 * minDeposit is the validator deposit target published in the governance rules (validator.minimumDepositSBRIT)
 */
async function getGovernancePolicy(): Promise<{
    minDeposit: string;
}> {
    const rulesData = await storage.get(NSkey.governanceRules());
    if (!rulesData) {
        throw new Error('Governance rules not published');
    }
    const ruleset: GovernanceRuleset = JSON.parse(rulesData.toString());
    const minDeposit = ruleset.validator?.minimumDepositSBRIT;
    if (typeof minDeposit !== 'string' || !minDeposit.trim()) {
        throw new Error('Validator deposit target (minimumDepositSBRIT) not published');
    }

    return {
        minDeposit
    };
}

async function getValidatorData(validatorId: string): Promise<ValidatorData | null> {
    const data = await storage.get(NSkey.validatorData( validatorId));
    if (!data) {
        return null;
    }
    return JSON.parse(data.toString());
}

async function isValidatorExist(validatorId: string): Promise<boolean> {
    const data = await getValidatorData(validatorId);
    return data !== null;
}

async function getValidatorList(): Promise<string[]> {
    const data = await storage.get(NSkey.validatorList());
    if (!data) {
        return [];
    }
    return JSON.parse(data.toString());
}

async function addToValidatorList(
    ops: BatchOp[],
    validatorId: string
): Promise<void> {
    const validators = await getValidatorList();

    if (!validators.includes(validatorId)) {
        validators.push(validatorId);
        const membersJson = await encoding.toJSON(validators);
        ops.push({
            type: 'put',
            key: NSkey.validatorList(),
            value: await encoding.encodeDeterministic(membersJson)
        });
    }
}

/**
 * Initialize the validator contract, once, signed by the Accountable Node: during the bootstrap a BOOTSTRAP_CALL by the
 * bootstrap policy's Accountable Node, after it an ordinary contract call by the ACTIVE Accountable Node.
 */
export async function initialize(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void params;
    try {
        await verifyANSignature(tx);

        const initialized = await storage.get(NSkey.contractState(cid, 'policy/initialized'));
        if (initialized) {
            throw new Error('Validator contract already initialized');
        }

        const ops: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.contractState(cid, 'policy/initialized'),
                value: await encoding.encodeDeterministic('true')
            }
        ];

        console.log('[Validator] Initialized');

        return {
            success: true,
            balanceChanges: [],
            ops,
            result: {}
        };
    }
    catch (err) {
        return {
            success: false,
            ops: [],
            balanceChanges: [],
            result: {},
            error: (err as Error).message
        };
    }
}

/**
 * Top up a registered validator's locked deposit
 * Only the deposit owner (deposit_from, the sender of register()) may top up. The status is unchanged.
 * Protocol rule: the validator deposit is a penalty bond with a governance target (validator.minimumDepositSBRIT).
 * Rewards stop locking at the target in creditRewards, and a top-up may not raise the locked deposit above it.
 *
 * params: {
 *   validatorId: string,
 *   amount: string
 * }
 */
export async function deposit(contractTx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {

        if (!params || !params.validatorId || typeof params.validatorId !== 'string') {
            throw new Error('validatorId is required');
        }

        const tx = contractTx as ContractCallTransaction;

        const amount = params.amount;
        if (!amount || typeof amount !== 'string') {
            throw new Error('amount required');
        }

        // Ensure positive amount
        if (await math.compare(amount, '0') <= 0) {
            throw new Error('Amount must be positive');
        }

        if (tx.asset !== 'SBRIT') {
            throw new Error(`Deposit must be in SBRIT, got: ${tx.asset}`);
        }

        // Registered validators only; register() creates the record without a deposit
        const validatorData = await getValidatorData(params.validatorId);
        if (!validatorData) {
            throw new Error(`Validator '${params.validatorId}' not registered`);
        }

        // Only the deposit owner may top up
        const depositFromData = await storage.get(NSkey.validatorDeposit(params.validatorId));
        if (!depositFromData) {
            throw new Error(`Validator '${params.validatorId}' has no deposit owner recorded`);
        }
        const depositFrom = depositFromData.toString();
        if (tx.from !== depositFrom) {
            throw new Error(`Only the deposit owner ${depositFrom} can top up validator '${params.validatorId}'`);
        }

        const policy = await getGovernancePolicy();

        // Check the deposit target: the locked deposit never exceeds it
        const newDeposit = await math.add(validatorData.deposit, amount);
        if ((await math.compare(newDeposit, policy.minDeposit)) > 0) {
            throw new Error(`Deposit top-up ${amount} would raise the locked deposit of validator '${params.validatorId}' to ${newDeposit}, above the ${policy.minDeposit} SBRIT target`);
        }

        // Read current balances
        const [contractBal, senderBal] = await Promise.all([
            account.getBalance(tx.to, tx.asset),
            account.getBalance(tx.from, tx.asset)
        ]);

        // Check sender has enough
        if (await math.compare(senderBal, amount) < 0) {
            throw new Error('Insufficient balance');
        }

        // Compute new balances
        const newContractBal = await math.add(contractBal, amount);
        const newSenderBal = await math.subtract(senderBal, amount);

        const balanceChanges: BalanceChange[] = [];
        const contractBalanceOp: BalanceChange = {
            address: tx.to,
            asset: tx.asset,
            oldBalance: contractBal,
            change: 'credit',
            amount: amount,
            newBalance: newContractBal
        };
        balanceChanges.push(contractBalanceOp);

        const senderBalanceOp: BalanceChange = {
            address: tx.from,
            asset: tx.asset,
            oldBalance: senderBal,
            change: 'debit',
            amount: amount,
            newBalance: newSenderBal
        };
        balanceChanges.push(senderBalanceOp);

        const ops: BatchOp[] = [];

        // Add the amount to the locked deposit; status and deposit owner are unchanged
        validatorData.deposit = newDeposit;

        const json = await encoding.toJSON(validatorData);

        ops.push({
            type: 'put',
            key: NSkey.validatorData(validatorData.vid),
            value: await encoding.encodeDeterministic(json)
        });

        console.log(`[Validator] ${params.validatorId} deposit topped up by ${amount} to ${newDeposit} from ${tx.from} at contract ${cid}`);

        return {
            success: true,
            ops,
            balanceChanges: balanceChanges,
            result: {}
        };
    }
    catch (err) {
        return {
            success: false,
            ops: [],
            balanceChanges: [],
            result: {},
            error: (err as Error).message
        };
    }
}


/**
 * Register as a validator without a deposit
 * params: {
 *   validatorId: string,
 *   signing_pubkey: the public key string of the signing key
 * }
 */
export async function register(contractTx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        if (!params || typeof params !== 'object') {
            throw new Error('Missing register parameters');
        }

        const { validatorId, signing_pubkey } = params;

        if (!validatorId || typeof validatorId !== 'string') {
            throw new Error('validatorId is required');
        }

        // Signing public key is required: attestations are verified against it
        if (!signing_pubkey || typeof signing_pubkey !== 'string') {
            throw new Error('signing_pubkey must be a public key string');
        }
        // The key as it is stored: the key object of the string; a string that is cut off or changed is refused
        const signingKey: SignerPublicKey = await crypto.publicKeyOfString(signing_pubkey);

        // Only the key's owner registers it: the sender (the deposit owner) is the signing key's address
        if (!(await address.ownsAddress(contractTx.from, signingKey))) {
            throw new Error(`signing_pubkey is not the sender's key`);
        }

        // During the bootstrap a validator registers only under the id the bootstrap policy gives its key
        if (contractTx.type === TxType.BOOTSTRAP_CALL) {
            const policyRaw = await storage.get(NSkey.bootstrapPolicy());
            const bootstrapPolicy: BootstrapPolicy | null = policyRaw ? JSON.parse(policyRaw.toString()) : null;
            const listed = bootstrapPolicy?.validators.find(v => v.validatorId === validatorId);
            // Keys are compared by their key strings: equal strings are the same key
            if (!listed || (await crypto.publicKeyString(listed.publicKey)) !== (await crypto.publicKeyString(signingKey))) {
                throw new Error(`Validator register error, '${validatorId}' is not the bootstrap policy id of the sender's key`);
            }
        }

        const exists = await isValidatorExist(validatorId);
        if (exists) {
            throw new Error(`Validator '${validatorId}' already registered`);
        }

        const tx = contractTx as ContractCallTransaction;

        const validatorData: ValidatorData = {
            vid: validatorId,
            publicKeys: [signingKey],
            status: 'APPROVAL_REQUESTED' as ValidatorStatus,
            deposit: '0',
            joinedAt: nowFromTx(tx)
        };

        const json = await encoding.toJSON(validatorData);

        const ops: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.validatorData(validatorData.vid),
                value: await encoding.encodeDeterministic(json)
            },
            // The deposit owner: the address the validator registered from
            {
                type: 'put',
                key: NSkey.validatorDeposit(validatorData.vid),
                value: await encoding.encodeDeterministic(tx.from)
            }
        ];

        console.log(`[Validator] ${validatorId} registered from ${tx.from} at contract ${cid}`);

        return {
            success: true,
            ops,
            balanceChanges: [],
            result: {}
        };
    }
    catch (err) {
        return {
            success: false,
            ops: [],
            balanceChanges: [],
            result: {},
            error: (err as Error).message
        };
    }
}

/**
 * Approve a registered validator (APPROVAL_REQUESTED to ACTIVE), signed by an Accountable Node.
 * During the bootstrap: a BOOTSTRAP_CALL by the bootstrap policy's Accountable Node, for a genesis validator the
 * bootstrap policy lists, registered with the policy's key for its id.
 * After the bootstrap: an ordinary contract call by an ACTIVE Accountable Node, for any registered applicant.
 */
export async function approve(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void cid;

    try {

        if (!params.validator_id) {
            throw new Error('validator_id is required');
        }

        const exists = await isValidatorExist(params.validator_id);
        if (!exists) {
            throw new Error(`Validator '${params.validator_id}' not found`);
        }

        // Signed by an Accountable Node: during the bootstrap the bootstrap policy's Accountable Node (a
        // BOOTSTRAP_CALL), after it an ACTIVE Accountable Node (an ordinary contract call)
        await verifyANSignature(tx);

        const validatorData: ValidatorData = await getValidatorData(params.validator_id) as ValidatorData;

        // During the bootstrap only the genesis validators the bootstrap policy lists, registered with the policy's key for their id
        if (tx.type === TxType.BOOTSTRAP_CALL) {
            const policyRaw = await storage.get(NSkey.bootstrapPolicy());
            const bootstrapPolicy: BootstrapPolicy | null = policyRaw ? JSON.parse(policyRaw.toString()) : null;
            const listed = bootstrapPolicy?.validators.find(v => v.validatorId === params.validator_id);
            if (!listed) {
                throw new Error(`Validator approve error, '${params.validator_id}' is not a bootstrap policy validator`);
            }
            // Keys are compared by their key strings: equal strings are the same key
            const registered = await Promise.all((Array.isArray(validatorData.publicKeys) ? validatorData.publicKeys : []).map(key => crypto.publicKeyString(key)));
            const listedKey = await crypto.publicKeyString(listed.publicKey);
            if (!registered.includes(listedKey)) {
                throw new Error(`Validator approve error, '${params.validator_id}' registered key ${registered.join(', ')} is not the bootstrap policy key ${listedKey}`);
            }
        }
        const status: ValidatorStatus = validatorData.status;

        if (status !== 'APPROVAL_REQUESTED') {
            throw new Error(`Validator approve error, '${params.validator_id}' not in APPROVAL_REQUESTED status, current status: ${status}`);
        }

        const policy = await getGovernancePolicy();
        if (!policy) {
            throw new Error(`Validator approve error, policy is missing`);
        }

        // The address the validator registered from: its first mint reward address
        const registeredFrom = await storage.get(NSkey.validatorDeposit(validatorData.vid));
        if (!registeredFrom) {
            throw new Error(`Validator approve error, '${params.validator_id}' has no registering address`);
        }

        // update the status to ACTIVE
        validatorData.status = 'ACTIVE';
        const validatorDataJson = await encoding.toJSON(validatorData);

        const ops: BatchOp[] = [
            // Update member status to ACTIVE
            {
                type: 'put',
                key: NSkey.validatorData(validatorData.vid),
                value: await encoding.encodeDeterministic(validatorDataJson)
            },
            // The mint reward address: the registering address until the validator sets another (setRewardAddress)
            {
                type: 'put',
                key: NSkey.mintRewardAddress(validatorData.vid),
                value: await encoding.encodeDeterministic(registeredFrom.toString())
            }
        ];

        await addToValidatorList(ops, params.validator_id);

        console.log(`[Validator smart-contract] approved validator ${params.validator_id}`);

        return {
            ops,
            success: true,
            balanceChanges: [],
            result: {}
        };
    }
    catch (err) {
        return {
            success: false,
            ops: [],
            balanceChanges: [],
            result: {},
            error: (err as Error).message
        };
    }
}

/**
 * Credit scheduled SBRIT mint rewards to validators (system mint only)
 *
 * Protocol rule: while the validator's locked deposit is below the governance target
 * (validator.minimumDepositSBRIT), 5% of each reward is paid out and 95% is locked into the deposit, up to
 * the target. Once the target is reached, rewards are paid out in full.
 * The locked part is credited to this contract's balance and added to the validator's deposit.
 * The payout part is reported back to the caller (the mint state builder) which credits the reward address.
 *
 * Invoked by the mint state transition with a contract call whose sender is SYSTEM_MINT_ADDRESS and
 * whose type is SBRIT_MINT. No user transaction can carry that sender.
 *
 * params: { rewards: Array<{ address: string, amount: string }> }   address = the validator's mint reward address
 * result: { credits: Array<{ address, validatorId, locked, payout }>, totalLocked }
 */
export async function creditRewards(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        // 1. Only the system mint may credit rewards
        if (tx.from !== SYSTEM_MINT_ADDRESS || tx.type !== TxType.SBRIT_MINT) {
            throw new Error('creditRewards can only be invoked by the system mint');
        }

        // 2. Validate parameters
        if (!params || !Array.isArray(params.rewards) || params.rewards.length === 0) {
            throw new Error('rewards must be a non-empty array');
        }

        // 3. Deposit target from the published governance rules
        const rulesData = await storage.get(NSkey.governanceRules());
        if (!rulesData) {
            throw new Error('Governance rules not published');
        }
        const ruleset: GovernanceRuleset = JSON.parse(rulesData.toString());
        const target = ruleset.validator?.minimumDepositSBRIT;
        if (typeof target !== 'string' || !target.trim()) {
            throw new Error('Validator deposit target (minimumDepositSBRIT) not published');
        }

        // 4. Active validators indexed by their mint reward address
        const validatorIds = await getValidatorList();
        const validatorsByAddress = new Map<string, ValidatorData>();
        const validatorsById = new Map<string, ValidatorData>();
        for (const validatorId of validatorIds) {
            const validatorData = await getValidatorData(validatorId);
            if (!validatorData || validatorData.status !== 'ACTIVE') {
                continue;
            }
            const rewardAddressData = await storage.get(NSkey.mintRewardAddress(validatorId));
            if (!rewardAddressData) {
                continue;
            }
            const rewardAddress = rewardAddressData.toString();
            validatorsById.set(validatorId, validatorData);
            if (!validatorsByAddress.has(rewardAddress)) {
                validatorsByAddress.set(rewardAddress, validatorData);
            }
        }

        // 5. Split every reward between the locked deposit and the payout
        const credits: Array<{ address: string; validatorId: string; locked: string; payout: string }> = [];
        const updatedValidatorIds = new Set<string>();
        let totalLocked = '0';

        for (const reward of params.rewards) {
            if (!reward || typeof reward.address !== 'string' || typeof reward.amount !== 'string') {
                throw new Error('Each reward requires an address and an amount');
            }
            if ((await math.compare(reward.amount, '0')) <= 0) {
                throw new Error(`Reward amount must be positive for ${reward.address}`);
            }

            const validatorData = validatorsByAddress.get(reward.address);
            if (!validatorData) {
                throw new Error(`Reward address ${reward.address} is not the reward address of an active validator`);
            }

            const shortfall = (await math.compare(validatorData.deposit, target)) >= 0 ? '0' : await math.subtract(target, validatorData.deposit);
            // While the deposit is below its target, MINT_DEPOSIT_FILL_PAYOUT_PERCENT of the reward is paid out and the rest is locked, up to the shortfall
            const reserved = (await math.compare(shortfall, '0')) > 0 ? await math.divide(await math.multiply(reward.amount, MINT_DEPOSIT_FILL_PAYOUT_PERCENT.toString()), '100') : '0';
            const lockable = await math.subtract(reward.amount, reserved);
            const locked = (await math.compare(lockable, shortfall)) <= 0 ? lockable : shortfall;
            const payout = await math.subtract(reward.amount, locked);

            if ((await math.compare(locked, '0')) > 0) {
                validatorData.deposit = await math.add(validatorData.deposit, locked);
                updatedValidatorIds.add(validatorData.vid);
                totalLocked = await math.add(totalLocked, locked);
            }

            credits.push({ address: reward.address, validatorId: validatorData.vid, locked, payout });
        }

        // 6. Persist updated validator records
        const ops: BatchOp[] = [];
        for (const validatorId of updatedValidatorIds) {
            const validatorData = validatorsById.get(validatorId) as ValidatorData;
            const json = await encoding.toJSON(validatorData);
            ops.push({
                type: 'put',
                key: NSkey.validatorData(validatorId),
                value: await encoding.encodeDeterministic(json)
            });
        }

        // 7. Credit the total locked amount to this contract (new supply, no debit)
        const balanceChanges: BalanceChange[] = [];
        if ((await math.compare(totalLocked, '0')) > 0) {
            const contractBalance = await account.getBalance(cid, tx.asset);
            balanceChanges.push({
                address: cid,
                asset: tx.asset,
                oldBalance: contractBalance,
                change: 'credit',
                amount: totalLocked,
                newBalance: await math.add(contractBalance, totalLocked)
            });
        }

        let totalPaidOut = '0';
        for (const credit of credits) {
            totalPaidOut = await math.add(totalPaidOut, credit.payout);
        }
        console.log(`[Validator] Rewards credited: ${params.rewards.length} reward(s), ${totalLocked} locked, ${totalPaidOut} paid out, ${updatedValidatorIds.size} deposit record(s) updated`);

        return {
            success: true,
            ops,
            balanceChanges,
            result: { credits, totalLocked }
        };
    }
    catch (err) {
        return {
            success: false,
            ops: [],
            balanceChanges: [],
            result: {},
            error: (err as Error).message
        };
    }
}


// ============= MINT REWARD ADDRESS =============

/**
 * Set the address a validator's mint reward is paid to. Sent from the address of a registered key of the validator
 * and signed by that key alone. Any valid address is accepted.
 *
 * params: { validatorId: string, rewardAddress: string }
 */
export async function setRewardAddress(tx: Transaction, params: ValidatorRewardAddressParams, cid: string): Promise<ContractMethodResult> {
    void cid;
    try {
        if (!params || typeof params !== 'object') {
            throw new Error('Missing reward address parameters');
        }
        const { validatorId, rewardAddress } = params;
        if (!validatorId || typeof validatorId !== 'string') {
            throw new Error('validatorId is required');
        }
        if (!rewardAddress || typeof rewardAddress !== 'string' || !(await address.isAddress(rewardAddress))) {
            throw new Error('rewardAddress must be a valid address');
        }

        const validatorData = await getValidatorData(validatorId);
        if (!validatorData) {
            throw new Error(`Validator '${validatorId}' not found`);
        }

        // Keys are compared by their key strings: equal strings are the same key
        const signerKeys = await Promise.all((tx.signature ?? []).map(sig => crypto.publicKeyString(sig)));
        const registeredSenderKey = await registry.validatorKeyOfAddress(validatorId, tx.from);
        const senderKey = registeredSenderKey ? await crypto.publicKeyString(registeredSenderKey) : null;
        if (!senderKey || signerKeys.length !== 1 || signerKeys[0] !== senderKey) {
            throw new Error(`The reward address must be set from the address of a registered key of validator ${validatorId} and signed by that key alone`);
        }
        await transaction.validateSignatures(tx);

        const ops: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.mintRewardAddress(validatorId),
                value: await encoding.encodeDeterministic(rewardAddress)
            }
        ];

        console.log('[Validator] Mint reward address set', { validatorId, rewardAddress, by: tx.from });

        return {
            success: true,
            ops,
            balanceChanges: [],
            result: { validatorId, rewardAddress }
        };
    }
    catch (err) {
        return {
            success: false,
            ops: [],
            balanceChanges: [],
            result: {},
            error: (err as Error).message
        };
    }
}


// ============= KEY CHANGE =============

/**
 * The authorisation of a key change of a validator: sent from the address of a registered key of the validator and
 * signed by that key, and co-signed by a registered key of an ACTIVE Accountable Node; no other signer. Every
 * signature is verified. The validator's key and the Accountable Node's key are the registry's answers.
 * Throws on failure.
 */
async function verifyKeyChange(tx: Transaction, validatorId: string): Promise<void> {
    // Keys are compared by their key strings: equal strings are the same key
    const signers = tx.signature ?? [];
    const signerKeys = await Promise.all(signers.map(sig => crypto.publicKeyString(sig)));
    if (new Set(signerKeys).size !== signerKeys.length) {
        throw new Error('The key change carries a duplicate signature');
    }

    const registeredSenderKey = await registry.validatorKeyOfAddress(validatorId, tx.from);
    const senderKey = registeredSenderKey ? await crypto.publicKeyString(registeredSenderKey) : null;
    if (!senderKey || !signerKeys.includes(senderKey)) {
        throw new Error(`The key change must be sent from the address of a registered key of validator ${validatorId} and signed by that key`);
    }

    let accountableNodeSignatures = 0;
    for (let i = 0; i < signerKeys.length; i++) {
        const key = signerKeys[i];
        if (key === senderKey) {
            continue;
        }
        if (!(await registry.isActiveAccountableNodeKey({ keysource: signers[i].keysource, publickey: signers[i].publickey, scheme: signers[i].scheme }))) {
            throw new Error(`Signer ${key} is not a registered key of an ACTIVE Accountable Node`);
        }
        accountableNodeSignatures += 1;
    }
    if (accountableNodeSignatures < 1) {
        throw new Error('The key change needs the signature of an ACTIVE Accountable Node');
    }

    await transaction.validateSignatures(tx);
}

/**
 * Add (add = true) or remove a registered public key of a validator, under verifyKeyChange. When the removed key's
 * address is the validator's deposit owner (the validatorDeposit cell), that cell moves to the address of the first
 * remaining key. The mint reward address is not touched: the validator sets it with setRewardAddress.
 */
async function changeKey(tx: Transaction, params: ValidatorKeyChangeParams, add: boolean): Promise<ContractMethodResult> {
    try {
        if (!params || typeof params !== 'object') {
            throw new Error('Missing key change parameters');
        }
        const { validatorId, publicKey } = params;
        if (!validatorId || typeof validatorId !== 'string') {
            throw new Error('validatorId is required');
        }
        if (!publicKey || typeof publicKey !== 'string') {
            throw new Error('publicKey must be a public key string');
        }
        // The key as it is stored: the key object of the string; a string that is cut off or changed is refused.
        // Its key string, written anew from the key, serves the comparisons and the messages.
        const newKey: SignerPublicKey = await crypto.publicKeyOfString(publicKey);
        const key = await crypto.publicKeyString(newKey);

        const validatorData = await getValidatorData(validatorId);
        if (!validatorData) {
            throw new Error(`Validator '${validatorId}' not found`);
        }

        await verifyKeyChange(tx, validatorId);

        const ops: BatchOp[] = [];
        const registeredKeys: SignerPublicKey[] = Array.isArray(validatorData.publicKeys) ? validatorData.publicKeys : [];
        const registered = await Promise.all(registeredKeys.map(registeredKey => crypto.publicKeyString(registeredKey)));
        if (add) {
            if (registered.includes(key)) {
                throw new Error(`Key ${key} is already a registered key of validator '${validatorId}'`);
            }
            validatorData.publicKeys = [...registeredKeys, newKey];
        } else {
            if (!registered.includes(key)) {
                throw new Error(`Key ${key} is not a registered key of validator '${validatorId}'`);
            }
            if (registered.length === 1) {
                throw new Error(`Key ${key} is the last registered key of validator '${validatorId}': a validator without a key could never attest again`);
            }
            validatorData.publicKeys = registeredKeys.filter((_, index) => registered[index] !== key);

            // The deposit owner follows the keys: when it was the removed key's address, it becomes the first remaining key's
            const depositFromData = await storage.get(NSkey.validatorDeposit(validatorId));
            if (depositFromData && depositFromData.toString() === await address.ofPublicKey(newKey)) {
                ops.push({
                    type: 'put',
                    key: NSkey.validatorDeposit(validatorId),
                    value: await encoding.encodeDeterministic(await address.ofPublicKey(validatorData.publicKeys[0]))
                });
            }
        }

        const json = await encoding.toJSON(validatorData);
        ops.push({
            type: 'put',
            key: NSkey.validatorData(validatorId),
            value: await encoding.encodeDeterministic(json)
        });

        console.log(`[Validator] Key ${add ? 'added' : 'removed'}`, { validatorId, publicKey: key, by: tx.from });

        return {
            success: true,
            ops,
            balanceChanges: [],
            result: { validatorId, publicKeys: validatorData.publicKeys }
        };
    }
    catch (err) {
        return {
            success: false,
            ops: [],
            balanceChanges: [],
            result: {},
            error: (err as Error).message
        };
    }
}

/**
 * Register one more public key of a validator. Sent from the address of a registered key of the validator, signed
 * by that key and co-signed by an ACTIVE Accountable Node.
 *
 * params: { validatorId: string, publicKey: the public key string }
 */
export async function addKey(tx: Transaction, params: ValidatorKeyChangeParams, cid: string): Promise<ContractMethodResult> {
    void cid;
    return changeKey(tx, params, true);
}

/**
 * Remove a registered public key of a validator, under the same authorisation as addKey. The last registered key
 * cannot be removed.
 *
 * params: { validatorId: string, publicKey: the public key string }
 */
export async function removeKey(tx: Transaction, params: ValidatorKeyChangeParams, cid: string): Promise<ContractMethodResult> {
    void cid;
    return changeKey(tx, params, false);
}
