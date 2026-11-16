/**
 * Block implementation with functional approach
 * Uses interfaces from types/block.ts
 * Building is handled by consensus/poc/builder/BlockBuilder.ts
 *
 * This implementation follows the service pattern as per Master Spec:
 * - Stateless utilities are imported directly as services
 * - No dependency injection through parameters
 * - Block hash, total value and the creator signature come from streembit-bc-sdk (block.ts), the one
 *   implementation the node, the validators and the read mirror share
 *
 * The header carries parentHash, the hash of the previous block, and the set attestation: the validator's
 * signed verdicts over the set the block was built from. Both are under the block hash and the creator signature.
 * The genesis block carries GENESIS_PARENT_HASH and GENESIS_ATTESTATION.
 */

import { Block, BlockHeader, BlockIndex, CreatorApproval, GenesisBlock, GenesisBlockheader, GENESIS_CREATOR, GENESIS_PARENT_HASH, GENESIS_ATTESTATION } from 'streembit-bc-types';
import type { SetAttestation, SetVerdict } from 'streembit-bc-types';
import { Transaction, TxType, GENESIS_FROM, GENESIS_TX_SIGNATURE, type GenesisPolicyTx } from 'streembit-bc-types';
import { NodeIdentity } from 'streembit-bc-types';
import { encodeDeterministicJSON, blake2b256, bytesToHex, verify, computeTxId } from 'streembit-bc-sdk';
import { computeBlockHash, getTotalValue, createCreatorSignaturePreimage, signBlockAsCreator, verifyCreatorSignature } from 'streembit-bc-sdk';
import { logger } from '../../common/util/logger';
import { computeMerkleRoot } from '../merkle/MerkleTree';
import { ChainId, Version } from '../../common/services/config';
import { matchesConfiguredPolicy } from '../utils/genesis_helper';


// ============= Block hash and creator signature (streembit-bc-sdk) =============
// The block hash, the total value, the creator signature preimage, signing and verification are implemented
// once in streembit-bc-sdk (block.ts) and shared with the validators and the read mirror; re-exported here so
// the engine, the peer mesh, the synchronizer and the genesis routine keep importing them from this module.
export { computeBlockHash, getTotalValue, createCreatorSignaturePreimage, signBlockAsCreator, verifyCreatorSignature };

// ============= Set attestation =============

const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * The one preimage of the set attestation in the node: the validator signs it (Validator.signSet) and every
 * node verifies it (verifySetAttestation). Hex of blake2b256 over the deterministic JSON of the set number,
 * the parent block hash and the ordered verdicts.
 */
export function computeSetAttestationHash(setNumber: number, parentHash: string, verdicts: SetVerdict[]): string {
    return bytesToHex(blake2b256(encodeDeterministicJSON({ setNumber, parentHash, verdicts })));
}

/**
 * True when the attestation's signature verifies under its attestorPubKey over computeSetAttestationHash.
 * Any malformed field makes it false; it never throws.
 */
export function verifySetAttestation(attestation: SetAttestation): boolean {
    try {
        if (!attestation || typeof attestation.attestorPubKey !== 'string' || attestation.attestorPubKey.length !== 66) {
            return false;
        }
        if (typeof attestation.signature !== 'string' || attestation.signature.length === 0 || !Array.isArray(attestation.verdicts)) {
            return false;
        }
        const hash = computeSetAttestationHash(attestation.setNumber, attestation.parentHash, attestation.verdicts);
        return verify(hash, attestation.signature, attestation.attestorPubKey);
    } catch {
        return false;
    }
}

/**
 * Structural checks of a non-genesis block's parentHash and attestation; the attester's eligibility and the
 * parent itself are checked by the engine against state. Returns the error messages, empty when valid.
 */
function validateAttestation(block: Block): string[] {
    const errors: string[] = [];
    const { parentHash, attestation } = block.header;

    if (typeof parentHash !== 'string' || !HEX_64.test(parentHash)) {
        errors.push('Missing or malformed parentHash');
    }

    if (!attestation || typeof attestation !== 'object') {
        errors.push('Missing set attestation');
        return errors;
    }
    if (!attestation.validatorId || !attestation.attestorPubKey || !attestation.signature || !Array.isArray(attestation.verdicts)) {
        errors.push('Set attestation missing validatorId, attestorPubKey, signature or verdicts');
        return errors;
    }
    if (attestation.parentHash !== parentHash) {
        errors.push(`Set attestation parentHash ${attestation.parentHash} differs from the header parentHash ${parentHash}`);
    }

    const valid = new Set<string>();
    const seen = new Set<string>();
    for (const verdict of attestation.verdicts) {
        if (!verdict || typeof verdict.txid !== 'string' || typeof verdict.valid !== 'boolean') {
            errors.push('Set attestation verdict malformed');
            return errors;
        }
        if (seen.has(verdict.txid)) {
            errors.push(`Set attestation lists txid ${verdict.txid} twice`);
        }
        seen.add(verdict.txid);
        if (verdict.valid) {
            valid.add(verdict.txid);
        }
    }

    if (!verifySetAttestation(attestation)) {
        errors.push(`Invalid set attestation signature from validator ${attestation.validatorId}`);
    }

    for (const tx of block.transactions) {
        const txid = computeTxId(tx);
        if (!valid.has(txid)) {
            errors.push(`Transaction ${txid} is not attested valid in the set attestation`);
        }
    }

    return errors;
}

/**
 * Verify transaction root matches transactions
 */
export function verifyTransactionRoot(block: Block): boolean {
    if (block.transactions.length === 0) {
        return block.header.txRoot === '0'.repeat(64);
    }

    const computedRoot = computeMerkleRoot(block.transactions);
    const isValid = computedRoot === block.header.txRoot;

    if (!isValid) {
        logger.warn('Transaction root verification failed', {
            timestamp: block.header.timestamp,
            expected: block.header.txRoot,
            computed: computedRoot
        });
    }

    return isValid;
}

/**
 * Validate block structure and consensus rules
 * Enhanced with PoC-specific validations
 */
export function validateBlock(block: Block): { valid: boolean; errors: string[] } {
    // Check if this is genesis block
    if (isGenesisBlock(block)) {
        return validateGenesisBlock(block);
    }

    const errors: string[] = [];

    // Check required header fields
    if (!block.header.txRoot) {
        errors.push('Missing transaction root');
    }

    if (!block.header.creatorApproval) {
        errors.push('Missing creator approval');
    } else {
        if (!block.header.creatorApproval.creatorId) {
            errors.push('Missing creator ID');
        }
        if (!block.header.creatorApproval.creatorPubKey) {
            errors.push('Missing creator public key');
        }
        // Signature can be empty initially (before signing)
    }

    // Check timestamp exists and is valid
    if (typeof block.header.timestamp !== 'number') {
        errors.push('Timestamp must be a number');
    } else if (!Number.isInteger(block.header.timestamp) || block.header.timestamp <= 0) {
        errors.push('Timestamp must be a positive integer');
    }
    // Note: Future timestamp validation should be done by consensus layer
    // at the time of block reception, not here in structural validation

    // Validate chainId is present and matches config
    if (!block.header.chainId) {
        errors.push('Missing chainId');
    } else if (block.header.chainId !== ChainId()) {
        errors.push(`ChainId mismatch: expected ${ChainId()}, got ${block.header.chainId}`);
    }

    // Validate version
    if (!block.header.version) {
        errors.push('Missing version');
    } else if (block.header.version !== Version()) {
        errors.push(`Unsupported block version: ${block.header.version}, expected ${Version()}`);
    }

    // Verify transaction root matches
    if (!verifyTransactionRoot(block)) {
        errors.push('Transaction root mismatch');
    }

    // parentHash and the set attestation: present, consistent, signed, and covering every transaction. The
    // creator signature covers both, so it is verified only over a well-formed header
    const attestationErrors = validateAttestation(block);
    errors.push(...attestationErrors);

    // Verify creator signature if present
    if (block.header.creatorApproval?.signature && attestationErrors.length === 0) {
        let creatorSignatureValid = false;
        try {
            creatorSignatureValid = verifyCreatorSignature(block);
        } catch {
            creatorSignatureValid = false;
        }
        if (!creatorSignatureValid) {
            errors.push('Invalid creator signature');
        }
    }

    // Check transaction array
    if (!Array.isArray(block.transactions)) {
        errors.push('Transactions must be an array');
    } else if (block.transactions.length === 0) {
        // Empty blocks are allowed for testing
        logger.debug('Validating empty block');
    }

    return {
        valid: errors.length === 0,
        errors
    };
}

/**
 * Create block index for storage
 */
export function createBlockIndex(block: Block, blockCount: number, hash?: string, stateHash?: string): BlockIndex {
    const index: BlockIndex = {
        hash: hash || '',
        blockCount: blockCount,
        timestamp: block.header.timestamp,
        txCount: block.transactions.length,
        totalValue: getTotalValue(block),
        creatorId: block.header.creatorApproval?.creatorId || ''
    };
    if (stateHash) {
        index.stateHash = stateHash;
    }
    return index;
}

/**
 * Serialize block for storage/transmission
 */
export function serializeBlock(block: Block): Uint8Array {
    return encodeDeterministicJSON({
        header: block.header,
        transactions: block.transactions
    });
}

/**
 * Deserialize block from storage
 */
export function deserializeBlock(data: Uint8Array): Block {
    const json = JSON.parse(Buffer.from(data).toString());
    const block: Block = {
        header: json.header as BlockHeader,
        transactions: json.transactions as Transaction[]
    };
    return block;
}


/**
 * Get block size in bytes
 */
export function getBlockSize(block: Block): number {
    return serializeBlock(block).length;
}

// ============= Genesis Block Functions =============

/**
 * Check if a block is the genesis block
 * @param block - Block to check
 * @returns true if this is the genesis block
 */
export function isGenesisBlock(block: Block): boolean {
    // Genesis block has fixed timestamp and creator
    return block.header.creatorApproval.creatorId === GENESIS_CREATOR.creatorId &&
           block.header.creatorApproval.creatorPubKey === GENESIS_CREATOR.creatorPubKey &&
           block.header.creatorApproval.signature === GENESIS_CREATOR.signature;
}

/**
 * Create the genesis block with fixed values
 * @param transactions - Array of genesis transactions
 * @returns Genesis block with proper fixed values
 */
export function createGenesisBlock(transactions: Transaction[], genesisTimestamp: number): GenesisBlock {
    // The genesis block holds exactly the genesis policy transaction
    if (transactions.length !== 1) {
        throw new Error(`Invalid genesis block: expected 1 genesis transaction, got ${transactions.length}`);
    }
    for (const tx of transactions) {
        if (tx.type !== TxType.GENESIS) {
            throw new Error(`Invalid transaction type in genesis block: ${tx.type}`);
        }
        if (tx.from !== GENESIS_FROM) {
            throw new Error(`Invalid sender in genesis transaction: ${tx.from}`);
        }
        if (tx.timestamp !== genesisTimestamp) {
            throw new Error(`Invalid timestamp in genesis transaction: ${tx.timestamp}`);
        }
    }

    // Create genesis block header with fixed values
    const header: GenesisBlockheader = {
        chainId: ChainId(),
        version: Version(),
        txRoot: computeMerkleRoot(transactions),
        timestamp: genesisTimestamp,
        parentHash: GENESIS_PARENT_HASH,
        attestation: GENESIS_ATTESTATION,
        creatorApproval: GENESIS_CREATOR
    };

    const genesisBlock: GenesisBlock = {
        header,
        transactions
    };

    //logger.info('Created genesis block', {
    //    chainId: header.chainId,
    //    txCount: transactions.length,
    //    txRoot: header.txRoot
    //});

    return genesisBlock;
}

/**
 * Validate genesis block with special rules
 * @param block - Block to validate as genesis
 * @returns Validation result with any errors
 */
export function validateGenesisBlock(block: Block): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    // Validate creator approval
    const creator = block.header.creatorApproval;
    if (creator.creatorId !== GENESIS_CREATOR.creatorId ||
        creator.creatorPubKey !== GENESIS_CREATOR.creatorPubKey ||
        creator.signature !== GENESIS_CREATOR.signature) {
        errors.push('Genesis block must have GENESIS_CREATOR approval (all "0" values)');
    }

    // The genesis block has no parent and no set attestation: both are the fixed constants
    if (block.header.parentHash !== GENESIS_PARENT_HASH) {
        errors.push('Genesis block must have GENESIS_PARENT_HASH as parentHash');
    }
    if (Buffer.compare(encodeDeterministicJSON(block.header.attestation), encodeDeterministicJSON(GENESIS_ATTESTATION)) !== 0) {
        errors.push('Genesis block must have GENESIS_ATTESTATION as attestation');
    }

    // Exactly one transaction: the genesis policy transaction, whose policy is the published one of this node's config
    if (block.transactions.length !== 1) {
        errors.push(`Genesis block must hold exactly 1 transaction, got ${block.transactions.length}`);
    }

    // Validate all transactions
    for (let i = 0; i < block.transactions.length; i++) {
        const tx = block.transactions[i];

        // Check transaction type
        if (tx.type !== TxType.GENESIS) {
            errors.push(`Transaction ${i}: Invalid type ${tx.type} in genesis block`);
        } else if (!(tx as GenesisPolicyTx).policy || !matchesConfiguredPolicy((tx as GenesisPolicyTx).policy)) {
            errors.push(`Transaction ${i}: the genesis bootstrap policy differs from the published policy in this node config`);
        }

        // Check sender
        if (tx.from !== GENESIS_FROM) {
            errors.push(`Transaction ${i}: Must have GENESIS_FROM as sender, got ${tx.from}`);
        }

        // Check timestamp
        if (!Number.isInteger(block.header.timestamp) || block.header.timestamp <= 0) {
            errors.push(`Genesis block timestamp must be a positive integer, got ${block.header.timestamp}`);
        }

        if (tx.timestamp !== block.header.timestamp) {
            errors.push(`Transaction ${i}: timestamp ${tx.timestamp} must equal the genesis block timestamp ${block.header.timestamp}`);
        }

        // Check signature
        if (tx.signature.length !== 1 ||
            tx.signature[0].publickey !== GENESIS_TX_SIGNATURE.publickey ||
            tx.signature[0].signature !== GENESIS_TX_SIGNATURE.signature) {
            errors.push(`Transaction ${i}: Must have GENESIS_TX_SIGNATURE`);
        }
    }

    // Verify merkle root
    if (!verifyTransactionRoot(block)) {
        errors.push('Genesis block transaction root mismatch');
    }

    // Check required header fields
    if (!block.header.txRoot) {
        errors.push('Missing transaction root in genesis block');
    }

    if (!block.header.chainId) {
        errors.push('Missing chainId in genesis block');
    }

    if (!block.header.version) {
        errors.push('Missing version in genesis block');
    }

    return {
        valid: errors.length === 0,
        errors
    };
}

// ============= Block Creation Functions =============

/**
 * Create a new block with transactions
 * Public service method that encapsulates all business logic
 *
 * @param transactions - Array of transactions to include in the block
 * @param creatorId - ID of the block creator
 * @param parentHash - Hash of the block this one follows
 * @param attestation - The set attestation the transactions were checked under
 * @returns Unsigned block ready for signing
 */
export function createBlock(
    transactions: Transaction[],
    creatorId: string,
    parentHash: string,
    attestation: SetAttestation
): Block {
    return createBlockInternal(transactions, creatorId, parentHash, attestation);
}

/**
 * Internal: Create a block structure
 * All domain details are handled internally
 */
function createBlockInternal(
    transactions: Transaction[],
    creatorId: string,
    parentHash: string,
    attestation: SetAttestation
): Block {
    if (transactions.length === 0) {
        throw new Error('Block must have at least one transaction');
    }

    const creatorApproval: CreatorApproval = {
        creatorId,
        creatorPubKey: '',
        signature: '' // To be filled by signBlockAsCreator
    };

    // Business logic: timestamp is always current time
    const timestamp = Date.now();

    const header: BlockHeader = {
        chainId: ChainId(),
        version: Version(),
        txRoot: computeMerkleRoot(transactions),
        timestamp,
        parentHash,
        attestation,
        creatorApproval
    };

    return {
        header,
        transactions
    };
}

// ============= Factory Functions =============

/**
 * Create an empty block (for testing only)
 * All business logic handled internally
 */
export function createEmptyBlock(): Block {
    const approval: CreatorApproval = {
        creatorId: '',
        creatorPubKey: '',
        signature: ''
    };

    const header: BlockHeader = {
        chainId: ChainId(),
        version: Version(),
        txRoot: '0'.repeat(64),
        timestamp: Date.now(),
        parentHash: GENESIS_PARENT_HASH,
        attestation: GENESIS_ATTESTATION,
        creatorApproval: approval
    };

    const block: Block = {
        header,
        transactions: []
    };

    return block;
}

/**
 * Create a signed block with creator approval
 * Service method that hides all business logic from callers
 *
 * @param transactions - Array of transactions to include
 * @param creator - Creator identity with keys
 * @param parentHash - Hash of the block this one follows
 * @param attestation - The set attestation the transactions were checked under
 * @returns Fully signed block ready for broadcast
 */
export function createApprovedBlock(
    transactions: Transaction[],
    creator: NodeIdentity,
    parentHash: string,
    attestation: SetAttestation
): Block {
    if (transactions.length === 0) {
        throw new Error('Cannot create approved block with zero transactions');
    }

    if (!creator.privateKey) {
        throw new Error('Creator private key is required for signing');
    }

    // All business logic is handled internally
    const block = createBlockInternal(
        transactions,
        creator.nodeId,
        parentHash,
        attestation
    );

    // Sign the block
    const signedBlock = signBlockAsCreator(
        block,
        creator.nodeId,
        creator.publicKey,
        creator.privateKey
    );

    //logger.debug('[Block] created approved block', {timestamp: signedBlock.header.timestamp, txCount: signedBlock.transactions.length, totalValue: getTotalValue(signedBlock),creatorId: creator.nodeId});

    return signedBlock;
}
