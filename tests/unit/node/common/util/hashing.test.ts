/**
 * Unit tests for common/util/hashing.ts
 * Tests the service pattern implementation of hashing utilities
 */

import { describe, it, expect } from '../../../../helper';


import { blake2b256 } from 'streembit-bc-sdk';
import { merkleRoot, hashChain } from '../../../../../node/src/common/util/hashing';

describe('Hashing Utilities - Service Pattern', () => {
  
  describe('merkleRoot', () => {
    it('should return empty root (all zeros) for empty array', () => {
      const hashes: Uint8Array[] = [];
      const root = merkleRoot(hashes);
      
      expect(root).toBeInstanceOf(Uint8Array);
      expect(root.length).toBe(32);
      expect(root.every(b => b === 0)).toBe(true);
    });

    it('should return same hash for single element', () => {
      const hash = blake2b256(new TextEncoder().encode('tx1'));
      const root = merkleRoot([hash]);
      
      expect(root).toEqual(hash);
    });

    it('should compute merkle root for two elements', () => {
      const hash1 = blake2b256(new TextEncoder().encode('tx1'));
      const hash2 = blake2b256(new TextEncoder().encode('tx2'));
      const root = merkleRoot([hash1, hash2]);
      
      expect(root).toBeInstanceOf(Uint8Array);
      expect(root.length).toBe(32);
      
      // Verify it's the hash of concatenated hashes
      const combined = new Uint8Array(64);
      combined.set(hash1, 0);
      combined.set(hash2, 32);
      const expected = blake2b256(combined);
      
      expect(root).toEqual(expected);
    });

    it('should handle odd number of elements by duplicating last', () => {
      const hash1 = blake2b256(new TextEncoder().encode('tx1'));
      const hash2 = blake2b256(new TextEncoder().encode('tx2'));
      const hash3 = blake2b256(new TextEncoder().encode('tx3'));
      
      const root = merkleRoot([hash1, hash2, hash3]);
      
      expect(root).toBeInstanceOf(Uint8Array);
      expect(root.length).toBe(32);
    });

    it('should produce consistent merkle root', () => {
      const hashes = [
        blake2b256(new TextEncoder().encode('tx1')),
        blake2b256(new TextEncoder().encode('tx2')),
        blake2b256(new TextEncoder().encode('tx3')),
        blake2b256(new TextEncoder().encode('tx4'))
      ];
      
      const root1 = merkleRoot(hashes);
      const root2 = merkleRoot(hashes);
      
      expect(root1).toEqual(root2);
    });
  });

  describe('hashChain', () => {
    it('should apply hash N times', () => {
      const seed = new TextEncoder().encode('seed');
      const result = hashChain(seed, 3);
      
      // Manually compute 3 iterations
      let expected = blake2b256(seed);
      expected = blake2b256(expected);
      expected = blake2b256(expected);
      
      expect(result).toEqual(expected);
    });

    it('should return seed for 0 iterations', () => {
      const seed = new TextEncoder().encode('seed');
      const result = hashChain(seed, 0);
      
      expect(result).toEqual(seed);
    });

    it('should handle large iterations', () => {
      const seed = new TextEncoder().encode('seed');
      const result = hashChain(seed, 100);
      
      expect(result).toBeInstanceOf(Uint8Array);
      expect(result.length).toBe(32);
    });
  });
});
