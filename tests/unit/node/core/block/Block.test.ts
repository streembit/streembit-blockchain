// node/tests/unit/core/block/Block.test.ts
// Block structure, hash, index, serialization; and the structural checks of a block's set attestation: a bad signature, a transaction not attested valid,
// an attestation for another parent, a duplicate verdict are refused, a block built by createApprovedBlock from
// a validator's attestation passes.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import {
    createApprovedBlock,
    getTotalValue,
    createBlockIndex,
    serializeBlock,
    deserializeBlock,
    getBlockSize,
    validateBlock,
    computeBlockHash,
    computeSetAttestationHash,
    verifySetAttestation
} from '../../../../../node/src/core/block/Block';
import { attesterFeeAddress } from '../../../../../node/src/consensus/validators/ValidatorService';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { Block, GENESIS_PARENT_HASH, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import { Transaction, TxType, SetAttestation } from 'streembit-bc-types';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { AssetId } from 'streembit-bc-types';
import { createKeyPair, createUserAddress, buildTransferTx, computeTxId } from 'streembit-bc-sdk';
import type { TransactionSignature } from 'streembit-bc-types';

const PARENT = 'ab'.repeat(32);
const SENDER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
const RECEIVER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));

/** A signature envelope without a key and without a signature, for the blocks that only need a header */
const NO_SIGNATURE: TransactionSignature = { keysource: 'key', publickey: [], scheme: SCHEME_ED25519_MLDSA65, signature: [], signaturesource: 'signature' };
/** A signature envelope of placeholder texts, for the totals */
const MOCK_SIGNATURE: TransactionSignature = { keysource: 'key', publickey: ['pubkey'], scheme: SCHEME_ED25519_MLDSA65, signature: ['sig'], signaturesource: 'signature' };

/** An attestation without verdicts, for the blocks that only need a header */
const EMPTY_ATTESTATION: SetAttestation = { setNumber: 0, parentHash: GENESIS_PARENT_HASH, validatorId: '', verdicts: [], ...NO_SIGNATURE };

/** A block without transactions and without a creator signature */
function emptyBlock(): Block {
    return {
        header: { chainId: ChainId(), version: Version(), txRoot: '0'.repeat(64), timestamp: Date.now(), parentHash: GENESIS_PARENT_HASH, attestation: EMPTY_ATTESTATION, creatorApproval: { creatorId: '', ...NO_SIGNATURE } },
        transactions: []
    };
}

function transfer(sequence: number): Transaction {
    return buildTransferTx({ from: SENDER, to: RECEIVER, amount: '3', asset: AssetId.SBRIT, sequence, timestamp: 1760700000000 + sequence });
}

describe('Block', () => {
    beforeAll(() => {
        setupTests('block');
    });

    afterAll(() => {
        cleanupTestEnvironment('block');
    });

    describe('Exported Functions', () => {
        it('computeBlockHash exists and returns string', () => {
            const block = emptyBlock();
            const hash = computeBlockHash(block);

            expect(typeof hash).toBe('string');
            expect(hash.length).toBeGreaterThan(0);
        });

        it('getTotalValue exists and calculates total', () => {
            const block = emptyBlock();
            const total = getTotalValue(block);

            expect(typeof total).toBe('string');
            expect(total).toBe('0');
        });

        it('getTotalValue calculates sum of transaction amounts', () => {
            const mockTx1: Transaction = {
                type: TxType.TRANSFER,
                version: Version(),
                chainId: ChainId(),
                from: 'SAddr1',
                to: 'SAddr2',
                amount: '10.5',
                asset: AssetId.SBRIT,
                timestamp: Date.now(),
                sequence: 1,
                salt: 'salt1',
                signature: [MOCK_SIGNATURE]
            };

            const mockTx2: Transaction = {
                type: TxType.TRANSFER,
                version: Version(),
                chainId: ChainId(),
                from: 'SAddr1',
                to: 'SAddr3',
                amount: '5.25',
                asset: AssetId.SBRIT,
                timestamp: Date.now(),
                sequence: 2,
                salt: 'salt2',
                signature: [MOCK_SIGNATURE]
            };

            const block: Block = {
                header: {
                    chainId: ChainId(),
                    version: Version(),
                    txRoot: '0'.repeat(64),
                    timestamp: Date.now(),
                    parentHash: PARENT,
                    attestation: EMPTY_ATTESTATION,
                    creatorApproval: {
                        creatorId: 'creator1',
                        ...MOCK_SIGNATURE
                    }
                },
                transactions: [mockTx1, mockTx2]
            };

            const total = getTotalValue(block);
            expect(total).toBe('15.75');
        });

        it('createBlockIndex exists and returns index structure', () => {
            const block = emptyBlock();
            const index = createBlockIndex(block, 1, 'blockhash123');

            expect(index).toBeDefined();
            expect(index.hash).toBe('blockhash123');
            expect(index.blockCount).toBe(1);
            expect(typeof index.timestamp).toBe('number');
            expect(typeof index.txCount).toBe('number');
            expect(typeof index.totalValue).toBe('string');
            expect(typeof index.creatorId).toBe('string');
        });

        it('serializeBlock and deserializeBlock roundtrip works', () => {
            const originalBlock = emptyBlock();
            const serialized = serializeBlock(originalBlock);

            expect(serialized).toBeDefined();
            expect(serialized instanceof Uint8Array).toBe(true);

            const deserialized = deserializeBlock(serialized);

            expect(deserialized).toBeDefined();
            expect(deserialized.header).toBeDefined();
            expect(deserialized.transactions).toBeDefined();
            expect(deserialized.header.chainId).toBe(originalBlock.header.chainId);
            expect(deserialized.header.version).toBe(originalBlock.header.version);
            expect(deserialized.header.attestation).toEqual(originalBlock.header.attestation);
        });

        it('getBlockSize exists and returns number', () => {
            const block = emptyBlock();
            const size = getBlockSize(block);

            expect(typeof size).toBe('number');
            expect(size).toBeGreaterThan(0);
        });

        it('validateBlock exists and returns validation result structure', () => {
            const block = emptyBlock();
            const result = validateBlock(block);

            expect(result).toBeDefined();
            expect(typeof result.valid).toBe('boolean');
            expect(Array.isArray(result.errors)).toBe(true);
        });
    });

    describe('set attestation in the header', () => {
        const validatorKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const validator = new Validator('validator1', validatorKeys);
        const creatorKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const txs = [transfer(1), transfer(2)];
        let attestation: SetAttestation;

        beforeAll(async () => {
            attestation = await validator.signSet(5, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true })));
        });

        function signedBlock(a: SetAttestation = attestation, parentHash: string = PARENT, transactions: Transaction[] = txs): Promise<Block> {
            return createApprovedBlock(transactions, 'creator1', creatorKeys, parentHash, a);
        }

        it('a block built from a validator attestation passes the structural checks', async () => {
            const block = await signedBlock();
            expect(block.header.parentHash).toBe(PARENT);
            expect(block.header.attestation).toEqual(attestation);
            expect(validateBlock(block)).toEqual({ valid: true, errors: [] });
            expect(await attesterFeeAddress(block.header.attestation)).toBe(createUserAddress(validatorKeys));
        });

        it('the attestation hash covers the set number, the parent and the ordered verdicts', () => {
            const verdicts = txs.map(t => ({ txid: computeTxId(t), valid: true }));
            const hash = computeSetAttestationHash(5, PARENT, verdicts);
            expect(hash).toHaveLength(64);
            expect(computeSetAttestationHash(6, PARENT, verdicts)).not.toBe(hash);
            expect(computeSetAttestationHash(5, 'cd'.repeat(32), verdicts)).not.toBe(hash);
            expect(computeSetAttestationHash(5, PARENT, [verdicts[1], verdicts[0]])).not.toBe(hash);
            expect(verifySetAttestation(attestation)).toBe(true);
        });

        it('refuses a tampered attestation signature', async () => {
            const tampered = { ...attestation, signature: [(attestation.signature[0][0] === 'A' ? 'B' : 'A') + attestation.signature[0].slice(1)] };
            const result = validateBlock(await signedBlock(tampered));
            expect(result.valid).toBe(false);
            expect(result.errors).toContain('Invalid set attestation signature from validator validator1');
        });

        it('refuses a transaction that is not attested valid', async () => {
            const extra = transfer(3);
            const result = validateBlock(await signedBlock(attestation, PARENT, [...txs, extra]));
            expect(result.valid).toBe(false);
            expect(result.errors).toContain(`Transaction ${computeTxId(extra)} is not attested valid in the set attestation`);

            const refused = await validator.signSet(5, PARENT, [{ txid: computeTxId(txs[0]), valid: true }, { txid: computeTxId(txs[1]), valid: false }]);
            const refusedResult = validateBlock(await signedBlock(refused));
            expect(refusedResult.errors).toContain(`Transaction ${computeTxId(txs[1])} is not attested valid in the set attestation`);
        });

        it('refuses an attestation for another parent and a duplicate verdict', async () => {
            const otherParent = validateBlock(await signedBlock(attestation, 'cd'.repeat(32)));
            expect(otherParent.errors).toContain(`Set attestation parentHash ${PARENT} differs from the header parentHash ${'cd'.repeat(32)}`);

            const txid = computeTxId(txs[0]);
            const duplicate = await validator.signSet(5, PARENT, [{ txid, valid: true }, { txid, valid: true }, { txid: computeTxId(txs[1]), valid: true }]);
            expect(validateBlock(await signedBlock(duplicate)).errors).toContain(`Set attestation lists txid ${txid} twice`);
        });

        it('a missing or malformed attestation is reported', async () => {
            const block = await signedBlock();
            const missing = { ...block, header: { ...block.header, attestation: undefined as unknown as SetAttestation } };
            expect(validateBlock(missing).errors).toContain('Missing set attestation');
            const malformed = { ...block, header: { ...block.header, parentHash: 'xyz' } };
            expect(validateBlock(malformed).errors).toContain('Missing or malformed parentHash');
        });

        it('the fees go to the attesting validator address', async () => {
            const other = createKeyPair(SCHEME_ED25519_MLDSA65);
            expect(await attesterFeeAddress({ ...attestation, publickey: other.publickey })).toBe(createUserAddress(other));
        });
    });
});
