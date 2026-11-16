/**
 * Accountable Node Service - Singleton Pattern
 *
 * Manages the single accountable node identity for this application instance.
 * Only nodes configured as 'creator' role can be accountable nodes.
 *
 * Service pattern implementation - no dependency injection.
 * Uses existing services: registry, storage, decimal, logger.
 */

import { AccountableNode, Block, Transaction, NodeIdentity, TxType } from 'streembit-bc-types';
import { AppError, ErrorCode } from '../common/errors/index';
import { logger } from '../common/util/logger';
import { get as storageGet } from '../storage/index';
import { dec, compare } from '../common/services/decimal';
import { getCurrentNodeIdentity } from '../common/services/registry';


interface IAccountableNodeProvider {
    /**
     * Get current node's accountable node identity
     * Returns null if node is not an accountable node
     */
    getAccountableNodeIdentity(): Promise<AccountableNode | null>;

    /**
     * Get accountable node by nodeId from on-chain registry
     */
    getAccountableNodeById(nodeId: string): Promise<AccountableNode | null>;

    /**
     * Get all registered accountable nodes
     */
    getAllAccountableNodes(): Promise<AccountableNode[]>;

    /**
     * Validate deposit meets D e 2�TV requirement for block creation
     */
    validateDeposit(block: Block): Promise<boolean>;

    /**
     * Get current node's deposit amount
     */
    getCurrentDeposit(): Promise<string>;

    /**
     * Calculate total value of transactions in block
     */
    calculateBlockValue(transactions: Transaction[]): Promise<string>;
}

// ============= PROVIDER CLASS =============

class AccountableNodeProvider implements IAccountableNodeProvider {
    private accountableNode: AccountableNode | null = null;
    private nodeIdentity: NodeIdentity | null = null;

    constructor () {
        logger.debug('[AccountableNode] Provider created');     
    }

    async getAccountableNodeIdentity(): Promise<AccountableNode | null> {     
        return this.accountableNode;
    }

    async getAccountableNodeById(nodeId: string): Promise<AccountableNode | null> {
        try {
            // Storage key: /accountable/<nodeId>/data
            // TODO: This needs NSkey.accountableNodeData() which will be added to types
            const key = `/accountable/${nodeId}/data`;
            const data = await storageGet(key);

            if (!data) {
                return null;
            }

            const accountableNode: AccountableNode = JSON.parse(new TextDecoder().decode(data));
            return accountableNode;
        } catch (error) {
            logger.error('[AccountableNode] Failed to get accountable node data', { nodeId, error });
            return null;
        }
    }

    async getAllAccountableNodes(): Promise<AccountableNode[]> {
        // TODO: Implement storage scanning to get all accountable nodes
        // For bootstrap mode, return current node if it's accountable
        logger.warn('[AccountableNode] getAllAccountableNodes() requires storage prefix scanning - not yet implemented');

        const current = await this.getAccountableNodeIdentity();
        return current ? [current] : [];
    }

    async validateDeposit(block: Block): Promise<boolean> {
        const node = await this.getAccountableNodeIdentity();
        if (!node) {
            throw new AppError(
                ErrorCode.ERR_CONSENSUS_NO_ACCOUNTABLE_NODES,
                'Current node is not an accountable node'
            );
        }

        // Calculate total block value
        const blockValue = await this.calculateBlockValue(block.transactions);
        const deposit = node.deposit;

        const depositDec = dec(deposit);
        const blockValueDec = dec(blockValue);
        const twoTimesBlockValue = blockValueDec.mul('2');

        const meetsRequirement = depositDec.gte(twoTimesBlockValue);

        if (!meetsRequirement) {
            logger.error('[AccountableNode] Deposit validation failed', {
                deposit,
                blockValue,
                required: twoTimesBlockValue.toString()
            });
        }

        return meetsRequirement;
    }

    async getCurrentDeposit(): Promise<string> {
        const node = await this.getAccountableNodeIdentity();
        if (!node) {
            return '0';
        }
        return node.deposit;
    }

    async calculateBlockValue(transactions: Transaction[]): Promise<string> {
        let totalValue = dec('0');

        for (const tx of transactions) {
            if (tx.type !== TxType.SBRIT_MINT) {
                if (tx.amount && compare(tx.amount, '0') > 0) {
                    totalValue = totalValue.plus(tx.amount);
                }
            }
        }

        return totalValue.toString();
    }

    async getPublicKey(): Promise<string | undefined> {
        return this.nodeIdentity?.publicKey;
    }

    async initialize(): Promise<void> {  
        this.nodeIdentity = await getCurrentNodeIdentity();
    }
}


// Lazy initialization - provider is created only when explicitly initialized
let provider: IAccountableNodeProvider | null = null;

/**
 * Get the initialized provider (internal use only)
 * Throws error if not initialized
 */
function getProvider(): IAccountableNodeProvider {
    if (!provider) {
        throw new AppError(
            ErrorCode.ERR_NOT_INITIALIZED,
            'AccountableNode provider not initialized. Call initAccountableNode() first from bootstrap.'
        );
    }
    return provider;
}

/**
 * Initialize the accountable node provider
 * Must be called by bootstrap before using accountable node functions
 *
 * This function:
 * 1. Creates singleton provider instance
 * 2. Provider lazily checks if current node is accountable
 * 3. If node is 'creator' role, loads on-chain registry data
 * 4. If not creator or not registered, operates in observer mode
 */
export async function initAccountableNode(): Promise<void> {
    try {
        provider = new AccountableNodeProvider();
        logger.info('[AccountableNode] Provider initialized');
    } catch (error) {
        logger.error('[AccountableNode] Failed to initialize provider', { error });
        throw error;
    }
}

/**
 * Get current node's accountable node identity
 * Returns null if current node is not an accountable node
 */
export async function getAccountableNodeIdentity(): Promise<AccountableNode | null> {
    return getProvider().getAccountableNodeIdentity();
}

/**
 * Get accountable node by nodeId
 */
export async function getAccountableNodeById(nodeId: string): Promise<AccountableNode | null> {
    return getProvider().getAccountableNodeById(nodeId);
}

/**
 * Get all registered accountable nodes
 */
export async function getAllAccountableNodes(): Promise<AccountableNode[]> {
    return getProvider().getAllAccountableNodes();
}

/**
 * Validate deposit meets requirement
 */
export async function validateDeposit(block: Block): Promise<boolean> {
    return getProvider().validateDeposit(block);
}

/**
 * Get current node's deposit amount
 */
export async function getCurrentDeposit(): Promise<string> {
    return getProvider().getCurrentDeposit();
}

/**
 * Calculate total value of block transactions
 */
export async function calculateBlockValue(transactions: Transaction[]): Promise<string> {
    return getProvider().calculateBlockValue(transactions);
}


