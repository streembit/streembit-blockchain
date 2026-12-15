// tests/unit/node/smart-contracts/creditRewards.test.ts
// Verifies the system-mint reward crediting of accountable_node_v1 and validator_v1:
// while a deposit is below its governance target 95% of a reward is locked and 5% paid out; after that it is paid out in full.

import { describe, it, expect, beforeAll, afterAll } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
import * as Store from '../../../../node/src/storage/index';
import { initializeContractServiceHandlers } from '../../../../node/src/core/contract/ContractEngine';
import { encodeDeterministic, decodeDeterministicJSON } from 'streembit-bc-sdk';
import { creditRewards as creditAccountableNodeRewards } from '../../../../node/smart-contracts/consensus/accountable_node_v1';
import { creditRewards as creditValidatorRewards } from '../../../../node/smart-contracts/validators/validator_v1';
import { NSkey, TxType, SYSTEM_MINT_ADDRESS, AssetId, AccountableNodeStatus, ContractFiles, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Transaction, AccountableNodeData, ValidatorData, BatchOp, SignerPublicKey } from 'streembit-bc-types';
import { createUserAddress, createContractAddress } from 'streembit-bc-sdk';
import { createKeyPair } from 'streembit-bc-sdk';

/** The public key of a new key pair, alone */
function newPublicKey(): SignerPublicKey {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    return { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
}

// Real Base58Check addresses: the balance service rejects malformed addresses
const DEPLOYER_PUBKEY = newPublicKey();
const AN_CONTRACT = createContractAddress(ContractFiles.ACCOUNTABLE_NODE, DEPLOYER_PUBKEY);
const VALIDATOR_CONTRACT = createContractAddress(ContractFiles.VALIDATOR, DEPLOYER_PUBKEY);
const FOUNDER_PUBKEY = newPublicKey();
const FOUNDER_ADDRESS = createUserAddress(FOUNDER_PUBKEY);
// An address of no registered key: a participant may set any valid address as its mint reward address
const COLD_ADDRESS = createUserAddress(newPublicKey());
const VALIDATOR_PUBKEY = newPublicKey();
const VALIDATOR1_ADDRESS = createUserAddress(newPublicKey());
const VALIDATOR2_ADDRESS = createUserAddress(newPublicKey());
const TIMESTAMP = 1700003600000;

function mintTx(): Transaction {
    return {
        type: TxType.SBRIT_MINT,
        from: SYSTEM_MINT_ADDRESS,
        to: SYSTEM_MINT_ADDRESS,
        asset: AssetId.SBRIT,
        timestamp: TIMESTAMP
    } as unknown as Transaction;
}

function userTx(): Transaction {
    return {
        type: TxType.CONTRACT_CALL,
        from: FOUNDER_ADDRESS,
        to: AN_CONTRACT,
        asset: AssetId.SBRIT,
        timestamp: TIMESTAMP
    } as unknown as Transaction;
}

async function putJSON(key: string, value: unknown): Promise<void> {
    await Store.put(key, encodeDeterministic(JSON.stringify(value)));
}

async function putText(key: string, value: string): Promise<void> {
    await Store.put(key, encodeDeterministic(value));
}

async function readJSON<T>(key: string): Promise<T> {
    const raw = await Store.get(key);
    if (!raw) {
        throw new Error(`Missing key ${key}`);
    }
    return decodeDeterministicJSON<T>(raw);
}

async function applyOps(ops: BatchOp[]): Promise<void> {
    if (ops.length > 0) {
        await Store.batch(ops);
    }
}

async function setFounderDeposit(amount: string, rewardAddress: string = FOUNDER_ADDRESS): Promise<void> {
    const node: AccountableNodeData = {
        nodeId: 'node1',
        status: AccountableNodeStatus.ACTIVE,
        publicKeys: [FOUNDER_PUBKEY],
        disclosure: {} as AccountableNodeData['disclosure'],
        verifications: [],
        deposit: { amount, depositFrom: FOUNDER_ADDRESS },
        lifecycle: { appliedAt: TIMESTAMP - 1000 },
        metadata: { contractVersion: 'accountable-node-v1', lastUpdatedAt: TIMESTAMP - 1000, lastUpdatedBy: FOUNDER_ADDRESS }
    };
    await putJSON(NSkey.accountableNodeData('node1'), node);
    await putText(NSkey.mintRewardAddress('node1'), rewardAddress);
}

async function setValidatorDeposit(vid: string, address: string, amount: string, status: ValidatorData['status'] = 'ACTIVE', rewardAddress: string = address): Promise<void> {
    const validator: ValidatorData = {
        vid,
        publicKeys: [VALIDATOR_PUBKEY],
        status,
        deposit: amount,
        joinedAt: TIMESTAMP - 1000
    };
    await putJSON(NSkey.validatorData(vid), validator);
    await putText(NSkey.validatorDeposit(vid), address);
    await putText(NSkey.mintRewardAddress(vid), rewardAddress);
}

describe('creditRewards (system mint reward routing)', () => {
    beforeAll(async () => {
        setupTests('credit-rewards');
        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);
        initializeContractServiceHandlers();

        // Governance rules with the protocol targets
        await putJSON(NSkey.governanceRules(), {
            publishedAt: TIMESTAMP - 2000,
            publishedBy: 'SFoundation',
            accountableNode: {
                jurisdictionWhitelist: ['US', 'UK', 'EU', 'JP', 'AU'],
                minimumAssetUSD: '5000000',
                depositRequirement: { asset: 'SBRIT', baseAmount: '10000', multiplier: '2', formula: 'max_base_or_multiplier', enforcedByContract: 'accountable-node-v1' },
                requiredDisclosures: ['companyName'],
                signingRequirements: { delegatedOfficerSignatures: 'all_listed', signatureThresholdM: 2 },
                verificationMethods: ['legal_business_registration']
            },
            validator: { minimumDepositSBRIT: '1000', attestationRequirement: 'per_transaction' }
        });

        await putJSON(NSkey.accountableNodeList(), ['node1']);
        await putJSON(NSkey.validatorList(), ['validator1', 'validator2']);
    });

    afterAll(() => {
        cleanupTestEnvironment('credit-rewards');
    });

    describe('accountable_node_v1.creditRewards', () => {
        it('locks 95% of the reward and pays out 5% while the deposit is below the target', async () => {
            await setFounderDeposit('0');

            const result = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: FOUNDER_ADDRESS, amount: '500' }] }, AN_CONTRACT);
            expect(result.success).toBe(true);
            expect(result.result.credits).toEqual([{ address: FOUNDER_ADDRESS, nodeId: 'node1', locked: '475', payout: '25' }]);
            expect(result.result.totalLocked).toBe('475');

            expect(result.balanceChanges).toHaveLength(1);
            expect(result.balanceChanges[0].address).toBe(AN_CONTRACT);
            expect(result.balanceChanges[0].change).toBe('credit');
            expect(result.balanceChanges[0].amount).toBe('475');
            expect(result.balanceChanges[0].oldBalance).toBe('0');
            expect(result.balanceChanges[0].newBalance).toBe('475');

            await applyOps(result.ops);
            const node = await readJSON<AccountableNodeData>(NSkey.accountableNodeData('node1'));
            expect(node.deposit.amount).toBe('475');
            expect(node.status).toBe(AccountableNodeStatus.ACTIVE);
            expect(node.deposit.depositFrom).toBe(FOUNDER_ADDRESS);
            expect(node.metadata.lastUpdatedBy).toBe(SYSTEM_MINT_ADDRESS);
        });

        it('splits the reward exactly at the target boundary', async () => {
            await setFounderDeposit('9800');

            const result = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: FOUNDER_ADDRESS, amount: '500' }] }, AN_CONTRACT);
            expect(result.success).toBe(true);
            expect(result.result.credits[0].locked).toBe('200');
            expect(result.result.credits[0].payout).toBe('300');
            expect(result.balanceChanges[0].amount).toBe('200');

            await applyOps(result.ops);
            const node = await readJSON<AccountableNodeData>(NSkey.accountableNodeData('node1'));
            expect(node.deposit.amount).toBe('10000');
        });

        it('pays out 5% of a small reward with 8-decimal precision', async () => {
            await setFounderDeposit('0');

            const result = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: FOUNDER_ADDRESS, amount: '0.333333' }] }, AN_CONTRACT);
            expect(result.success).toBe(true);
            expect(result.result.credits[0].locked).toBe('0.31666635');
            expect(result.result.credits[0].payout).toBe('0.01666665');
        });

        it('pays the whole reward out once the target is reached and writes nothing', async () => {
            await setFounderDeposit('10000');

            const result = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: FOUNDER_ADDRESS, amount: '500' }] }, AN_CONTRACT);
            expect(result.success).toBe(true);
            expect(result.result.credits[0].locked).toBe('0');
            expect(result.result.credits[0].payout).toBe('500');
            expect(result.result.totalLocked).toBe('0');
            expect(result.ops).toHaveLength(0);
            expect(result.balanceChanges).toHaveLength(0);
        });

        it('credits a reward at the reward address the node has set: locked into the same deposit, paid out to that address', async () => {
            await setFounderDeposit('0', COLD_ADDRESS);

            // The registration address is no longer the node's reward address
            const old = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: FOUNDER_ADDRESS, amount: '500' }] }, AN_CONTRACT);
            expect(old.success).toBe(false);
            expect(old.error).toContain('is not the reward address of an ACTIVE Accountable Node');

            const result = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: COLD_ADDRESS, amount: '500' }] }, AN_CONTRACT);
            expect(result.success).toBe(true);
            expect(result.result.credits).toEqual([{ address: COLD_ADDRESS, nodeId: 'node1', locked: '475', payout: '25' }]);

            await applyOps(result.ops);
            const node = await readJSON<AccountableNodeData>(NSkey.accountableNodeData('node1'));
            expect(node.deposit.amount).toBe('475');
            expect(node.deposit.depositFrom).toBe(FOUNDER_ADDRESS);
        });

        it('rejects any caller other than the system mint', async () => {
            await setFounderDeposit('0');
            const result = await creditAccountableNodeRewards(userTx(), { rewards: [{ address: FOUNDER_ADDRESS, amount: '500' }] }, AN_CONTRACT);
            expect(result.success).toBe(false);
            expect(result.error).toContain('system mint');
        });

        it('rejects an address that is not an active accountable node', async () => {
            const result = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: 'SUnknownAddress', amount: '500' }] }, AN_CONTRACT);
            expect(result.success).toBe(false);
            expect(result.error).toContain('is not the reward address of an ACTIVE Accountable Node');
        });

        it('rejects a non-positive reward', async () => {
            const result = await creditAccountableNodeRewards(mintTx(), { rewards: [{ address: FOUNDER_ADDRESS, amount: '0' }] }, AN_CONTRACT);
            expect(result.success).toBe(false);
            expect(result.error).toContain('must be positive');
        });
    });

    describe('validator_v1.creditRewards', () => {
        it('locks 95% of both validator rewards, pays out 5% and credits the contract once with the total', async () => {
            await setValidatorDeposit('validator1', VALIDATOR1_ADDRESS, '0');
            await setValidatorDeposit('validator2', VALIDATOR2_ADDRESS, '0');

            const result = await creditValidatorRewards(mintTx(), {
                rewards: [
                    { address: VALIDATOR1_ADDRESS, amount: '250' },
                    { address: VALIDATOR2_ADDRESS, amount: '250' }
                ]
            }, VALIDATOR_CONTRACT);

            expect(result.success).toBe(true);
            expect(result.result.credits).toEqual([
                { address: VALIDATOR1_ADDRESS, validatorId: 'validator1', locked: '237.5', payout: '12.5' },
                { address: VALIDATOR2_ADDRESS, validatorId: 'validator2', locked: '237.5', payout: '12.5' }
            ]);
            expect(result.result.totalLocked).toBe('475');
            expect(result.balanceChanges).toHaveLength(1);
            expect(result.balanceChanges[0].address).toBe(VALIDATOR_CONTRACT);
            expect(result.balanceChanges[0].amount).toBe('475');
            expect(result.ops).toHaveLength(2);

            await applyOps(result.ops);
            const v1 = await readJSON<ValidatorData>(NSkey.validatorData('validator1'));
            const v2 = await readJSON<ValidatorData>(NSkey.validatorData('validator2'));
            expect(v1.deposit).toBe('237.5');
            expect(v2.deposit).toBe('237.5');
            expect(v1.status).toBe('ACTIVE');
        });

        it('splits at the validator target while the other validator keeps locking', async () => {
            await setValidatorDeposit('validator1', VALIDATOR1_ADDRESS, '900');
            await setValidatorDeposit('validator2', VALIDATOR2_ADDRESS, '250');

            const result = await creditValidatorRewards(mintTx(), {
                rewards: [
                    { address: VALIDATOR1_ADDRESS, amount: '250' },
                    { address: VALIDATOR2_ADDRESS, amount: '250' }
                ]
            }, VALIDATOR_CONTRACT);

            expect(result.success).toBe(true);
            expect(result.result.credits[0].locked).toBe('100');
            expect(result.result.credits[0].payout).toBe('150');
            expect(result.result.credits[1].locked).toBe('237.5');
            expect(result.result.credits[1].payout).toBe('12.5');
            expect(result.result.totalLocked).toBe('337.5');
            expect(result.balanceChanges[0].amount).toBe('337.5');

            await applyOps(result.ops);
            const v1 = await readJSON<ValidatorData>(NSkey.validatorData('validator1'));
            expect(v1.deposit).toBe('1000');
        });

        it('pays out fully once the validator target is reached', async () => {
            await setValidatorDeposit('validator1', VALIDATOR1_ADDRESS, '1000');

            const result = await creditValidatorRewards(mintTx(), { rewards: [{ address: VALIDATOR1_ADDRESS, amount: '250' }] }, VALIDATOR_CONTRACT);
            expect(result.success).toBe(true);
            expect(result.result.credits[0].payout).toBe('250');
            expect(result.ops).toHaveLength(0);
            expect(result.balanceChanges).toHaveLength(0);
        });

        it('credits a validator at the reward address it has set: locked into its deposit, the deposit owner unchanged', async () => {
            await setValidatorDeposit('validator1', VALIDATOR1_ADDRESS, '0', 'ACTIVE', COLD_ADDRESS);

            const old = await creditValidatorRewards(mintTx(), { rewards: [{ address: VALIDATOR1_ADDRESS, amount: '250' }] }, VALIDATOR_CONTRACT);
            expect(old.success).toBe(false);
            expect(old.error).toContain('not the reward address of an active validator');

            const result = await creditValidatorRewards(mintTx(), { rewards: [{ address: COLD_ADDRESS, amount: '250' }] }, VALIDATOR_CONTRACT);
            expect(result.success).toBe(true);
            expect(result.result.credits).toEqual([{ address: COLD_ADDRESS, validatorId: 'validator1', locked: '237.5', payout: '12.5' }]);

            await applyOps(result.ops);
            expect((await readJSON<ValidatorData>(NSkey.validatorData('validator1'))).deposit).toBe('237.5');
            expect(Buffer.from((await Store.get(NSkey.validatorDeposit('validator1')))!).toString()).toBe(VALIDATOR1_ADDRESS);
            await setValidatorDeposit('validator1', VALIDATOR1_ADDRESS, '0');
        });

        it('rejects a validator that is not ACTIVE', async () => {
            await setValidatorDeposit('validator2', VALIDATOR2_ADDRESS, '0', 'APPROVAL_REQUESTED');

            const result = await creditValidatorRewards(mintTx(), { rewards: [{ address: VALIDATOR2_ADDRESS, amount: '250' }] }, VALIDATOR_CONTRACT);
            expect(result.success).toBe(false);
            expect(result.error).toContain('not the reward address of an active validator');
        });

        it('rejects any caller other than the system mint', async () => {
            const result = await creditValidatorRewards(userTx(), { rewards: [{ address: VALIDATOR1_ADDRESS, amount: '250' }] }, VALIDATOR_CONTRACT);
            expect(result.success).toBe(false);
            expect(result.error).toContain('system mint');
        });
    });
});
