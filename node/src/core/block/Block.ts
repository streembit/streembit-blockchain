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
 * The first block carries GENESIS_PARENT_HASH as its parentHash.
 *
 * The attestation and the creator approval are carried in their compact form: each names its signer's address and
 * its signature hash. The public keys and the signatures themselves are in the detached collection beside the
 * block, and every check of a signature here takes that collection.
 */

import { Block, BlockHeader, BlockIndex, CreatorApproval } from 'streembit-bc-types';
import type { DetachedSignatures, SetAttestation, SetVerdict, SignerPublicKey, TxSignParam } from 'streembit-bc-types';
import { Transaction } from 'streembit-bc-types';
import { encodeDeterministicJSON, blake2b256, bytesToHex, verify, computeTxId, resolveEnvelope } from 'streembit-bc-sdk';
import { computeBlockHash, getTotalValue, createCreatorSignaturePreimage, signBlockAsCreator, verifyCreatorSignature } from 'streembit-bc-sdk';
import { logger } from '../../common/util/logger';
import { computeMerkleRoot } from '../merkle/MerkleTree';
import { ChainId, Version } from '../../common/services/config';


// ============= Block hash and creator signature (streembit-bc-sdk) =============
// The block hash, the total value, the creator signature preimage, signing and verification are implemented
// once in streembit-bc-sdk (block.ts) and shared with the validators and the read mirror; re-exported here so
// the engine, the peer mesh and the synchronizer keep importing them from this module.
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
 * True when the attestation, as it is carried in its compact form, resolves from the detached collection and its
 * signature verifies with the supplied public key over computeSetAttestationHash. False when its key or its
 * signatures are not supplied or do not give the address or the hash it names. Any malformed field makes it
 * false; it never throws.
 */
export function verifySetAttestation(attestation: SetAttestation, detached: DetachedSignatures): boolean {
    try {
        if (!attestation || !Array.isArray(attestation.publickey) || !Array.isArray(attestation.signature) || !Array.isArray(attestation.verdicts)) {
            return false;
        }
        const hash = computeSetAttestationHash(attestation.setNumber, attestation.parentHash, attestation.verdicts);
        const envelope = resolveEnvelope({ keysource: attestation.keysource, publickey: attestation.publickey, scheme: attestation.scheme, signature: attestation.signature, signaturesource: attestation.signaturesource }, detached);
        return verify(hash, envelope);
    } catch {
        return false;
    }
}

/**
 * Structural checks of a block's parentHash and attestation; the attester's eligibility and the
 * parent itself are checked by the engine against state. Returns the error messages, empty when valid.
 */
function validateAttestation(block: Block, detached: DetachedSignatures): string[] {
    const errors: string[] = [];
    const { parentHash, attestation } = block.header;

    if (typeof parentHash !== 'string' || !HEX_64.test(parentHash)) {
        errors.push('Missing or malformed parentHash');
    }

    if (!attestation || typeof attestation !== 'object') {
        errors.push('Missing set attestation');
        return errors;
    }
    if (!attestation.validatorId || !Array.isArray(attestation.publickey) || attestation.publickey.length === 0 || !Array.isArray(attestation.signature) || attestation.signature.length === 0 || !Array.isArray(attestation.verdicts)) {
        errors.push('Set attestation missing validatorId, publickey, signature or verdicts');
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

    if (!verifySetAttestation(attestation, detached)) {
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
 * detached: the public keys and signatures beside the block, which its attestation and creator approval name
 */
export function validateBlock(block: Block, detached: DetachedSignatures): { valid: boolean; errors: string[] } {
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
        if (!Array.isArray(block.header.creatorApproval.publickey) || block.header.creatorApproval.publickey.length === 0) {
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
    const attestationErrors = validateAttestation(block, detached);
    errors.push(...attestationErrors);

    // Verify creator signature if present
    if (block.header.creatorApproval?.signature?.length && attestationErrors.length === 0) {
        let creatorSignatureValid = false;
        try {
            creatorSignatureValid = verifyCreatorSignature(block, detached);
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

// ============= Block Creation Functions =============

/**
 * Create a new block with transactions
 * Public service method that encapsulates all business logic
 *
 * @param transactions - Array of transactions to include in the block
 * @param creatorId - ID of the block creator
 * @param parentHash - Hash of the block this one follows
 * @param attestation - The set attestation the transactions were checked under
 * @param creatorKey - The public key the creator will sign the block with
 * @returns Unsigned block ready for signing
 */
export function createBlock(
    transactions: Transaction[],
    creatorId: string,
    parentHash: string,
    attestation: SetAttestation,
    creatorKey: SignerPublicKey
): Block {
    return createBlockInternal(transactions, creatorId, parentHash, attestation, creatorKey);
}

/**
 * Internal: Create a block structure
 * All domain details are handled internally
 */
function createBlockInternal(
    transactions: Transaction[],
    creatorId: string,
    parentHash: string,
    attestation: SetAttestation,
    creatorKey: SignerPublicKey
): Block {
    if (transactions.length === 0) {
        throw new Error('Block must have at least one transaction');
    }

    const creatorApproval: CreatorApproval = {
        creatorId,
        keysource: creatorKey.keysource,
        publickey: creatorKey.publickey,
        scheme: creatorKey.scheme,
        signature: [], // To be filled by signBlockAsCreator
        signaturesource: 'signature'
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

/**
 * Create a signed block with creator approval
 * Service method that hides all business logic from callers
 *
 * @param transactions - Array of transactions to include
 * @param creatorId - ID of the block creator
 * @param creatorKey - The key pair the creator signs the block with
 * @param parentHash - Hash of the block this one follows
 * @param attestation - The set attestation the transactions were checked under
 * @returns Fully signed block ready for broadcast, its creator approval in the compact form, with the detached
 *          part that holds the creator's public key and signatures
 */
export async function createApprovedBlock(
    transactions: Transaction[],
    creatorId: string,
    creatorKey: TxSignParam,
    parentHash: string,
    attestation: SetAttestation
): Promise<{ block: Block; detached: DetachedSignatures }> {
    if (transactions.length === 0) {
        throw new Error('Cannot create approved block with zero transactions');
    }

    if (!creatorKey.keysecret) {
        throw new Error('The secret of the creator key is required for signing');
    }

    // All business logic is handled internally
    const block = createBlockInternal(
        transactions,
        creatorId,
        parentHash,
        attestation,
        creatorKey
    );

    // Sign the block
    const signedBlock = await signBlockAsCreator(
        block,
        creatorId,
        creatorKey
    );

    //logger.debug('[Block] created approved block', {timestamp: signedBlock.header.timestamp, txCount: signedBlock.transactions.length, totalValue: getTotalValue(signedBlock),creatorId: creator.nodeId});

    return signedBlock;
}
