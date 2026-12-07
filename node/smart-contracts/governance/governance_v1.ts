
/**
 * Governance Smart Contract - Event-driven architecture
 *
 * Uses the global event bus for all service calls
 * Imports shared utilities for cleaner code
 */

import { storage, encoding, crypto, math, account, verifyANSignature } from '../sandbox';
import {
    Transaction, NSkey,
    BatchOp, GovernanceRuleset,
    AccountableNodeRuleSet, ValidatorRuleSet,
    MintRuleset, ContractCallTransaction,
    ContractMethodResult, IdentityRecord
} from 'streembit-bc-types';

/**
 * Initialize the governance contract, once, signed by the Accountable Node: during the bootstrap a BOOTSTRAP_CALL by the
 * bootstrap policy's Accountable Node, after it an ordinary contract call by the ACTIVE Accountable Node.
 */
export async function initialize(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void params;
    await verifyANSignature(tx);

    const initialized = await storage.get(NSkey.contractState(cid, 'policy/initialized'));
    if (initialized) {
        throw new Error('Governance contract already initialized');
    }

    const batchOps: BatchOp[] = [
        {
            type: 'put',
            key: NSkey.contractState(cid, 'policy/initialized'),
            value: await encoding.encodeDeterministic('true')
        }
    ];

    return {
        success: true,
        ops: batchOps,
        balanceChanges: [],
        result: {}
    };
}

/**
 * Publish the governance rules, signed by an Accountable Node
 * Rules include accountable node deposit requirements, validators deposit requirements, etc.
 */
export async function publishRules(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void cid;
    await verifyANSignature(tx);

    if (!params || typeof params !== 'object') {
        throw new Error('Missing governance parameters');
    }

    const { rules } = params;
    if (!rules || typeof rules !== 'object') {
        throw new Error('Missing rules payload');
    }

    const accountableNodeRules = validateAccountableNodeRules(rules.accountableNode);
    const validatorRules = validateValidatorRules(rules.validator);
    const notes = validateNotes(rules.notes);

    const ruleset: GovernanceRuleset = {
        publishedAt: tx.timestamp,
        publishedBy: tx.from,
        accountableNode: accountableNodeRules
    };

    if (validatorRules) {
        ruleset.validator = validatorRules;
    }
    if (notes !== undefined) {
        ruleset.notes = notes;
    }

    const serializedRules = await encoding.toJSON(ruleset);
    const auditId = await crypto.hash(serializedRules);

    const batchOps: BatchOp[] = [
        {
            type: 'put',
            key: NSkey.governanceRules(),
            value: await encoding.encodeDeterministic(serializedRules)
        },
        {
            type: 'put',
            key: NSkey.governanceRulesAudit(auditId),
            value: await encoding.encodeDeterministic(serializedRules)
        }
    ];

    console.log('[Governance] Rules published', {
        publisher: tx.from,
        auditId
    });

    return {
        success: true,
        ops: batchOps,
        balanceChanges: [],
        result: {}
    };
}

function validateAccountableNodeRules(input: any): AccountableNodeRuleSet {
    if (!input || typeof input !== 'object') {
        throw new Error('Missing accountable node rules');
    }

    const { jurisdictionWhitelist, minimumAssetUSD, depositRequirement, requiredDisclosures, signingRequirements, verificationMethods } = input;

    if (!Array.isArray(jurisdictionWhitelist) || jurisdictionWhitelist.length === 0) {
        throw new Error('jurisdictionWhitelist must be a non-empty array');
    }
    const jurisdictionList = jurisdictionWhitelist.map((value: unknown) => {
        if (typeof value !== 'string' || !value.trim()) {
            throw new Error('jurisdictionWhitelist entries must be non-empty strings');
        }
        return value.trim();
    });

    if (typeof minimumAssetUSD !== 'string' || !minimumAssetUSD.trim()) {
        throw new Error('minimumAssetUSD must be a non-empty string');
    }

    if (!depositRequirement || typeof depositRequirement !== 'object') {
        throw new Error('depositRequirement missing');
    }

    const { asset, baseAmount, multiplier, formula, enforcedByContract } = depositRequirement;

    if (asset !== 'SBRIT') {
        throw new Error('depositRequirement.asset must be SBRIT');
    }
    if (typeof baseAmount !== 'string' || !baseAmount.trim()) {
        throw new Error('depositRequirement.baseAmount must be a non-empty string');
    }
    if (typeof multiplier !== 'string' || !multiplier.trim()) {
        throw new Error('depositRequirement.multiplier must be a non-empty string');
    }
    if (formula !== 'max_base_or_multiplier') {
        throw new Error('depositRequirement.formula must be max_base_or_multiplier');
    }
    if (enforcedByContract !== 'accountable-node-v1') {
        throw new Error('depositRequirement.enforcedByContract must be accountable-node-v1');
    }

    if (!Array.isArray(requiredDisclosures) || requiredDisclosures.length === 0) {
        throw new Error('requiredDisclosures must be a non-empty array');
    }
    const disclosures = requiredDisclosures.map((value: unknown) => {
        if (typeof value !== 'string' || !value.trim()) {
            throw new Error('requiredDisclosures entries must be non-empty strings');
        }
        return value.trim();
    });

    if (!signingRequirements || typeof signingRequirements !== 'object') {
        throw new Error('signingRequirements missing');
    }

    const { delegatedOfficerSignatures, signatureThresholdM } = signingRequirements;
    if (delegatedOfficerSignatures !== 'all_listed') {
        throw new Error('signingRequirements.delegatedOfficerSignatures must be all_listed');
    }
    if (!Number.isInteger(signatureThresholdM) || signatureThresholdM < 1) {
        throw new Error('signingRequirements.signatureThresholdM must be a positive integer');
    }

    if (!Array.isArray(verificationMethods) || verificationMethods.length === 0) {
        throw new Error('verificationMethods must be a non-empty array');
    }
    const verifiedMethods = verificationMethods.map((value: unknown) => {
        if (typeof value !== 'string' || !value.trim()) {
            throw new Error('verificationMethods entries must be non-empty strings');
        }
        return value.trim();
    });

    return {
        jurisdictionWhitelist: jurisdictionList,
        minimumAssetUSD: minimumAssetUSD.trim(),
        depositRequirement: {
            asset,
            baseAmount: baseAmount.trim(),
            multiplier: multiplier.trim(),
            formula,
            enforcedByContract
        },
        requiredDisclosures: disclosures,
        signingRequirements: {
            delegatedOfficerSignatures,
            signatureThresholdM
        },
        verificationMethods: verifiedMethods
    };
}

function validateValidatorRules(input: any): ValidatorRuleSet | undefined {
    if (input === undefined || input === null) {
        return undefined;
    }

    if (typeof input !== 'object') {
        throw new Error('validator rules must be an object');
    }

    const { minimumDepositSBRIT, attestationRequirement } = input;

    if (typeof minimumDepositSBRIT !== 'string' || !minimumDepositSBRIT.trim()) {
        throw new Error('validator.minimumDepositSBRIT must be a non-empty string');
    }
    if (attestationRequirement !== 'per_transaction') {
        throw new Error('validator.attestationRequirement must be per_transaction');
    }

    return {
        minimumDepositSBRIT: minimumDepositSBRIT.trim(),
        attestationRequirement
    };
}

function validateNotes(input: any): string | undefined {
    if (input === undefined || input === null) {
        return undefined;
    }
    if (typeof input !== 'string') {
        throw new Error('notes must be a string');
    }
    return input.trim();
}

/**
 * Publish minting rules (multi-sig required)
 * Defines SBRIT issuance schedule and distribution
 */
export async function publishMintRules(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {    
    void cid;
    // 2. VALIDATE: Parameters structure
    if (!params || typeof params !== 'object') {
        throw new Error('Missing publishMintRules parameters');
    }

    // 1. VERIFY: signed by an Accountable Node
    await verifyANSignature(tx);

    // 3. GET: Next sequential version number by scanning existing versions
    const policyVersion = await getNextPolicyVersion();

    // 4. VALIDATE: Issuance schedule, allocation, eligibility and notes
    const intervalMilliSeconds = validateIntervalMilliSeconds(params.intervalMilliSeconds);
    const amountPerInterval = await validateAmountPerInterval(params.amountPerInterval);
    const distribution = validateDistribution(params);
    const eligibility = validateEligibility(params);
    const notes = validateNotes(params.notes);

    // 5. BUILD: Complete ruleset with metadata
    const ruleset: MintRuleset = {
        publishedAt: tx.timestamp,
        publishedBy: tx.from,
        policyVersion,
        intervalMilliSeconds,
        amountPerInterval,
        accountableNodeShare: distribution.accountableNodeShare,
        validatorShare: distribution.validatorShare,
        excludeSlashed: eligibility.excludeSlashed,
        excludeUnbonding: eligibility.excludeUnbonding
    };

    if (notes !== undefined) {
        ruleset.notes = notes;
    }

    // 6. SERIALIZE: Create audit hash
    const serializedRules = await encoding.toJSON(ruleset);
    const serializedpolicyVersion = policyVersion.toString();

    // 7. STORE: Only versioned storage (no "current" pointer needed)
    const batchOps: BatchOp[] = [
        {
            type: 'put',
            key: NSkey.governanceMintRules(policyVersion),
            value: await encoding.encodeDeterministic(serializedRules)
        },
        {
            type: 'put',
            key: NSkey.governanceCurrentMintRules(),
            value: await encoding.encodeDeterministic(serializedpolicyVersion)
        }
    ];

    return {
        success: true,
        ops: batchOps,
        balanceChanges: [],
        result: {}
    };
}

// ============= HELPER FUNCTIONS =============

/**
 * Get next policy version by scanning existing versions
 * No "current" pointer needed - deterministic scan
 */
async function getNextPolicyVersion(): Promise<number> {
    const rulesVersion = await storage.get(NSkey.governanceCurrentMintRules());
    const version: number = parseInt(rulesVersion?.toString() || '0', 10);
    return version + 1;
}

/**
 * Get latest policy version (for creating new mint TXs)
 * Exported for use by mint TX creation tools
 */
export async function getLatestPolicyVersion(): Promise<number> {
    let latestVersion = 0;
    let version = 1;

    while (true) {
        const rulesData = await storage.get(NSkey.governanceMintRules(version));
        if (!rulesData) {
            // No more versions - return the last one we found
            return latestVersion;
        }
        latestVersion = version;
        version++;

        // Sanity check
        if (version > 1000) {
            break;
        }
    }

    if (latestVersion === 0) {
        throw new Error('No mint rules published');
    }

    return latestVersion;
}

// ============= VALIDATION FUNCTIONS =============

function validateIntervalMilliSeconds(input: any): number {
    if (!Number.isInteger(input) || input <= 0) {
        throw new Error('intervalMilliSeconds must be a positive integer');
    }

    // Sanity check: between 1 minute and 1 week
    const oneMinute = 60 * 1000;
    const oneWeek = 7 * 24 * 60 * 60 * 1000;

    if (input < oneMinute) {
        throw new Error('intervalMilliSeconds must be at least 1 minute (60000 ms)');
    }

    if (input > oneWeek) {
        throw new Error('intervalMilliSeconds must be at most 1 week (604800000 ms)');
    }

    return input;
}

async function validateAmountPerInterval(input: any): Promise<string> {
    if (typeof input !== 'string' || !input.trim()) {
        throw new Error('amountPerInterval must be a non-empty string');
    }

    const amount = input.trim();

    // Use decimal validation to support up to 8 decimals (SBRIT precision)
    // Regex: optional digits, optional decimal point with 1-8 digits
    if (!/^\d+(\.\d{1,8})?$/.test(amount)) {
        throw new Error('amountPerInterval must be a valid positive decimal with up to 8 decimals');
    }

    // The scheduled amount of an interval is above zero: issuance ends by the limit counted from genesis, not by a zero amount
    const amountCompare = await math.compare(amount, '0');
    if (amountCompare <= 0) {
        throw new Error('amountPerInterval must be greater than 0');
    }

    return amount;
}

/**
 * Shares in percent of the scheduled amount, per participant: accountableNodeShare to each ACTIVE Accountable Node,
 * validatorShare to each ACTIVE validator (or an equal part of the remainder when that is less)
 */
function validateDistribution(rules: any): { accountableNodeShare: number; validatorShare: number } {
    const { accountableNodeShare, validatorShare } = rules;

    if (!Number.isInteger(accountableNodeShare) || accountableNodeShare < 0 || accountableNodeShare > 100) {
        throw new Error('accountableNodeShare must be an integer between 0 and 100');
    }

    if (!Number.isInteger(validatorShare) || validatorShare < 0 || validatorShare > 100) {
        throw new Error('validatorShare must be an integer between 0 and 100');
    }

    return { accountableNodeShare, validatorShare };
}

function validateEligibility(rules: any): { excludeSlashed: boolean; excludeUnbonding: boolean } {
    const { excludeSlashed, excludeUnbonding } = rules;

    if (typeof excludeSlashed !== 'boolean') {
        throw new Error('excludeSlashed must be a boolean');
    }

    if (typeof excludeUnbonding !== 'boolean') {
        throw new Error('excludeUnbonding must be a boolean');
    }

    return { excludeSlashed, excludeUnbonding };
}

// ============================================================================
// IDENTITY ATTESTATION
// One cell per wallet address whose holder an Accountable Node has identified: identity/<address> → IdentityRecord.
// Nothing personal goes on chain; the off-chain record stays with the attesting party, the chain holds its hash. Contracts that
// require an identified party, first the external payment contract for its sellers, read the cell.
// Design: docs/contracts/external-payment-design.md, section 14.
// ============================================================================

// Validators are anonymous (spec): no identity check is made on them, so there is no validator kind
const IDENTITY_KINDS = ['accountable-node', 'wallet'];

/**
 * Attest the identity of a wallet address. Signed by an Accountable Node.
 * params: { address: string, kind: 'accountable-node' | 'wallet', reference: string, recordHash: hex64 }
 * A second attestation of the same address replaces the first, for example after a revocation.
 */
export async function attestIdentity(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void cid;
    try {
        await verifyANSignature(tx);
        if (!params || typeof params !== 'object') {
            throw new Error('Missing attestIdentity parameters');
        }
        const { address, kind, reference, recordHash } = params;
        if (typeof address !== 'string' || address.length === 0) {
            throw new Error('address is required');
        }
        try {
            await account.getBalance(address, 'SBRIT');
        } catch {
            throw new Error(`address is not a valid SBRIT address: ${address}`);
        }
        if (!IDENTITY_KINDS.includes(kind)) {
            throw new Error(`kind must be one of ${IDENTITY_KINDS.join(', ')}`);
        }
        if (typeof reference !== 'string' || reference.trim().length === 0) {
            throw new Error('reference is required');
        }
        if (typeof recordHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(recordHash)) {
            throw new Error('recordHash must be a 64-character hex hash of the off-chain identity record');
        }
        const call = tx as ContractCallTransaction;
        const record: IdentityRecord = {
            address,
            kind,
            reference: reference.trim(),
            recordHash: recordHash.toLowerCase(),
            attestedBy: call.signature.map(sig => ({ keysource: sig.keysource, publickey: sig.publickey, scheme: sig.scheme })),
            attestedAt: typeof tx.timestamp === 'number' ? tx.timestamp : 0,
            status: 'active',
            revokedAt: null
        };
        const ops: BatchOp[] = [{ type: 'put', key: NSkey.identity(address), value: await encoding.encodeDeterministic(await encoding.toJSON(record)) }];
        return { success: true, ops, balanceChanges: [], result: { address, status: 'active' } };
    } catch (err) {
        return { success: false, ops: [], balanceChanges: [], result: {}, error: (err as Error).message };
    }
}

/**
 * Revoke the identity attestation of a wallet address. Signed by an Accountable Node. The cell stays, marked revoked.
 * params: { address: string }
 */
export async function revokeIdentity(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    void cid;
    try {
        await verifyANSignature(tx);
        const address = params?.address;
        if (typeof address !== 'string' || address.length === 0) {
            throw new Error('address is required');
        }
        const data = await storage.get(NSkey.identity(address));
        if (!data) {
            throw new Error(`No identity attestation for ${address}`);
        }
        const record: IdentityRecord = JSON.parse(data.toString());
        if (record.status === 'revoked') {
            throw new Error(`The identity attestation of ${address} is already revoked`);
        }
        record.status = 'revoked';
        record.revokedAt = typeof tx.timestamp === 'number' ? tx.timestamp : 0;
        const ops: BatchOp[] = [{ type: 'put', key: NSkey.identity(address), value: await encoding.encodeDeterministic(await encoding.toJSON(record)) }];
        return { success: true, ops, balanceChanges: [], result: { address, status: 'revoked' } };
    } catch (err) {
        return { success: false, ops: [], balanceChanges: [], result: {}, error: (err as Error).message };
    }
}
