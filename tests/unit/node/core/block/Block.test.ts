// node/tests/unit/core/block/Block.test.ts
// Block structure, hash, index, serialization; the genesis block's fixed parentHash and attestation; and the
// structural checks of a non-genesis block's set attestation: a bad signature, a transaction not attested valid,
// an attestation for another parent, a duplicate verdict are refused, a block built by createApprovedBlock from
// a validator's attestation passes.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import {
    createEmptyBlock,
    createApprovedBlock,
    createGenesisBlock,
    isGenesisBlock,
    getTotalValue,
    createBlockIndex,
    serializeBlock,
    deserializeBlock,
    getBlockSize,
    validateBlock,
    validateGenesisBlock,
    computeBlockHash,
    computeSetAttestationHash,
    verifySetAttestation
} from '../../../../../node/src/core/block/Block';
import { attesterFeeAddress } from '../../../../../node/src/consensus/validators/ValidatorService';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { Block, GENESIS_CREATOR, GENESIS_PARENT_HASH, GENESIS_ATTESTATION } from 'streembit-bc-types';
import { Transaction, TxType, SetAttestation, GENESIS_FROM, GENESIS_SALT, GENESIS_TX_SIGNATURE } from 'streembit-bc-types';
import { ChainId, Version, GetBootstrapPolicy } from '../../../../../node/src/common/services/config';
import { AssetId } from 'streembit-bc-types';
import { generateKeyPair, createUserAddress, buildTransferTx, computeTxId } from 'streembit-bc-sdk';
import type { NodeIdentity } from 'streembit-bc-types';

const PARENT = 'ab'.repeat(32);
const SENDER = createUserAddress(generateKeyPair().publicKey);
const RECEIVER = createUserAddress(generateKeyPair().publicKey);

function transfer(sequence: number): Transaction {
    return buildTransferTx({ chainId: 1337, version: 1, from: SENDER, to: RECEIVER, amount: '3', asset: AssetId.SBRIT, sequence, timestamp: 1760700000000 + sequence });
}

describe('Block', () => {
    beforeAll(() => {
        setupTests('block');
    });

    afterAll(() => {
        cleanupTestEnvironment('block');
    });

    describe('Exported Functions', () => {
        it('createEmptyBlock exists and returns block structure', () => {
            const block = createEmptyBlock();

            expect(block).toBeDefined();
            expect(block.header).toBeDefined();
            expect(block.transactions).toBeDefined();
            expect(Array.isArray(block.transactions)).toBe(true);
            expect(block.transactions.length).toBe(0);
            expect(block.header.chainId).toBe(ChainId());
            expect(block.header.version).toBe(Version());
            expect(block.header.txRoot).toBe('0'.repeat(64));
            expect(block.header.parentHash).toBe(GENESIS_PARENT_HASH);
            expect(block.header.attestation).toEqual(GENESIS_ATTESTATION);
        });

        it('computeBlockHash exists and returns string', () => {
            const block = createEmptyBlock();
            const hash = computeBlockHash(block);

            expect(typeof hash).toBe('string');
            expect(hash.length).toBeGreaterThan(0);
        });

        it('getTotalValue exists and calculates total', () => {
            const block = createEmptyBlock();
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
                signature: [{ publickey: 'pubkey', signature: 'sig' }]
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
                signature: [{ publickey: 'pubkey', signature: 'sig' }]
            };

            const block: Block = {
                header: {
                    chainId: ChainId(),
                    version: Version(),
                    txRoot: '0'.repeat(64),
                    timestamp: Date.now(),
                    parentHash: PARENT,
                    attestation: GENESIS_ATTESTATION,
                    creatorApproval: {
                        creatorId: 'creator1',
                        creatorPubKey: 'pubkey',
                        signature: 'sig'
                    }
                },
                transactions: [mockTx1, mockTx2]
            };

            const total = getTotalValue(block);
            expect(total).toBe('15.75');
        });

        it('createBlockIndex exists and returns index structure', () => {
            const block = createEmptyBlock();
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
            const originalBlock = createEmptyBlock();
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
            const block = createEmptyBlock();
            const size = getBlockSize(block);

            expect(typeof size).toBe('number');
            expect(size).toBeGreaterThan(0);
        });

        it('validateBlock exists and returns validation result structure', () => {
            const block = createEmptyBlock();
            const result = validateBlock(block);

            expect(result).toBeDefined();
            expect(typeof result.valid).toBe('boolean');
            expect(Array.isArray(result.errors)).toBe(true);
        });
    });

    describe('isGenesisBlock', () => {
        it('identifies genesis block correctly', () => {
            const genesisBlock: Block = {
                header: {
                    chainId: ChainId(),
                    version: Version(),
                    txRoot: '0'.repeat(64),
                    timestamp: Date.now(),
                    parentHash: GENESIS_PARENT_HASH,
                    attestation: GENESIS_ATTESTATION,
                    creatorApproval: GENESIS_CREATOR
                },
                transactions: []
            };

            expect(isGenesisBlock(genesisBlock)).toBe(true);
        });

        it('identifies non-genesis block correctly', () => {
            const regularBlock = createEmptyBlock();
            expect(isGenesisBlock(regularBlock)).toBe(false);
        });

        it('the genesis block carries the fixed parentHash and attestation, and no fee is paid under them', async () => {
            const timestamp = 1760700000000;
            const policyTx = { version: Version(), chainId: ChainId(), type: TxType.GENESIS, from: GENESIS_FROM, to: GENESIS_FROM, amount: '0', asset: AssetId.SBRIT, sequence: 0, timestamp, salt: GENESIS_SALT, signature: [GENESIS_TX_SIGNATURE], policy: GetBootstrapPolicy(), fee: null } as Transaction;
            const block = createGenesisBlock([policyTx], timestamp);
            expect(block.header.parentHash).toBe(GENESIS_PARENT_HASH);
            expect(block.header.attestation).toEqual(GENESIS_ATTESTATION);
            expect(validateGenesisBlock(block).valid).toBe(true);
            // The placeholder key is recognised before any state is read: no store is configured here
            expect(await attesterFeeAddress(block.header.attestation)).toBe(null);

            const otherParent = { ...block, header: { ...block.header, parentHash: PARENT } };
            expect(validateGenesisBlock(otherParent).errors).toContain('Genesis block must have GENESIS_PARENT_HASH as parentHash');
            const otherAttestation = { ...block, header: { ...block.header, attestation: { ...GENESIS_ATTESTATION, setNumber: 1 } } };
            expect(validateGenesisBlock(otherAttestation).errors).toContain('Genesis block must have GENESIS_ATTESTATION as attestation');

            // A genesis whose policy is not the published one of this node's config is refused
            const otherPolicy = { ...policyTx, policy: { ...GetBootstrapPolicy(), approvalThreshold: 1 } } as Transaction;
            expect(validateGenesisBlock(createGenesisBlock([otherPolicy], timestamp)).errors).toContain('Transaction 0: the genesis bootstrap policy differs from the published policy in this node config');
            expect(() => createGenesisBlock([], timestamp)).toThrow('expected 1 genesis transaction');
        });
    });

    describe('set attestation in the header', () => {
        const validatorKeys = generateKeyPair();
        const validator = new Validator('validator1', validatorKeys.publicKey, validatorKeys.privateKey);
        const creatorKeys = generateKeyPair();
        const creator: NodeIdentity = { nodeId: 'creator1', role: 'creator', publicKey: creatorKeys.publicKey, privateKey: creatorKeys.privateKey } as NodeIdentity;
        const txs = [transfer(1), transfer(2)];
        const attestation: SetAttestation = validator.signSet(5, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true })));

        function signedBlock(a: SetAttestation = attestation, parentHash: string = PARENT, transactions: Transaction[] = txs): Block {
            return createApprovedBlock(transactions, creator, parentHash, a);
        }

        it('a block built from a validator attestation passes the structural checks', async () => {
            const block = signedBlock();
            expect(block.header.parentHash).toBe(PARENT);
            expect(block.header.attestation).toEqual(attestation);
            expect(validateBlock(block)).toEqual({ valid: true, errors: [] });
            expect(await attesterFeeAddress(block.header.attestation)).toBe(createUserAddress(validatorKeys.publicKey));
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

        it('refuses a tampered attestation signature', () => {
            const tampered = { ...attestation, signature: 'ff' + attestation.signature.slice(2) };
            const result = validateBlock(signedBlock(tampered));
            expect(result.valid).toBe(false);
            expect(result.errors).toContain('Invalid set attestation signature from validator validator1');
        });

        it('refuses a transaction that is not attested valid', () => {
            const extra = transfer(3);
            const result = validateBlock(signedBlock(attestation, PARENT, [...txs, extra]));
            expect(result.valid).toBe(false);
            expect(result.errors).toContain(`Transaction ${computeTxId(extra)} is not attested valid in the set attestation`);

            const refused = validator.signSet(5, PARENT, [{ txid: computeTxId(txs[0]), valid: true }, { txid: computeTxId(txs[1]), valid: false }]);
            const refusedResult = validateBlock(signedBlock(refused));
            expect(refusedResult.errors).toContain(`Transaction ${computeTxId(txs[1])} is not attested valid in the set attestation`);
        });

        it('refuses an attestation for another parent and a duplicate verdict', () => {
            const otherParent = validateBlock(signedBlock(attestation, 'cd'.repeat(32)));
            expect(otherParent.errors).toContain(`Set attestation parentHash ${PARENT} differs from the header parentHash ${'cd'.repeat(32)}`);

            const txid = computeTxId(txs[0]);
            const duplicate = validator.signSet(5, PARENT, [{ txid, valid: true }, { txid, valid: true }, { txid: computeTxId(txs[1]), valid: true }]);
            expect(validateBlock(signedBlock(duplicate)).errors).toContain(`Set attestation lists txid ${txid} twice`);
        });

        it('a missing or malformed attestation is reported', () => {
            const block = signedBlock();
            const missing = { ...block, header: { ...block.header, attestation: undefined as unknown as SetAttestation } };
            expect(validateBlock(missing).errors).toContain('Missing set attestation');
            const malformed = { ...block, header: { ...block.header, parentHash: 'xyz' } };
            expect(validateBlock(malformed).errors).toContain('Missing or malformed parentHash');
        });

        it('the fees go to the attesting validator address; the genesis attestation receives none', async () => {
            const other = generateKeyPair();
            expect(await attesterFeeAddress({ ...attestation, attestorPubKey: other.publicKey })).toBe(createUserAddress(other.publicKey));
            expect(await attesterFeeAddress(GENESIS_ATTESTATION)).toBe(null);
        });
    });
});
