// tests/unit/node/core/mint/util.test.ts
// Verifies the SBRIT mint schedule utility: slot arithmetic, the allocation rule of the protocol,
// the maximum supply and the check of a mint against the ACTIVE participants.
// The rules are defined here with the protocol values, so the tests do not depend on contract_inputs/mint_rules.json.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import * as Store from '../../../../../node/src/storage/index';
import { encodeDeterministic, createKeyPair, createUserAddress } from 'streembit-bc-sdk';
import {
    getGenesisTimestamp,
    getMintedTotal,
    exceedsMaxSupply,
    getLatestEndedSlot,
    getMintSlot,
    computeMintDistribution,
    loadMintRecipients,
    verifyMintSchedule
} from '../../../../../node/src/core/mint/util';
import type { MintRecipients } from '../../../../../node/src/core/mint/util';
import { NSkey, MintReward, TxType, SYSTEM_MINT_ADDRESS, AssetId, AccountableNodeStatus, MINT_MAX_SUPPLY, SCHEME_ED25519_MLDSA65, CHAIN_ID } from 'streembit-bc-types';
import type { MintRuleset, MintTx, SignerPublicKey } from 'streembit-bc-types';

function newPublicKey(): SignerPublicKey {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    return { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
}

const HOUR_MS = 3600000;
const GENESIS_TIMESTAMP = 1700000000000;
const LAST_SLOT = 100000;

// The protocol schedule: at most 100 SBRIT per hour, 10% to each ACTIVE Accountable Node, 5% to each ACTIVE validator
const rules: MintRuleset = {
    publishedAt: GENESIS_TIMESTAMP,
    publishedBy: 'test',
    policyVersion: 1,
    intervalMilliSeconds: HOUR_MS,
    amountPerInterval: '100',
    accountableNodeShare: 10,
    validatorShare: 5,
    excludeSlashed: false,
    excludeUnbonding: false
};

// The Accountable Node's registration address, and another address it may set as its mint reward address
const node1Key = newPublicKey();
const node1ColdKey = newPublicKey();
const node1 = createUserAddress(node1Key);
const node1Cold = createUserAddress(node1ColdKey);
const validator1 = 'SValidator1Address';
const validator2 = 'SValidator2Address';

// One Accountable Node and two validators, the protocol's first example
const recipients: MintRecipients = {
    accountableNodes: [{ id: 'node1', address: node1 }],
    validators: [{ id: 'validator1', address: validator1 }, { id: 'validator2', address: validator2 }]
};

function makeMintTx(epochId: number, timestamp: number, issuedTotal: string, allocations: MintTx['allocations']): MintTx {
    return {
        version: 1,
        chainId: CHAIN_ID.DEVNET_1,
        type: TxType.SBRIT_MINT,
        from: SYSTEM_MINT_ADDRESS,
        to: SYSTEM_MINT_ADDRESS,
        asset: AssetId.SBRIT,
        amount: '0',
        sequence: 0,
        timestamp,
        salt: 'salt',
        fee: null,
        policyVersion: 1,
        epochId,
        issuedTotal,
        allocations,
        signature: [{ publickey: '', signature: '' }]
    } as unknown as MintTx;
}

async function putJSON(key: string, value: unknown): Promise<void> {
    await Store.put(key, encodeDeterministic(JSON.stringify(value)));
}

describe('Mint schedule utility', () => {
    beforeAll(async () => {
        setupTests('mint-util');
        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);
        await Store.put(NSkey.genesisTimestamp(), encodeDeterministic(GENESIS_TIMESTAMP.toString()));
    });

    afterAll(() => {
        cleanupTestEnvironment('mint-util');
    });

    describe('getGenesisTimestamp', () => {
        it('reads the genesis timestamp from chain state', async () => {
            const timestamp = await getGenesisTimestamp();
            expect(timestamp).toBe(GENESIS_TIMESTAMP);
        });
    });

    describe('getLatestEndedSlot', () => {
        it('has no mintable slot before the first interval has passed', () => {
            expect(getLatestEndedSlot(rules, 0)).toBe(0);
            expect(getLatestEndedSlot(rules, HOUR_MS - 1)).toBe(0);
        });

        it('makes a slot mintable exactly when it ends', () => {
            expect(getLatestEndedSlot(rules, HOUR_MS)).toBe(1);
            expect(getLatestEndedSlot(rules, 2 * HOUR_MS - 1)).toBe(1);
            expect(getLatestEndedSlot(rules, 2 * HOUR_MS)).toBe(2);
        });

        it('counts slots at the same constant interval for the whole schedule', () => {
            expect(getLatestEndedSlot(rules, 365 * 24 * HOUR_MS)).toBe(8760);
            expect(getLatestEndedSlot(rules, LAST_SLOT * HOUR_MS)).toBe(LAST_SLOT);
        });

        it('rejects a negative offset', () => {
            expect(() => getLatestEndedSlot(rules, -1)).toThrow('non-negative');
        });
    });

    describe('getMintSlot', () => {
        it('maps slot numbers to their time window', () => {
            const first = getMintSlot(rules, 1);
            expect(first.startOffset).toBe(0);
            expect(first.endOffset).toBe(HOUR_MS);

            const later = getMintSlot(rules, 8761);
            expect(later.startOffset).toBe(8760 * HOUR_MS);
            expect(later.endOffset).toBe(8761 * HOUR_MS);
        });

        it('rejects a non-positive slot', () => {
            expect(() => getMintSlot(rules, 0)).toThrow('positive integer');
        });

        it('has no end date: a slot after 100,000 hours is a slot like any other', () => {
            expect(getMintSlot(rules, LAST_SLOT + 1).endOffset).toBe((LAST_SLOT + 1) * HOUR_MS);
        });
    });

    describe('the maximum supply', () => {
        it('is 10,000,000 SBRIT', () => {
            expect(MINT_MAX_SUPPLY).toBe('10000000');
        });

        it('reads the minted total from chain state, 0 before the first mint', async () => {
            expect(await getMintedTotal()).toBe('0');
            await Store.put(NSkey.mintTotalMinted(), encodeDeterministic('1234.5'));
            expect(await getMintedTotal()).toBe('1234.5');
            await Store.del(NSkey.mintTotalMinted());
        });

        it('allows a mint below the maximum and one that reaches it exactly, and refuses one that passes it', () => {
            expect(exceedsMaxSupply('0', '100')).toBe(false);
            expect(exceedsMaxSupply('9999980', '20')).toBe(false);
            expect(exceedsMaxSupply('9999980', '20.000001')).toBe(true);
            expect(exceedsMaxSupply('9999990', '20')).toBe(true);
            expect(exceedsMaxSupply('10000000', '0.000001')).toBe(true);
        });
    });

    describe('computeMintDistribution', () => {
        it('mints 20 SBRIT for one Accountable Node and two validators and leaves 80 unminted', () => {
            const d = computeMintDistribution(rules, 1, 2);
            expect(d.accountableNodePiece).toBe('10');
            expect(d.accountableNodeTotal).toBe('10');
            expect(d.validatorPiece).toBe('5');
            expect(d.validatorTotal).toBe('10');
            expect(d.issuedTotal).toBe('20');
        });

        it('mints the full 100 SBRIT for two Accountable Nodes and one hundred validators', () => {
            const d = computeMintDistribution(rules, 2, 100);
            expect(d.accountableNodePiece).toBe('10');
            expect(d.accountableNodeTotal).toBe('20');
            expect(d.validatorPiece).toBe('0.8');
            expect(d.validatorTotal).toBe('80');
            expect(d.issuedTotal).toBe('100');
        });

        it('pays validators the full 5% up to the count the remainder covers', () => {
            expect(computeMintDistribution(rules, 1, 18).validatorPiece).toBe('5');
            expect(computeMintDistribution(rules, 1, 18).issuedTotal).toBe('100');
            expect(computeMintDistribution(rules, 1, 36).validatorPiece).toBe('2.5');
        });

        it('truncates an uneven equal part to 6 decimals and leaves the remainder unminted', () => {
            const d = computeMintDistribution(rules, 1, 21);
            expect(d.validatorPiece).toBe('4.285714');
            expect(d.validatorTotal).toBe('89.999994');
            expect(d.issuedTotal).toBe('99.999994');
        });

        it('mints only the Accountable Node allocation when no validator is active', () => {
            const d = computeMintDistribution(rules, 1, 0);
            expect(d.validatorPiece).toBe('0');
            expect(d.issuedTotal).toBe('10');
        });

        it('shares the remaining half equally among the validators when five Accountable Nodes are active', () => {
            const d = computeMintDistribution(rules, 5, 100);
            expect(d.accountableNodeTotal).toBe('50');
            expect(d.validatorPiece).toBe('0.5');
            expect(d.issuedTotal).toBe('100');
        });

        it('rejects Accountable Node allocations above the scheduled amount', () => {
            expect(() => computeMintDistribution(rules, 11, 0)).toThrow('exceed the scheduled amount');
        });
    });

    describe('loadMintRecipients', () => {
        it('returns the ACTIVE Accountable Nodes and the ACTIVE validators with their mint reward addresses', async () => {
            await Store.put(NSkey.mintRewardAddress('node1'), encodeDeterministic(node1));
            await Store.put(NSkey.mintRewardAddress('node2'), encodeDeterministic('SPendingNodeAddress'));
            await Store.put(NSkey.mintRewardAddress('validator1'), encodeDeterministic(validator1));
            await Store.put(NSkey.mintRewardAddress('validator2'), encodeDeterministic(validator2));
            await Store.put(NSkey.mintRewardAddress('validator3'), encodeDeterministic('SValidator3Address'));
            await putJSON(NSkey.accountableNodeList(), ['node1', 'node2']);
            await putJSON(NSkey.accountableNodeData('node1'), { nodeId: 'node1', status: AccountableNodeStatus.ACTIVE, publicKeys: [node1Key, node1ColdKey], deposit: { amount: '0', depositFrom: node1 } });
            await putJSON(NSkey.accountableNodeData('node2'), { nodeId: 'node2', status: AccountableNodeStatus.APPLICATION_PENDING, publicKeys: [newPublicKey()], deposit: { amount: '0', depositFrom: 'SPendingNodeAddress' } });

            await putJSON(NSkey.validatorList(), ['validator1', 'validator2', 'validator3']);
            await putJSON(NSkey.validatorData('validator1'), { vid: 'validator1', status: 'ACTIVE', deposit: '0' });
            await putJSON(NSkey.validatorData('validator2'), { vid: 'validator2', status: 'ACTIVE', deposit: '0' });
            await putJSON(NSkey.validatorData('validator3'), { vid: 'validator3', status: 'APPROVAL_REQUESTED', deposit: '0' });
            await Store.put(NSkey.validatorDeposit('validator1'), encodeDeterministic(validator1));
            await Store.put(NSkey.validatorDeposit('validator2'), encodeDeterministic(validator2));
            await Store.put(NSkey.validatorDeposit('validator3'), encodeDeterministic('SValidator3Address'));

            const loaded = await loadMintRecipients();
            expect(loaded).toEqual(recipients);
        });

        it('returns the reward address a participant has set, not its registration address', async () => {
            await Store.put(NSkey.mintRewardAddress('node1'), encodeDeterministic(node1Cold));
            await Store.put(NSkey.mintRewardAddress('validator2'), encodeDeterministic('SValidator2Wallet'));

            const loaded = await loadMintRecipients();
            expect(loaded.accountableNodes).toEqual([{ id: 'node1', address: node1Cold }]);
            expect(loaded.validators).toEqual([{ id: 'validator1', address: validator1 }, { id: 'validator2', address: 'SValidator2Wallet' }]);

            await Store.put(NSkey.mintRewardAddress('node1'), encodeDeterministic(node1));
            await Store.put(NSkey.mintRewardAddress('validator2'), encodeDeterministic(validator2));
        });
    });

    describe('verifyMintSchedule', () => {
        const correct = (): MintTx['allocations'] => [
            { address: node1, amount: '10', reason: MintReward.CREATOR },
            { address: validator1, amount: '5', reason: MintReward.VALIDATOR },
            { address: validator2, amount: '5', reason: MintReward.VALIDATOR }
        ];

        it('accepts a correct mint one interval after genesis', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '20', correct());
            expect(verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0').slot).toBe(1);
        });

        it('accepts the same amounts in a much later slot: the rate is constant', () => {
            const tx = makeMintTx(50000, GENESIS_TIMESTAMP + 50000 * HOUR_MS, '20', correct());
            expect(verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0').slot).toBe(50000);
        });

        it('accepts a slot after 100,000 hours while the minted total is below the maximum', () => {
            const after = makeMintTx(LAST_SLOT + 1, GENESIS_TIMESTAMP + (LAST_SLOT + 1) * HOUR_MS, '20', correct());
            expect(verifyMintSchedule(after, rules, GENESIS_TIMESTAMP, recipients, '3000000').slot).toBe(LAST_SLOT + 1);
        });

        it('accepts the mint that reaches the maximum supply exactly and rejects the mint that would pass it', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '20', correct());
            expect(verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '9999980').slot).toBe(1);
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '9999980.000001')).toThrow('issuance has ended');
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '10000000')).toThrow('issuance has ended');
        });

        it('accepts a smaller mint that fits after a larger one was refused', () => {
            const larger = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '20', correct());
            expect(() => verifyMintSchedule(larger, rules, GENESIS_TIMESTAMP, recipients, '9999985')).toThrow('issuance has ended');

            const oneValidator: MintRecipients = { accountableNodes: recipients.accountableNodes, validators: [recipients.validators[0]] };
            const smaller = makeMintTx(2, GENESIS_TIMESTAMP + 2 * HOUR_MS, '15', correct().slice(0, 2));
            expect(verifyMintSchedule(smaller, rules, GENESIS_TIMESTAMP, oneValidator, '9999985').slot).toBe(2);
        });

        it('rejects a slot that has not ended at the transaction timestamp', () => {
            const tx = makeMintTx(2, GENESIS_TIMESTAMP + HOUR_MS, '20', correct());
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('has not ended');
        });

        it('rejects a mint timestamped before genesis', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP - 1, '20', correct());
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('precedes the genesis');
        });

        it('accepts the Accountable Node allocation at the reward address the node has set, and no longer at its registration address', () => {
            const changed: MintRecipients = { accountableNodes: [{ id: 'node1', address: node1Cold }], validators: recipients.validators };
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '20', [{ address: node1Cold, amount: '10', reason: MintReward.CREATOR }, ...correct().slice(1)]);
            expect(verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, changed, '0').slot).toBe(1);

            const old = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '20', correct());
            expect(() => verifyMintSchedule(old, rules, GENESIS_TIMESTAMP, changed, '0')).toThrow('is not owed');
        });

        it('rejects an Accountable Node allocation to an address that is not its reward address', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '20', [{ address: node1Cold, amount: '10', reason: MintReward.CREATOR }, ...correct().slice(1)]);
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('is not owed');
        });

        it('rejects a validator allocation named as an Accountable Node allocation', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '20', [correct()[0], { address: validator1, amount: '5', reason: MintReward.CREATOR }, correct()[2]]);
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('is not owed');
        });

        it('rejects an Accountable Node paid twice, at two of its addresses', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '30', [...correct(), { address: node1Cold, amount: '10', reason: MintReward.CREATOR }]);
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('is not owed');
        });

        it('rejects an Accountable Node allocation repeated for the same address', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '30', [...correct(), { address: node1, amount: '10', reason: MintReward.CREATOR }]);
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('is not owed');
        });

        it('rejects an allocation to an address that is not an ACTIVE participant', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '25', [...correct(), { address: 'SUnknownAddress', amount: '5', reason: MintReward.VALIDATOR }]);
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('is not owed');
        });

        it('rejects a mint that leaves an ACTIVE validator unpaid', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '15', correct().slice(0, 2));
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('missing 1 allocation');
        });

        it('rejects the unallocated issuance redirected to the Accountable Node', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '100', [
                { address: node1, amount: '90', reason: MintReward.CREATOR },
                { address: validator1, amount: '5', reason: MintReward.VALIDATOR },
                { address: validator2, amount: '5', reason: MintReward.VALIDATOR }
            ]);
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('does not match the piece 10');
        });

        it('rejects an issued total that does not match the distribution', () => {
            const tx = makeMintTx(1, GENESIS_TIMESTAMP + HOUR_MS, '100', correct());
            expect(() => verifyMintSchedule(tx, rules, GENESIS_TIMESTAMP, recipients, '0')).toThrow('Issued total');
        });
    });
});
