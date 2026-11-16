/**
 * Hashing utilities that stay in the node: Merkle root and hash chain.
 * The hash functions themselves come from streembit-bc-sdk.
 */
import { blake2b256 } from 'streembit-bc-sdk';


/**
 * Compute merkle root from transaction hashes
 * Used for transaction merkle root in blocks
 * 
 * @param hashes - Array of 32-byte hashes as Uint8Array
 * @returns 32-byte merkle root as Uint8Array
 */
export function merkleRoot(hashes: Uint8Array[]): Uint8Array {
  if (hashes.length === 0) {
    // Empty merkle root - all zeros
    return new Uint8Array(32);
  }
  
  if (hashes.length === 1) {
    return hashes[0];
  }
  
  let level = [...hashes];
  
  while (level.length > 1) {
    const nextLevel: Uint8Array[] = [];
    
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] || left; // Duplicate last if odd
      
      // Concatenate left and right
      const combined = new Uint8Array(64);
      combined.set(left, 0);
      combined.set(right, 32);
      
      // Hash the combined data with Blake2b-256
      const hash = blake2b256(combined);
      nextLevel.push(hash);
    }
    
    level = nextLevel;
  }
  
  return level[0];
}

/**
 * Create a hash chain (for future use in time-lock puzzles)
 * 
 * @param seed - Initial seed value
 * @param iterations - Number of hash iterations
 * @returns Final hash after all iterations
 */
export function hashChain(seed: Uint8Array, iterations: number): Uint8Array {
  let current = seed;
  for (let i = 0; i < iterations; i++) {
    current = blake2b256(current);
  }
  return current;
}
