/**
 * Accountable Node Smart Contract v1
 *
 * Manages accountable node lifecycle with proper namespace storage:
 * - /accountable/<nodeId>/deposit_from (authorization)
 * - /accountable/<nodeId>/data (AccountableNode JSON blob)
 *
 * Event-driven sandbox architecture.
 */

import { storage, transaction, account, math, encoding, address, registry, crypto, verifyANSignature } from '../sandbox';
import type {
    Transaction,
    BatchOp,
    GovernanceRuleset,
    AccountableNodeData,
    AccountableNodeApprovalParams,
    AccountableNodeRegisterParams,
    AccountableNodeDepositParams,
    AccountableNodeKeyChangeParams,
    AccountableNodeRewardAddressParams,
    AccountableNodeApprovalResult,
    AccountableNodeDisclosure,
    AccountableNodeVerification,
    BalanceChange,
    ContractMethodResult,
    BootstrapPolicy,
    BootstrapCompletion,
    ValidatorData,
    SignerPublicKey
} from 'streembit-bc-types';
import { NSkey, AccountableNodeStatus, SYSTEM_MINT_ADDRESS, TxType, MINT_DEPOSIT_FILL_PAYOUT_PERCENT } from 'streembit-bc-types';


// ============= HELPER FUNCTIONS =============

/**
 * Load and validate against published governance rules
 * NO officer signature validation in Phase 1
 */
async function enforceGovernanceRules(
    disclosure: AccountableNodeDisclosure,
    verifications: AccountableNodeVerification[],
    depositAmount?: string
): Promise<void> {
    // Load published governance rules
    const rulesData = await storage.get(NSkey.governanceRules());
    if (!rulesData) {
        throw new Error('Governance rules not published');
    }

    const ruleset: GovernanceRuleset = JSON.parse(rulesData.toString());
    const rules = ruleset.accountableNode;

    // 1. Jurisdiction whitelist validation
    if (!rules.jurisdictionWhitelist.includes(disclosure.jurisdiction)) {
        throw new Error(`Jurisdiction '${disclosure.jurisdiction}' not in whitelist: ${rules.jurisdictionWhitelist.join(', ')}`);
    }

    // 2. Minimum asset requirement
    const comparison = await math.compare(disclosure.assetsUSD, rules.minimumAssetUSD);
    if (comparison < 0) {
        throw new Error(`Asset value ${disclosure.assetsUSD} USD below minimum ${rules.minimumAssetUSD} USD`);
    }

    // 3. Required disclosures validation - check all fields exist
    const providedFields = Object.keys(disclosure);
    const missingFields = rules.requiredDisclosures.filter(field => !providedFields.includes(field));
    if (missingFields.length > 0) {
        throw new Error(`Missing required disclosures: ${missingFields.join(', ')}`);
    }

    // 4. Verification methods validation
    if (!verifications || verifications.length === 0) {
        throw new Error('At least one verification method required');
    }

    const verificationMethods = verifications.map(v => v.method);
    const invalidMethods = verificationMethods.filter(m => !rules.verificationMethods.includes(m));
    if (invalidMethods.length > 0) {
        throw new Error(`Invalid verification methods: ${invalidMethods.join(', ')}`);
    }

    // 5. Deposit requirement validation - only when a deposit is submitted with the application
    const minDeposit = rules.depositRequirement.baseAmount;
    if (depositAmount !== undefined) {
        const depositComparison = await math.compare(depositAmount, minDeposit);
        if (depositComparison < 0) {
            throw new Error(`Deposit ${depositAmount} SBRIT below minimum ${minDeposit} SBRIT`);
        }
    }

    console.log('[AccountableNode] Governance rules validation passed');
}

/**
 * The public keys of an application: a non-empty array of public key strings, one of which owns the sender
 * address. Returned as they are stored: the key object of each string. Throws on failure, also for a string that
 * is cut off or changed.
 */
async function applicationPublicKeys(tx: Transaction, publicKeys: string[]): Promise<SignerPublicKey[]> {
    if (!Array.isArray(publicKeys) || publicKeys.length === 0) {
        throw new Error('publicKeys must be a non-empty array');
    }

    const keys: SignerPublicKey[] = [];
    for (const key of publicKeys) {
        if (!key || typeof key !== 'string') {
            throw new Error('Every publicKeys entry must be a public key string');
        }
        keys.push(await crypto.publicKeyOfString(key));
    }

    let ownsSender = false;
    for (const key of keys) {
        if (await address.ownsAddress(tx.from, key)) {
            ownsSender = true;
            break;
        }
    }
    if (!ownsSender) {
        throw new Error(`publicKeys must include the sender's key`);
    }

    return keys;
}

/**
 * Deposit top-up for a registered node in APPLICATION_PENDING or ACTIVE status
 * Only the deposit owner (deposit.depositFrom) may top up. Status and application data are unchanged.
 * Protocol rule (Phase 1): the locked deposit never exceeds the governance target
 * (depositRequirement.baseAmount, the ADR). Rewards stop locking at the same target in creditRewards.
 */
async function topUpDeposit(tx: Transaction, cid: string, node: AccountableNodeData, amount: string): Promise<ContractMethodResult> {
    if (node.status !== AccountableNodeStatus.APPLICATION_PENDING && node.status !== AccountableNodeStatus.ACTIVE) {
        throw new Error(`Node ${node.nodeId} status is ${node.status}, deposit top-up allowed only for ${AccountableNodeStatus.APPLICATION_PENDING} or ${AccountableNodeStatus.ACTIVE} nodes`);
    }

    if (tx.from !== node.deposit.depositFrom) {
        throw new Error(`Only the deposit owner ${node.deposit.depositFrom} can top up node ${node.nodeId}`);
    }

    // Deposit target from the published governance rules
    const rulesData = await storage.get(NSkey.governanceRules());
    if (!rulesData) {
        throw new Error('Governance rules not published');
    }
    const ruleset: GovernanceRuleset = JSON.parse(rulesData.toString());
    const target = ruleset.accountableNode?.depositRequirement?.baseAmount;
    if (typeof target !== 'string' || !target.trim()) {
        throw new Error('Accountable node deposit target (baseAmount) not published');
    }

    const newDeposit = await math.add(node.deposit.amount, amount);
    if ((await math.compare(newDeposit, target)) > 0) {
        throw new Error(`Deposit top-up ${amount} would raise the locked deposit of node ${node.nodeId} to ${newDeposit}, above the ${target} SBRIT target`);
    }

    // Balances: debit the owner, credit the contract
    const [callerBalance, contractBalance] = await Promise.all([
        account.getBalance(tx.from, tx.asset),
        account.getBalance(cid, tx.asset)
    ]);

    if ((await math.compare(callerBalance, amount)) < 0) {
        throw new Error(`Insufficient SBRIT balance: ${callerBalance} < ${amount}`);
    }

    const balanceChanges: BalanceChange[] = [
        {
            address: tx.from,
            asset: tx.asset,
            oldBalance: callerBalance,
            change: 'debit',
            amount,
            newBalance: await math.subtract(callerBalance, amount)
        },
        {
            address: cid,
            asset: tx.asset,
            oldBalance: contractBalance,
            change: 'credit',
            amount,
            newBalance: await math.add(contractBalance, amount)
        }
    ];

    node.deposit.amount = newDeposit;
    if (!node.metadata) {
        node.metadata = { contractVersion: 'accountable-node-v1', lastUpdatedAt: tx.timestamp, lastUpdatedBy: tx.from };
    } else {
        node.metadata.lastUpdatedAt = tx.timestamp;
        node.metadata.lastUpdatedBy = tx.from;
    }

    const serializedNode = await encoding.toJSON(node);
    const ops: BatchOp[] = [
        {
            type: 'put',
            key: NSkey.accountableNodeData(node.nodeId),
            value: await encoding.encodeDeterministic(serializedNode)
        }
    ];

    console.log('[AccountableNode] Deposit topped up', { nodeId: node.nodeId, amount, newDeposit, from: tx.from });

    return {
        success: true,
        ops,
        balanceChanges,
        result: {}
    };
}


// ============= CONTRACT METHODS =============

/**
 * Initialize the Accountable Node contract, once, signed by the Accountable Node: during the bootstrap a BOOTSTRAP_CALL by the
 * bootstrap policy's Accountable Node, after it an ordinary contract call by the ACTIVE Accountable Node.
 */
export async function initialize(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void params;
    try {
        await verifyANSignature(tx);

        const initialized = await storage.get(NSkey.contractState(cid, 'policy/initialized'));
        if (initialized) {
            throw new Error('Accountable Node contract already initialized');
        }

        const ops: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.contractState(cid, 'policy/initialized'),
                value: await encoding.encodeDeterministic('true')
            }
        ];

        console.log('[AccountableNode] Initialized');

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
 * Lock SBRIT as an accountable node deposit
 * NO multi-signature required - this is user submission
 * NO officer signature validation in Phase 1
 *
 * Two cases:
 * - New nodeId: application with deposit. Application data is required, the governance baseAmount
 *   minimum applies, the amount is locked and the record is stored as APPLICATION_PENDING.
 * - Registered nodeId (APPLICATION_PENDING or ACTIVE): deposit top-up, see topUpDeposit().
 */
export async function deposit(tx: Transaction, params: AccountableNodeDepositParams, cid: string): Promise<ContractMethodResult> {
    try {
        // Parse and validate input parameters
        if (!params || typeof params !== 'object') {
            throw new Error('Missing deposit parameters');
        }

        const {
            nodeId,
            publicKeys,
            disclosure,
            verifications,
            amount
        } = params;

        // 1. Validate required fields
        if (!nodeId || typeof nodeId !== 'string') {
            throw new Error('nodeId required');
        }

        if (!amount || typeof amount !== 'string') {
            throw new Error('amount required');
        }

        // 2. SECURITY: Verify transaction asset is SBRIT
        if (tx.asset !== 'SBRIT') {
            throw new Error(`Deposit must be in SBRIT, got: ${tx.asset}`);
        }

        // 3. Validate amount is positive (follows treasury pattern)
        const amountCompare = await math.compare(amount, '0');
        if (amountCompare <= 0) {
            throw new Error('Amount must be positive');
        }

        const depositAmount = amount; // Use params.amount (follows treasury pattern)

        // 4. Registered node: deposit top-up
        const existingNode = await storage.get(NSkey.accountableNodeData(nodeId));
        if (existingNode) {
            const node: AccountableNodeData = JSON.parse(existingNode.toString());
            return await topUpDeposit(tx, cid, node, depositAmount);
        }

        // 5. New node: application data required, governance rules enforced including the baseAmount minimum
        if (!disclosure || typeof disclosure !== 'object') {
            throw new Error('disclosure required');
        }
        if (!Array.isArray(verifications) || verifications.length === 0) {
            throw new Error('verifications must be a non-empty array');
        }
        // An application carries the node's public keys; a deposit without them is refused as an empty array is
        const keys = await applicationPublicKeys(tx, publicKeys ?? []);

        await enforceGovernanceRules(
            disclosure,
            verifications,
            depositAmount
        );

        // 6. Get BOTH current balances (load contract balance!)
        const [callerBalance, contractBalance] = await Promise.all([
            account.getBalance(tx.from, tx.asset),
            account.getBalance(cid, tx.asset)
        ]);

        // 7. Verify caller has sufficient SBRIT balance
        const balanceComparison = await math.compare(callerBalance, depositAmount);
        if (balanceComparison < 0) {
            throw new Error(`Insufficient SBRIT balance: ${callerBalance} < ${depositAmount}`);
        }

        const balanceChanges: BalanceChange[] = [];

        // 8. Calculate NEW balances
        const newCallerBalance = await math.subtract(callerBalance, depositAmount);
        const newContractBalance = await math.add(contractBalance, depositAmount);

        const callerBalanceOp: BalanceChange = {
            address: tx.from,
            asset: tx.asset,
            oldBalance: callerBalance,
            change: 'debit',
            amount: depositAmount,
            newBalance: newCallerBalance
        };
        balanceChanges.push(callerBalanceOp);

        const contractBalanceOp: BalanceChange = {
            address: cid,
            asset: tx.asset,
            oldBalance: contractBalance,
            change: 'credit',
            amount: depositAmount,
            newBalance: newContractBalance
        }
        balanceChanges.push(contractBalanceOp);

        // 9. Create node data structure
        const nodeData: AccountableNodeData = {
            nodeId,
            status: AccountableNodeStatus.APPLICATION_PENDING,
            publicKeys: keys,
            disclosure,
            verifications,
            deposit: {
                amount: depositAmount,
                depositFrom: tx.from
            },
            lifecycle: {
                appliedAt: tx.timestamp
            },
            metadata: {
                contractVersion: 'accountable-node-v1',
                lastUpdatedAt: tx.timestamp,
                lastUpdatedBy: tx.from
            }
        };

        const serializedNode = await encoding.toJSON(nodeData);

        // 10. Prepare batch operations with NEW total balances
        const batchOps: BatchOp[] = [
            // Store node data
            {
                type: 'put',
                key: NSkey.accountableNodeData(nodeId),
                value: await encoding.encodeDeterministic(serializedNode)
            }
        ];

        console.log('[AccountableNode] Application submitted', {
            nodeId,
            jurisdiction: disclosure.jurisdiction,
            depositAmount,
            submitter: tx.from,
            newContractBalance
        });

        return {
            success: true,
            ops: batchOps,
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
 * Register accountable node application without a deposit
 * NO multi-signature required - this is user submission
 * The sender (tx.from) becomes the node's depositFrom address
 * Deposits are made separately through deposit()
 */
export async function register(tx: Transaction, params: AccountableNodeRegisterParams, cid: string): Promise<ContractMethodResult> {
    try {
        // Parse and validate input parameters
        if (!params || typeof params !== 'object') {
            throw new Error('Missing register parameters');
        }

        const { nodeId, publicKeys, disclosure, verifications } = params;

        // 1. Validate required fields
        if (!nodeId || typeof nodeId !== 'string') {
            throw new Error('nodeId required');
        }
        if (!disclosure || typeof disclosure !== 'object') {
            throw new Error('disclosure required');
        }
        if (!Array.isArray(verifications) || verifications.length === 0) {
            throw new Error('verifications must be a non-empty array');
        }
        const keys = await applicationPublicKeys(tx, publicKeys);

        // During the bootstrap only the policy's Accountable Node registers, under its policy id and from its policy key's address
        if (tx.type === TxType.BOOTSTRAP_CALL) {
            const policyRaw = await storage.get(NSkey.bootstrapPolicy());
            const bootstrapPolicy: BootstrapPolicy | null = policyRaw ? JSON.parse(policyRaw.toString()) : null;
            if (!bootstrapPolicy || nodeId !== bootstrapPolicy.accountableNode.nodeId || !(await address.ownsAddress(tx.from, bootstrapPolicy.accountableNode.publicKey))) {
                throw new Error(`Node ${nodeId} is not the bootstrap policy id of the sender's key`);
            }
        }

        // 2. Check if node already registered
        const existingNode = await storage.get(NSkey.accountableNodeData(nodeId));
        if (existingNode) {
            throw new Error(`Node ${nodeId} already registered`);
        }

        // 3. Enforce governance rules without the deposit requirement
        await enforceGovernanceRules(disclosure, verifications);

        // 4. Create node data structure - no deposit locked
        const nodeData: AccountableNodeData = {
            nodeId,
            status: AccountableNodeStatus.APPLICATION_PENDING,
            publicKeys: keys,
            disclosure,
            verifications,
            deposit: {
                amount: '0',
                depositFrom: tx.from
            },
            lifecycle: {
                appliedAt: tx.timestamp
            },
            metadata: {
                contractVersion: 'accountable-node-v1',
                lastUpdatedAt: tx.timestamp,
                lastUpdatedBy: tx.from
            }
        };

        const serializedNode = await encoding.toJSON(nodeData);

        const batchOps: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.accountableNodeData(nodeId),
                value: await encoding.encodeDeterministic(serializedNode)
            }
        ];

        console.log('[AccountableNode] Application registered', { nodeId, jurisdiction: disclosure.jurisdiction, submitter: tx.from, contract: cid });

        return {
            success: true,
            ops: batchOps,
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
 * The genesis approval of the bootstrap: sent from the bootstrap policy's approval sender, signed by at least
 * approvalThreshold distinct ACTIVE policy validators (the sender among them), never by the Accountable Node.
 * Returns the bootstrap policy. Throws on failure.
 */
async function verifyGenesisApproval(tx: Transaction): Promise<BootstrapPolicy> {
    const policyRaw = await storage.get(NSkey.bootstrapPolicy());
    if (!policyRaw) {
        throw new Error('No bootstrap policy is recorded');
    }
    const policy: BootstrapPolicy = JSON.parse(policyRaw.toString());

    const sender = policy.validators.find(v => v.validatorId === policy.approvalSender);
    if (!sender || !(await address.ownsAddress(tx.from, sender.publicKey))) {
        throw new Error(`The genesis approval is sent from the bootstrap policy approval sender ${policy.approvalSender}`);
    }

    // Keys are compared by their key strings: equal strings are the same key
    const keys = await Promise.all((tx.signature ?? []).map(sig => crypto.publicKeyString(sig)));
    const validatorKeys = await Promise.all(policy.validators.map(v => crypto.publicKeyString(v.publicKey)));
    if (new Set(keys).size !== keys.length) {
        throw new Error('The genesis approval carries a duplicate signature');
    }
    if (keys.includes(await crypto.publicKeyString(policy.accountableNode.publicKey))) {
        throw new Error('The Accountable Node may not sign its own genesis approval');
    }
    if (!keys.includes(await crypto.publicKeyString(sender.publicKey))) {
        throw new Error('The genesis approval must carry the approval sender signature');
    }
    for (const key of keys) {
        const validator = policy.validators[validatorKeys.indexOf(key)];
        if (!validator) {
            throw new Error(`Signer ${key} is not a bootstrap policy validator`);
        }
        const dataRaw = await storage.get(NSkey.validatorData(validator.validatorId));
        const data: ValidatorData | null = dataRaw ? JSON.parse(dataRaw.toString()) : null;
        if (!data || data.status !== 'ACTIVE') {
            throw new Error(`Validator ${validator.validatorId} is not ACTIVE`);
        }
    }
    if (keys.length < policy.approvalThreshold) {
        throw new Error(`The genesis approval needs ${policy.approvalThreshold} validator signatures, got ${keys.length}`);
    }

    await transaction.validateSignatures(tx);
    return policy;
}

/** The bootstrap completes only when the governance rules and the mint rules exist and every policy validator is ACTIVE */
async function verifyBootstrapComplete(policy: BootstrapPolicy): Promise<void> {
    if (!(await storage.get(NSkey.governanceRules()))) {
        throw new Error('The bootstrap cannot complete: the governance rules are not published');
    }
    if (!(await storage.get(NSkey.governanceCurrentMintRules()))) {
        throw new Error('The bootstrap cannot complete: the mint rules are not published');
    }
    for (const v of policy.validators) {
        const dataRaw = await storage.get(NSkey.validatorData(v.validatorId));
        const data: ValidatorData | null = dataRaw ? JSON.parse(dataRaw.toString()) : null;
        if (!data || data.status !== 'ACTIVE') {
            throw new Error(`The bootstrap cannot complete: validator ${v.validatorId} is not ACTIVE`);
        }
    }
}

/**
 * Approve an Accountable Node application (APPLICATION_PENDING to ACTIVE).
 * During the bootstrap (genesis selection): a BOOTSTRAP_CALL sent by the bootstrap policy's approval sender and
 * signed by at least approvalThreshold ACTIVE policy validators, never by the Accountable Node, for the policy's
 * Accountable Node; it then writes the bootstrap completion record, which ends every bootstrap permission.
 * After the bootstrap: an ordinary contract call by an ACTIVE Accountable Node, for any pending applicant.
 */
export async function approveApplication(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void cid;

    try {
        // 1. Authorization by phase
        let bootstrapPolicy: BootstrapPolicy | null = null;
        if (tx.type === TxType.BOOTSTRAP_CALL) {
            bootstrapPolicy = await verifyGenesisApproval(tx);
        } else {
            await verifyANSignature(tx);
        }

        // 2. Validate parameters
        if (!params || typeof params !== 'object') {
            throw new Error('Missing approval parameters');
        }

        const { nodeId } = params as AccountableNodeApprovalParams;
        if (!nodeId || typeof nodeId !== 'string') {
            throw new Error('nodeId required');
        }

        // 3. Load node data
        const nodeDataRaw = await storage.get(NSkey.accountableNodeData(nodeId));
        if (!nodeDataRaw) {
            throw new Error(`Node ${nodeId} not found`);
        }

        const nodeData: AccountableNodeData = JSON.parse(nodeDataRaw.toString());

        // 4. Verify node is in APPLICATION_PENDING status
        if (nodeData.status !== AccountableNodeStatus.APPLICATION_PENDING) {
            throw new Error(`Node status is ${nodeData.status}, expected ${AccountableNodeStatus.APPLICATION_PENDING}`);
        }

        // During the bootstrap only the policy's Accountable Node, registered from the policy key's address
        if (bootstrapPolicy) {
            if (nodeId !== bootstrapPolicy.accountableNode.nodeId) {
                throw new Error(`Node ${nodeId} is not the bootstrap policy Accountable Node ${bootstrapPolicy.accountableNode.nodeId}`);
            }
            if (!nodeData.deposit?.depositFrom || !(await address.ownsAddress(nodeData.deposit.depositFrom, bootstrapPolicy.accountableNode.publicKey))) {
                throw new Error(`Node ${nodeId} was not registered from the bootstrap policy Accountable Node key`);
            }
        }

        // The address the node registered from: its first mint reward address
        if (!nodeData.deposit?.depositFrom) {
            throw new Error(`Node ${nodeId} has no registering address`);
        }

        // 5. Update node status to ACTIVE
        nodeData.status = AccountableNodeStatus.ACTIVE;

        if (!nodeData.lifecycle) {
            nodeData.lifecycle = {};
        }
        nodeData.lifecycle.approvedAt = tx.timestamp;

        if (!nodeData.metadata) {
            nodeData.metadata = {
                contractVersion: 'accountable-node-v1',
                lastUpdatedAt: tx.timestamp,
                lastUpdatedBy: tx.from
            };
        } else {
            nodeData.metadata.lastUpdatedAt = tx.timestamp;
            nodeData.metadata.lastUpdatedBy = tx.from;
        }

        const serializedNode = await encoding.toJSON(nodeData);

        // 6. Prepare batch operations
        const batchOps: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.accountableNodeData(nodeId),
                value: await encoding.encodeDeterministic(serializedNode)
            },
            // The mint reward address: the registering address until the node sets another (setRewardAddress)
            {
                type: 'put',
                key: NSkey.mintRewardAddress(nodeId),
                value: await encoding.encodeDeterministic(nodeData.deposit.depositFrom)
            }
        ];

        // 7. Maintain the active nodes list for easy retrieval
        const activeListKey = NSkey.accountableNodeList();
        const existingListData = await storage.get(activeListKey);
        let activeNodesList: string[] = [];

        if (existingListData) {
            activeNodesList = JSON.parse(existingListData.toString());
        }

        // Add new node to list if not already present
        if (!activeNodesList.includes(nodeId)) {
            activeNodesList.push(nodeId);
        }

        // Save updated list
        const activeNodesListJson = await encoding.toJSON(activeNodesList);
        batchOps.push({
            type: 'put',
            key: activeListKey,
            value: await encoding.encodeDeterministic(activeNodesListJson)
        });

        // 8. The genesis approval completes the bootstrap: the rules exist and every policy validator is ACTIVE
        if (bootstrapPolicy) {
            await verifyBootstrapComplete(bootstrapPolicy);
            const completion: BootstrapCompletion = { completedAt: tx.timestamp };
            batchOps.push({
                type: 'put',
                key: NSkey.bootstrapCompletion(),
                value: await encoding.encodeDeterministic(await encoding.toJSON(completion))
            });
        }

        console.log('[AccountableNode] Application approved', {
            nodeId,
            approvedBy: tx.from,
            approvedAt: tx.timestamp
        });

        const result: AccountableNodeApprovalResult = {
            success: true,
            nodeId,
            status: AccountableNodeStatus.ACTIVE,
            approvedAt: tx.timestamp,
            message: 'Accountable node application approved'
        };

        return {
            success: true,
            ops: batchOps,
            balanceChanges: [],
            result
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
 * Credit scheduled SBRIT mint rewards to accountable nodes (system mint only)
 *
 * Protocol rule: while the node's locked deposit is below the governance deposit target
 * (depositRequirement.baseAmount), 5% of each reward is paid out and 95% is locked into the deposit, up to
 * the target. Once the target is reached, rewards are paid out in full.
 * The locked part is credited to this contract's balance and added to the node's deposit record.
 * The payout part is reported back to the caller (the mint state builder) which credits the reward address.
 *
 * Invoked by the mint state transition with a contract call whose sender is SYSTEM_MINT_ADDRESS and
 * whose type is SBRIT_MINT. No user transaction can carry that sender.
 *
 * params: { rewards: Array<{ address: string, amount: string }> }   address = an address of one of the node's registered keys
 * result: { credits: Array<{ address, nodeId, locked, payout }>, totalLocked }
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
        const target = ruleset.accountableNode?.depositRequirement?.baseAmount;
        if (typeof target !== 'string' || !target.trim()) {
            throw new Error('Accountable node deposit target (baseAmount) not published');
        }

        // 4. The ACTIVE nodes, indexed by their mint reward address
        const listData = await storage.get(NSkey.accountableNodeList());
        const nodeIds: string[] = listData ? JSON.parse(listData.toString()) : [];
        const nodesById = new Map<string, AccountableNodeData>();
        const nodesByAddress = new Map<string, AccountableNodeData>();
        for (const nodeId of nodeIds) {
            const raw = await storage.get(NSkey.accountableNodeData(nodeId));
            if (!raw) {
                continue;
            }
            const node: AccountableNodeData = JSON.parse(raw.toString());
            if (node.status !== AccountableNodeStatus.ACTIVE) {
                continue;
            }
            const rewardAddressData = await storage.get(NSkey.mintRewardAddress(node.nodeId));
            if (!rewardAddressData) {
                continue;
            }
            nodesById.set(node.nodeId, node);
            const rewardAddress = rewardAddressData.toString();
            if (!nodesByAddress.has(rewardAddress)) {
                nodesByAddress.set(rewardAddress, node);
            }
        }

        // 5. Split every reward between the locked deposit and the payout
        const credits: Array<{ address: string; nodeId: string; locked: string; payout: string }> = [];
        const updatedNodeIds = new Set<string>();
        let totalLocked = '0';

        for (const reward of params.rewards) {
            if (!reward || typeof reward.address !== 'string' || typeof reward.amount !== 'string') {
                throw new Error('Each reward requires an address and an amount');
            }
            if ((await math.compare(reward.amount, '0')) <= 0) {
                throw new Error(`Reward amount must be positive for ${reward.address}`);
            }

            const node = nodesByAddress.get(reward.address);
            if (!node) {
                throw new Error(`Reward address ${reward.address} is not the reward address of an ACTIVE Accountable Node`);
            }

            const shortfall = (await math.compare(node.deposit.amount, target)) >= 0 ? '0' : await math.subtract(target, node.deposit.amount);
            // While the deposit is below its target, MINT_DEPOSIT_FILL_PAYOUT_PERCENT of the reward is paid out and the rest is locked, up to the shortfall
            const reserved = (await math.compare(shortfall, '0')) > 0 ? await math.divide(await math.multiply(reward.amount, MINT_DEPOSIT_FILL_PAYOUT_PERCENT.toString()), '100') : '0';
            const lockable = await math.subtract(reward.amount, reserved);
            const locked = (await math.compare(lockable, shortfall)) <= 0 ? lockable : shortfall;
            const payout = await math.subtract(reward.amount, locked);

            if ((await math.compare(locked, '0')) > 0) {
                node.deposit.amount = await math.add(node.deposit.amount, locked);
                if (!node.metadata) {
                    node.metadata = { contractVersion: 'accountable-node-v1', lastUpdatedAt: tx.timestamp, lastUpdatedBy: tx.from };
                } else {
                    node.metadata.lastUpdatedAt = tx.timestamp;
                    node.metadata.lastUpdatedBy = tx.from;
                }
                updatedNodeIds.add(node.nodeId);
                totalLocked = await math.add(totalLocked, locked);
            }

            credits.push({ address: reward.address, nodeId: node.nodeId, locked, payout });
        }

        // 6. Persist updated node records
        const ops: BatchOp[] = [];
        for (const nodeId of updatedNodeIds) {
            const node = nodesById.get(nodeId) as AccountableNodeData;
            const serializedNode = await encoding.toJSON(node);
            ops.push({
                type: 'put',
                key: NSkey.accountableNodeData(nodeId),
                value: await encoding.encodeDeterministic(serializedNode)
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
        console.log(`[AccountableNode] Rewards credited: ${params.rewards.length} reward(s), ${totalLocked} locked, ${totalPaidOut} paid out, ${updatedNodeIds.size} deposit record(s) updated`);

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

/**
 * Start unbonding period - change status to inactive
 * Only the deposit owner can initiate
 *
 * params: { nodeId: string }
 */
export async function startUnbonding(_tx: Transaction, _params: any, _cid: string): Promise<ContractMethodResult> {
    throw new Error("Start unbonding function not yet implemented");
}

/**
 * Withdraw deposit after unbonding period
 *
 * params: { nodeId: string }
 */
export async function withdraw(_tx: Transaction, _params: any, _cid: string): Promise<ContractMethodResult> {
    throw new Error("Withdraw function not yet implemented");
}

/**
 * Suspend accountable node (governance multi-sig required)
 *
 * params: { nodeId: string, reason: string }
 */
export async function suspend(_tx: Transaction, _params: any, _cid: string): Promise<any> {
    throw new Error("Suspend function not yet implemented");
}

/**
 * Reinstate suspended accountable node (governance multi-sig required)
 *
 * params: { nodeId: string }
 */
export async function reinstate(_tx: Transaction, _params: any, _cid: string): Promise<ContractMethodResult> {
    throw new Error("Reinstate function not yet implemented");
}

/**
 * Open a slashing case against an accountable node
 * Anyone can report suspected misbehavior
 *
 * params: {
 *   nodeId: string,
 *   caseId: string,
 *   reason: string,
 *   evidence: string
 * }
 */
export async function openCase(_tx: Transaction, _params: any, _cid: string): Promise<ContractMethodResult> {
    throw new Error("Open case function not yet implemented");
}

/**
 * Slash accountable node deposit (governance multi-sig required)
 *
 * params: {
 *   nodeId: string,
 *   caseId: string,
 *   penalty: string,
 *   route?: 'burn' | 'treasury'
 * }
 */
export async function slash(_tx: Transaction, _params: any, _cid: string): Promise<ContractMethodResult> {
    throw new Error("Slash function not yet implemented");
}

/**
 * Dismiss case without penalty (governance multi-sig required)
 *
 * params: { caseId: string, nodeId: string }
 */
export async function dismissCase(_tx: Transaction, _params: any, _cid: string): Promise<ContractMethodResult> {
    throw new Error("Dismiss case function not yet implemented");
}


// ============= MINT REWARD ADDRESS =============

/**
 * Set the address a node's mint reward is paid to. Sent from the address of a registered key of the node and signed
 * by that key alone. Any valid address is accepted.
 *
 * params: { nodeId: string, rewardAddress: string }
 */
export async function setRewardAddress(tx: Transaction, params: AccountableNodeRewardAddressParams, cid: string): Promise<ContractMethodResult> {
    void cid;
    try {
        if (!params || typeof params !== 'object') {
            throw new Error('Missing reward address parameters');
        }
        const { nodeId, rewardAddress } = params;
        if (!nodeId || typeof nodeId !== 'string') {
            throw new Error('nodeId required');
        }
        if (!rewardAddress || typeof rewardAddress !== 'string' || !(await address.isAddress(rewardAddress))) {
            throw new Error('rewardAddress must be a valid address');
        }

        const existing = await storage.get(NSkey.accountableNodeData(nodeId));
        if (!existing) {
            throw new Error(`Node ${nodeId} not found`);
        }

        // Keys are compared by their key strings: equal strings are the same key
        const signerKeys = await Promise.all((tx.signature ?? []).map(sig => crypto.publicKeyString(sig)));
        const registeredSenderKey = await registry.accountableNodeKeyOfAddress(nodeId, tx.from);
        const senderKey = registeredSenderKey ? await crypto.publicKeyString(registeredSenderKey) : null;
        if (!senderKey || signerKeys.length !== 1 || signerKeys[0] !== senderKey) {
            throw new Error(`The reward address must be set from the address of a registered key of node ${nodeId} and signed by that key alone`);
        }
        await transaction.validateSignatures(tx);

        const ops: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.mintRewardAddress(nodeId),
                value: await encoding.encodeDeterministic(rewardAddress)
            }
        ];

        console.log('[AccountableNode] Mint reward address set', { nodeId, rewardAddress, by: tx.from });

        return {
            success: true,
            ops,
            balanceChanges: [],
            result: { nodeId, rewardAddress }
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
 * The authorisation of a key change of a node: sent from the address of a registered key of the node and signed by
 * that key, and co-signed by at least approvalThreshold (the bootstrap policy's) distinct ACTIVE validators; no
 * other signer. Every signature is verified. The node's key and the validators' keys are the registry's answers.
 * Throws on failure.
 */
async function verifyKeyChange(tx: Transaction, node: AccountableNodeData): Promise<void> {
    const policyRaw = await storage.get(NSkey.bootstrapPolicy());
    if (!policyRaw) {
        throw new Error('No bootstrap policy is recorded');
    }
    const policy: BootstrapPolicy = JSON.parse(policyRaw.toString());

    // Keys are compared by their key strings: equal strings are the same key
    const keys = await Promise.all((tx.signature ?? []).map(sig => crypto.publicKeyString(sig)));
    if (new Set(keys).size !== keys.length) {
        throw new Error('The key change carries a duplicate signature');
    }

    const registeredSenderKey = await registry.accountableNodeKeyOfAddress(node.nodeId, tx.from);
    const senderKey = registeredSenderKey ? await crypto.publicKeyString(registeredSenderKey) : null;
    if (!senderKey || !keys.includes(senderKey)) {
        throw new Error(`The key change must be sent from the address of a registered key of node ${node.nodeId} and signed by that key`);
    }

    const validatorKeys = await Promise.all((await registry.activeValidatorKeys()).map(key => crypto.publicKeyString(key)));
    let validatorSignatures = 0;
    for (const key of keys) {
        if (key === senderKey) {
            continue;
        }
        if (!validatorKeys.includes(key)) {
            throw new Error(`Signer ${key} is not an ACTIVE validator`);
        }
        validatorSignatures += 1;
    }
    if (validatorSignatures < policy.approvalThreshold) {
        throw new Error(`The key change needs ${policy.approvalThreshold} validator signatures, got ${validatorSignatures}`);
    }

    await transaction.validateSignatures(tx);
}

/** Add (add = true) or remove a registered public key of a node, under verifyKeyChange */
async function changeKey(tx: Transaction, params: AccountableNodeKeyChangeParams, add: boolean): Promise<ContractMethodResult> {
    try {
        if (!params || typeof params !== 'object') {
            throw new Error('Missing key change parameters');
        }
        const { nodeId, publicKey } = params;
        if (!nodeId || typeof nodeId !== 'string') {
            throw new Error('nodeId required');
        }
        if (!publicKey || typeof publicKey !== 'string') {
            throw new Error('publicKey must be a public key string');
        }
        // The key as it is stored: the key object of the string; a string that is cut off or changed is refused.
        // Its key string, written anew from the key, serves the comparisons and the messages.
        const newKey: SignerPublicKey = await crypto.publicKeyOfString(publicKey);
        const key = await crypto.publicKeyString(newKey);

        const nodeDataRaw = await storage.get(NSkey.accountableNodeData(nodeId));
        if (!nodeDataRaw) {
            throw new Error(`Node ${nodeId} not found`);
        }
        const node: AccountableNodeData = JSON.parse(nodeDataRaw.toString());

        await verifyKeyChange(tx, node);

        const registeredKeys: SignerPublicKey[] = Array.isArray(node.publicKeys) ? node.publicKeys : [];
        const registered = await Promise.all(registeredKeys.map(registeredKey => crypto.publicKeyString(registeredKey)));
        if (add) {
            if (registered.includes(key)) {
                throw new Error(`Key ${key} is already a registered key of node ${nodeId}`);
            }
            node.publicKeys = [...registeredKeys, newKey];
        } else {
            if (!registered.includes(key)) {
                throw new Error(`Key ${key} is not a registered key of node ${nodeId}`);
            }
            if (registered.length === 1) {
                throw new Error(`Key ${key} is the last registered key of node ${nodeId}: a node without a key could never sign again`);
            }
            node.publicKeys = registeredKeys.filter((_, index) => registered[index] !== key);
        }

        if (!node.metadata) {
            node.metadata = { contractVersion: 'accountable-node-v1', lastUpdatedAt: tx.timestamp, lastUpdatedBy: tx.from };
        } else {
            node.metadata.lastUpdatedAt = tx.timestamp;
            node.metadata.lastUpdatedBy = tx.from;
        }

        const serializedNode = await encoding.toJSON(node);
        const ops: BatchOp[] = [
            {
                type: 'put',
                key: NSkey.accountableNodeData(nodeId),
                value: await encoding.encodeDeterministic(serializedNode)
            }
        ];

        console.log(`[AccountableNode] Key ${add ? 'added' : 'removed'}`, { nodeId, publicKey: key, by: tx.from });

        return {
            success: true,
            ops,
            balanceChanges: [],
            result: { nodeId, publicKeys: node.publicKeys }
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
 * Register one more public key of an Accountable Node. Sent from the address of a registered key of the node,
 * signed by that key and co-signed by at least approvalThreshold ACTIVE validators.
 *
 * params: { nodeId: string, publicKey: the public key string }
 */
export async function addKey(tx: Transaction, params: AccountableNodeKeyChangeParams, cid: string): Promise<ContractMethodResult> {
    void cid;
    return changeKey(tx, params, true);
}

/**
 * Remove a registered public key of an Accountable Node, under the same authorisation as addKey. The last
 * registered key cannot be removed.
 *
 * params: { nodeId: string, publicKey: the public key string }
 */
export async function removeKey(tx: Transaction, params: AccountableNodeKeyChangeParams, cid: string): Promise<ContractMethodResult> {
    void cid;
    return changeKey(tx, params, false);
}
