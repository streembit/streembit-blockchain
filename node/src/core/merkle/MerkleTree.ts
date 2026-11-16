/**
 * MerkleTree.ts - Standard binary Merkle tree implementation
 *
 * QAREADY - This module provides utilities for computing Merkle roots
 * from transaction leaves using blake2b256 hashing.
 *
 * Used by:
 * - consensus/poc/Engine.ts - for computing block merkle roots
 * - consensus/poc/builder/BlockBuilder.ts - for deterministic merkle root calculation
 *
 * Service pattern implementation - no dependency injection
 */

// node/src/core/MerkleTree.ts

import { blake2b256 } from 'streembit-bc-sdk';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { Transaction } from 'streembit-bc-types';

/**
 * Compute Merkle root from an array of leaf hashes
 *
 * @param leaves - Array of 32-byte hashes (Uint8Array)
 * @returns Hex string of the merkle root (64 chars)
 */
export function merkleRootHex(leaves: Uint8Array[]): string {
    if (leaves.length === 0) {
        // Empty tree returns zero hash
        return '0'.repeat(64);
    }

    if (leaves.length === 1) {
        // Single leaf is the root
        return toHex(leaves[0]);
    }

    // Build merkle tree layer by layer
    let currentLayer = leaves;

    while (currentLayer.length > 1) {
        const nextLayer: Uint8Array[] = [];

        for (let i = 0; i < currentLayer.length; i += 2) {
            const left = currentLayer[i];
            const right = currentLayer[i + 1] || left; // Duplicate last node if odd

            // Concatenate and hash
            const combined = concat(left, right);
            const hash = blake2b256(combined);
            nextLayer.push(hash);
        }

        currentLayer = nextLayer;
    }

    return toHex(currentLayer[0]);
}

/**
 * Compute Merkle root from transactions
 *
 * @param transactions - Array of transactions
 * @returns Hex string of the merkle root (64 chars)
 */
export function computeMerkleRoot(transactions: Transaction[]): string {
    if (transactions.length === 0) {
        return '0'.repeat(64);
    }

    // Compute leaf hashes from transactions
    const leaves = transactions.map(tx => {
        // Use canonical deterministic encoding
        const encoded = encodeDeterministicJSON(tx);
        return blake2b256(encoded);
    });

    return merkleRootHex(leaves);
}

/**
 * Compute Merkle root from raw data strings
 *
 * @param data - Array of data strings to hash
 * @returns Hex string of the merkle root (64 chars)
 */
export function computeMerkleRootFromData(data: string[]): string {
    if (data.length === 0) {
        return '0'.repeat(64);
    }

    // Convert strings to leaf hashes
    const leaves = data.map(item => {
        const bytes = Buffer.from(item, 'utf8');
        return blake2b256(bytes);
    });

    return merkleRootHex(leaves);
}

/**
 * Build a complete Merkle tree and return all layers
 * Useful for generating proofs
 *
 * @param leaves - Array of 32-byte leaf hashes
 * @returns Array of layers, where layers[0] = leaves, layers[n] = root
 */
export function buildMerkleTree(leaves: Uint8Array[]): Uint8Array[][] {
    if (leaves.length === 0) {
        return [];
    }

    const layers: Uint8Array[][] = [leaves];

    while (layers[layers.length - 1].length > 1) {
        const currentLayer = layers[layers.length - 1];
        const nextLayer: Uint8Array[] = [];

        for (let i = 0; i < currentLayer.length; i += 2) {
            const left = currentLayer[i];
            const right = currentLayer[i + 1] || left;

            const combined = concat(left, right);
            const hash = blake2b256(combined);
            nextLayer.push(hash);
        }

        layers.push(nextLayer);
    }

    return layers;
}

/**
 * Generate a Merkle proof for a specific leaf
 *
 * @param leafIndex - Index of the leaf to prove
 * @param leaves - All leaf hashes
 * @returns Array of sibling hashes forming the proof path
 */
export function getMerkleProof(leafIndex: number, leaves: Uint8Array[]): Uint8Array[] {
    if (leafIndex < 0 || leafIndex >= leaves.length) {
        throw new Error(`Leaf index ${leafIndex} out of range (${leaves.length} leaves)`);
    }

    const layers = buildMerkleTree(leaves);
    const proof: Uint8Array[] = [];
    let index = leafIndex;

    // Walk up the tree collecting sibling hashes
    for (let i = 0; i < layers.length - 1; i++) {
        const layer = layers[i];
        const isRightNode = index % 2 === 1;
        const siblingIndex = isRightNode ? index - 1 : index + 1;

        if (siblingIndex < layer.length) {
            proof.push(layer[siblingIndex]);
        } else {
            // If no sibling, duplicate self (for odd-length layers)
            proof.push(layer[index]);
        }

        index = Math.floor(index / 2);
    }

    return proof;
}

/**
 * Verify a Merkle proof
 *
 * @param leaf - The leaf hash to verify
 * @param proof - Array of sibling hashes
 * @param root - Expected root hash
 * @param leafIndex - Index of the leaf in the tree
 * @returns True if proof is valid
 */
export function verifyMerkleProof(
    leaf: Uint8Array,
    proof: Uint8Array[],
    root: Uint8Array,
    leafIndex: number
): boolean {
    let computedHash = leaf;
    let index = leafIndex;

    for (const proofElement of proof) {
        const isRightNode = index % 2 === 1;

        const combined = isRightNode
            ? concat(proofElement, computedHash)
            : concat(computedHash, proofElement);

        computedHash = blake2b256(combined);
        index = Math.floor(index / 2);
    }

    return toHex(computedHash) === toHex(root);
}

/**
 * Compute Merkle root from hex strings
 *
 * @param hexLeaves - Array of hex strings (e.g., tx hashes)
 * @returns Hex string of the merkle root
 */
export function merkleRootFromHexStrings(hexLeaves: string[]): string {
    if (hexLeaves.length === 0) {
        return '0'.repeat(64);
    }

    const leaves = hexLeaves.map(hex => fromHex(hex));
    return merkleRootHex(leaves);
}

// ============ Helper Functions ============

/**
 * Concatenate two byte arrays
 */
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
    const result = new Uint8Array(a.length + b.length);
    result.set(a, 0);
    result.set(b, a.length);
    return result;
}

/**
 * Convert bytes to hex string
 */
function toHex(bytes: Uint8Array): string {
    return Array.from(bytes)
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

/**
 * Convert hex string to bytes
 */
function fromHex(hex: string): Uint8Array {
    const str = hex.startsWith('0x') ? hex.slice(2) : hex;
    if (str.length % 2 !== 0) {
        throw new Error(`Invalid hex string: ${hex}`);
    }

    const bytes = new Uint8Array(str.length / 2);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(str.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
}

