// tests/unit/node/smart-contracts/bootstrapContracts.test.ts
// Verifies who may call the system contracts' Accountable Node methods, during the bootstrap (a BOOTSTRAP_CALL
// against the bootstrap policy in the chain state) and after it (an ordinary call by an ACTIVE Accountable Node):
// governance initialize and publishRules, validator approve, and the Accountable Node approveApplication with
// the genesis validator approval and the bootstrap completion record. No Foundation key is used.
// The contract methods are called directly; the ops they return are applied to an in-memory store.

import { describe, it, expect, beforeAll, afterAll } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
import * as Store from '../../../../node/src/storage/index';
import { initializeContractServiceHandlers } from '../../../../node/src/core/contract/ContractEngine';
import * as governance from '../../../../node/smart-contracts/governance/governance_v1';
import * as validators from '../../../../node/smart-contracts/validators/validator_v1';
import * as acnode from '../../../../node/smart-contracts/consensus/accountable_node_v1';
import { NSkey, ContractFiles, AccountableNodeStatus, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Transaction, ContractMethodResult, BootstrapPolicy, BootstrapCompletion, ValidatorData, ValidatorStatus, TxSignParam, SignerPublicKey, AccountableNodeKeyChangeParams } from 'streembit-bc-types';
import { createKeyPair, encodePublicKey, createUserAddress, createContractAddress, encodeDeterministic, decodeDeterministicJSON, buildContractCallTx, buildBootstrapCallTx, signTransaction, resolveTransaction } from 'streembit-bc-sdk';
import * as fs from 'fs';

const T0 = 1_700_000_000_000;

interface Key { pair: TxSignParam; publicKey: SignerPublicKey; address: string }

/** A public key string with its last character changed: the checksum no longer matches */
function damaged(publicKeyString: string): string {
    return `${publicKeyString.slice(0, -1)}${publicKeyString.endsWith('A') ? 'B' : 'A'}`;
}

function key(): Key {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    const publicKey: SignerPublicKey = { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
    return { pair, publicKey, address: createUserAddress(publicKey) };
}

const an = key();
const v1 = key();
const v2 = key();
const v3 = key();
const outsider = key();
const applicant = key();

const GOVERNANCE = createContractAddress(ContractFiles.GOVERNANCE, an.publicKey);
const VALIDATOR = createContractAddress(ContractFiles.VALIDATOR, an.publicKey);
const ACNODE = createContractAddress(ContractFiles.ACCOUNTABLE_NODE, an.publicKey);

const POLICY: BootstrapPolicy = {
    accountableNode: { nodeId: 'node1', publicKey: an.publicKey },
    validators: [
        { validatorId: 'validator1', publicKey: v1.publicKey },
        { validatorId: 'validator2', publicKey: v2.publicKey },
        { validatorId: 'validator3', publicKey: v3.publicKey }
    ],
    approvalThreshold: 2,
    approvalSender: 'validator1'
};

// ---------------------------------------------------------------------------
// Store helpers: the engine's job in a unit test
// ---------------------------------------------------------------------------

async function putJSON(keyName: string, value: unknown): Promise<void> {
    await Store.put(keyName, encodeDeterministic(JSON.stringify(value)));
}

async function readJSON<T>(keyName: string): Promise<T | null> {
    const raw = await Store.get(keyName);
    return raw ? decodeDeterministicJSON<T>(raw) : null;
}

async function readText(keyName: string): Promise<string | null> {
    const raw = await Store.get(keyName);
    return raw ? Buffer.from(raw).toString() : null;
}

async function apply(result: ContractMethodResult): Promise<ContractMethodResult> {
    if (!result.success) {
        throw new Error(`Contract call failed: ${result.error}`);
    }
    if (result.ops.length > 0) {
        await Store.batch(result.ops);
    }
    return result;
}

async function refused(result: ContractMethodResult, fragment: string): Promise<void> {
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(fragment);
}

let sequence = 0;

/** A bootstrap call signed with the given keys, from the first key's address, as a contract receives it: the resolved copy */
async function bootstrapCall(signers: Key[], to: string, method: string, data: Record<string, unknown>): Promise<Transaction> {
    sequence += 1;
    const tx = buildBootstrapCallTx({ from: signers[0].address, to, method, data, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32), sequence, timestamp: T0 + sequence });
    const { transaction, detached } = await signTransaction(tx, signers.map(s => s.pair));
    return resolveTransaction(transaction, detached);
}

/** An ordinary contract call signed with the given keys, from the first key's address, as a contract receives it: the resolved copy */
async function contractCall(signers: Key[], to: string, method: string, data: Record<string, unknown>): Promise<Transaction> {
    sequence += 1;
    const tx = buildContractCallTx({ from: signers[0].address, to, method, data, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32), sequence, timestamp: T0 + sequence });
    const { transaction, detached } = await signTransaction(tx, signers.map(s => s.pair));
    return resolveTransaction(transaction, detached);
}

async function putValidator(validatorId: string, publicKey: SignerPublicKey, status: ValidatorStatus): Promise<void> {
    const data: ValidatorData = { vid: validatorId, publicKeys: [publicKey], status, deposit: '0', joinedAt: T0 };
    await putJSON(NSkey.validatorData(validatorId), data);
    // The deposit owner: the address the validator registered from, as register writes it
    await Store.put(NSkey.validatorDeposit(validatorId), encodeDeterministic(createUserAddress(publicKey)));
}

async function putNode(nodeId: string, owner: Key, status: AccountableNodeStatus, publicKeys: SignerPublicKey[] = [owner.publicKey]): Promise<void> {
    await putJSON(NSkey.accountableNodeData(nodeId), { nodeId, status, publicKeys, deposit: { amount: '0', depositFrom: owner.address }, lifecycle: { appliedAt: T0 } });
}

/** The node becomes ACTIVE and is listed, as approveApplication leaves it */
async function activateNode(nodeId: string, owner: Key, publicKeys: SignerPublicKey[] = [owner.publicKey]): Promise<void> {
    await putNode(nodeId, owner, AccountableNodeStatus.ACTIVE, publicKeys);
    const list = (await readJSON<string[]>(NSkey.accountableNodeList())) ?? [];
    if (!list.includes(nodeId)) {
        list.push(nodeId);
    }
    await putJSON(NSkey.accountableNodeList(), list);
}

async function freshStore(): Promise<void> {
    Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
    await putJSON(NSkey.bootstrapPolicy(), POLICY);
    // The validator contract's deposit target, read by approve
    await putJSON(NSkey.governanceRules(), { validator: { minimumDepositSBRIT: '1000' } });
}

describe('system contracts - Accountable Node methods during and after the bootstrap', () => {
    beforeAll(async () => {
        setupTests('bootstrap-contracts');
        initializeContractServiceHandlers();
    });

    afterAll(() => {
        cleanupTestEnvironment('bootstrap-contracts');
    });

    describe('governance_v1', () => {
        beforeAll(freshStore);

        it('initialize: once, signed by the Accountable Node', async () => {
            await expect(governance.initialize(await bootstrapCall([outsider], GOVERNANCE, 'initialize', {}), {}, GOVERNANCE)).rejects.toThrow('is not an Accountable Node');
            // Not ACTIVE yet: an ordinary call by the policy Accountable Node's key is refused
            await expect(governance.initialize(await contractCall([an], GOVERNANCE, 'initialize', {}), {}, GOVERNANCE)).rejects.toThrow('is not an Accountable Node');
            await apply(await governance.initialize(await bootstrapCall([an], GOVERNANCE, 'initialize', {}), {}, GOVERNANCE));
            await expect(governance.initialize(await bootstrapCall([an], GOVERNANCE, 'initialize', {}), {}, GOVERNANCE)).rejects.toThrow('already initialized');
        });

        it('publishRules: the policy Accountable Node during the bootstrap, an ACTIVE Accountable Node after it, nobody else', async () => {
            const { rules } = JSON.parse(fs.readFileSync(require.resolve('streembit-blockchain-registry/contract-inputs/devnet-1/governance_rules.json'), 'utf8'));
            await expect(governance.publishRules(await bootstrapCall([outsider], GOVERNANCE, 'publishRules', { rules }), { rules }, GOVERNANCE)).rejects.toThrow('is not an Accountable Node');
            await apply(await governance.publishRules(await bootstrapCall([an], GOVERNANCE, 'publishRules', { rules }), { rules }, GOVERNANCE));

            // Not ACTIVE yet: an ordinary call by the same key is refused
            await expect(governance.publishRules(await contractCall([an], GOVERNANCE, 'publishRules', { rules }), { rules }, GOVERNANCE)).rejects.toThrow('is not an Accountable Node');
            await activateNode('node1', an);
            await apply(await governance.publishRules(await contractCall([an], GOVERNANCE, 'publishRules', { rules }), { rules }, GOVERNANCE));
        });
    });

    describe('validator_v1.approve', () => {
        beforeAll(freshStore);

        it('during the bootstrap: a policy validator registered with the policy key, approved by the policy Accountable Node', async () => {
            await putValidator('validator1', v1.publicKey, 'APPROVAL_REQUESTED');
            await refused(await validators.approve(await bootstrapCall([outsider], VALIDATOR, 'approve', { validator_id: 'validator1' }), { validator_id: 'validator1' }, VALIDATOR), 'is not an Accountable Node');
            await apply(await validators.approve(await bootstrapCall([an], VALIDATOR, 'approve', { validator_id: 'validator1' }), { validator_id: 'validator1' }, VALIDATOR));
            expect((await readJSON<ValidatorData>(NSkey.validatorData('validator1')))!.status).toBe('ACTIVE');
            // The approval records the registering address as the mint reward address
            expect(await readText(NSkey.mintRewardAddress('validator1'))).toBe(v1.address);
        });

        it('during the bootstrap: refuses a validator outside the policy and a registered key that is not the policy key', async () => {
            await putValidator('stranger', outsider.publicKey, 'APPROVAL_REQUESTED');
            await refused(await validators.approve(await bootstrapCall([an], VALIDATOR, 'approve', { validator_id: 'stranger' }), { validator_id: 'stranger' }, VALIDATOR), 'is not a bootstrap policy validator');
            await putValidator('validator2', outsider.publicKey, 'APPROVAL_REQUESTED');
            await refused(await validators.approve(await bootstrapCall([an], VALIDATOR, 'approve', { validator_id: 'validator2' }), { validator_id: 'validator2' }, VALIDATOR), 'is not the bootstrap policy key');
        });

        it('after the bootstrap: any registered applicant, approved by an ACTIVE Accountable Node', async () => {
            await putValidator('newcomer', applicant.publicKey, 'APPROVAL_REQUESTED');
            await refused(await validators.approve(await contractCall([an], VALIDATOR, 'approve', { validator_id: 'newcomer' }), { validator_id: 'newcomer' }, VALIDATOR), 'is not an Accountable Node');
            await activateNode('node1', an);
            await apply(await validators.approve(await contractCall([an], VALIDATOR, 'approve', { validator_id: 'newcomer' }), { validator_id: 'newcomer' }, VALIDATOR));
            expect((await readJSON<ValidatorData>(NSkey.validatorData('newcomer')))!.status).toBe('ACTIVE');
        });
    });

    describe('the Accountable Node key array', () => {
        const approval = { validator_id: 'newcomer' };

        it('accepts a registered key that is not the key of the deposit address', async () => {
            await freshStore();
            await putValidator('newcomer', applicant.publicKey, 'APPROVAL_REQUESTED');
            await activateNode('node1', an, [an.publicKey, outsider.publicKey]);
            await apply(await validators.approve(await contractCall([outsider], VALIDATOR, 'approve', approval), approval, VALIDATOR));
            expect((await readJSON<ValidatorData>(NSkey.validatorData('newcomer')))!.status).toBe('ACTIVE');
        });

        it('refuses the key of the deposit address when it is not a registered key', async () => {
            await freshStore();
            await putValidator('newcomer', applicant.publicKey, 'APPROVAL_REQUESTED');
            await activateNode('node1', an, [outsider.publicKey]);
            await refused(await validators.approve(await contractCall([an], VALIDATOR, 'approve', approval), approval, VALIDATOR), 'is not an Accountable Node');
        });
    });

    describe('accountable_node_v1.register', () => {
        const { rules } = JSON.parse(fs.readFileSync(require.resolve('streembit-blockchain-registry/contract-inputs/devnet-1/governance_rules.json'), 'utf8'));
        const application = JSON.parse(fs.readFileSync(require.resolve('streembit-blockchain-registry/contract-inputs/devnet-1/acnode_application.json'), 'utf8'));

        async function register(publicKeys: Array<string | SignerPublicKey> | undefined): Promise<ContractMethodResult> {
            const params = { ...application, nodeId: 'node1', publicKeys };
            return acnode.register(await bootstrapCall([an], ACNODE, 'register', params), params, ACNODE);
        }

        async function readyForRegistration(): Promise<void> {
            await freshStore();
            await putJSON(NSkey.governanceRules(), rules);
        }

        it('stores the public keys of the application', async () => {
            await readyForRegistration();
            await apply(await register([encodePublicKey(an.publicKey), encodePublicKey(outsider.publicKey)]));
            const node = await readJSON<{ status: string; publicKeys: SignerPublicKey[]; deposit: { depositFrom: string } }>(NSkey.accountableNodeData('node1'));
            expect(node!.publicKeys).toEqual([an.publicKey, outsider.publicKey]);
            expect(node!.status).toBe(AccountableNodeStatus.APPLICATION_PENDING);
            expect(node!.deposit.depositFrom).toBe(an.address);
            // The mint reward address is recorded at the approval, not at the registration
            expect(await readText(NSkey.mintRewardAddress('node1'))).toBe(null);
        });

        it('during the bootstrap: refuses another node id and a sender that is not the policy Accountable Node key', async () => {
            await readyForRegistration();
            const other = { ...application, nodeId: 'node9', publicKeys: [encodePublicKey(an.publicKey)] };
            await refused(await acnode.register(await bootstrapCall([an], ACNODE, 'register', other), other, ACNODE), `is not the bootstrap policy id of the sender's key`);
            const taken = { ...application, nodeId: 'node1', publicKeys: [encodePublicKey(v1.publicKey)] };
            await refused(await acnode.register(await bootstrapCall([v1], ACNODE, 'register', taken), taken, ACNODE), `is not the bootstrap policy id of the sender's key`);
            expect(await Store.get(NSkey.accountableNodeData('node1')) ?? null).toBeNull();
        });

        it('refuses a missing, empty or malformed public key array', async () => {
            await readyForRegistration();
            await refused(await register(undefined), 'publicKeys must be a non-empty array');
            await refused(await register([]), 'publicKeys must be a non-empty array');
            // A key is given as its public key string: the key object is refused, and so is a string that was changed
            await refused(await register([encodePublicKey(an.publicKey), outsider.publicKey]), 'must be a public key string');
            await refused(await register([encodePublicKey(an.publicKey), damaged(encodePublicKey(outsider.publicKey))]), 'Not a public key string');
        });

        it(`refuses a public key array without the sender's key`, async () => {
            await readyForRegistration();
            await refused(await register([encodePublicKey(outsider.publicKey)]), `must include the sender's key`);
        });
    });

    describe('accountable_node_v1.approveApplication', () => {
        const params = { nodeId: 'node1' };

        async function genesisApproval(signers: Key[]): Promise<ContractMethodResult> {
            return acnode.approveApplication(await bootstrapCall(signers, ACNODE, 'approveApplication', params), params, ACNODE);
        }

        async function readyForCompletion(): Promise<void> {
            await freshStore();
            await putNode('node1', an, AccountableNodeStatus.APPLICATION_PENDING);
            await putValidator('validator1', v1.publicKey, 'ACTIVE');
            await putValidator('validator2', v2.publicKey, 'ACTIVE');
            await putValidator('validator3', v3.publicKey, 'ACTIVE');
            await Store.put(NSkey.governanceCurrentMintRules(), encodeDeterministic('1'));
        }

        it('refuses too few signatures, the Accountable Node signing, a sender other than the approval sender, a non-policy signer', async () => {
            await readyForCompletion();
            await refused(await genesisApproval([v1]), 'needs 2 validator signatures');
            await refused(await genesisApproval([v1, an]), 'may not sign its own genesis approval');
            await refused(await genesisApproval([v2, v3]), 'approval sender');
            await refused(await genesisApproval([v1, outsider]), 'is not a bootstrap policy validator');
        });

        it('refuses a signing validator that is not ACTIVE', async () => {
            await readyForCompletion();
            await putValidator('validator2', v2.publicKey, 'APPROVAL_REQUESTED');
            await refused(await genesisApproval([v1, v2]), 'validator2 is not ACTIVE');
        });

        it('refuses completion while the mint rules are missing or a policy validator is not ACTIVE', async () => {
            await readyForCompletion();
            await Store.del(NSkey.governanceCurrentMintRules());
            await refused(await genesisApproval([v1, v2]), 'mint rules are not published');

            await readyForCompletion();
            await putValidator('validator3', v3.publicKey, 'APPROVAL_REQUESTED');
            await refused(await genesisApproval([v1, v2]), 'validator validator3 is not ACTIVE');
        });

        it('refuses a node other than the policy Accountable Node', async () => {
            await readyForCompletion();
            await putNode('other', applicant, AccountableNodeStatus.APPLICATION_PENDING);
            const other = { nodeId: 'other' };
            await refused(await acnode.approveApplication(await bootstrapCall([v1, v2], ACNODE, 'approveApplication', other), other, ACNODE), 'is not the bootstrap policy Accountable Node');
        });

        it('the genesis approval activates the Accountable Node, lists it and writes the completion record', async () => {
            await readyForCompletion();
            const tx = await bootstrapCall([v1, v2], ACNODE, 'approveApplication', params);
            await apply(await acnode.approveApplication(tx, params, ACNODE));
            expect((await readJSON<{ status: string }>(NSkey.accountableNodeData('node1')))!.status).toBe(AccountableNodeStatus.ACTIVE);
            expect(await readJSON<string[]>(NSkey.accountableNodeList())).toEqual(['node1']);
            expect(await readJSON<BootstrapCompletion>(NSkey.bootstrapCompletion())).toEqual({ completedAt: tx.timestamp });
            // The approval records the registering address as the mint reward address
            expect(await readText(NSkey.mintRewardAddress('node1'))).toBe(an.address);
        });

        it('after the bootstrap: an ACTIVE Accountable Node approves a pending applicant, without a completion record', async () => {
            await readyForCompletion();
            await activateNode('node1', an);
            await putNode('applicant', applicant, AccountableNodeStatus.APPLICATION_PENDING);
            const next = { nodeId: 'applicant' };
            await refused(await acnode.approveApplication(await contractCall([outsider], ACNODE, 'approveApplication', next), next, ACNODE), 'is not an Accountable Node');
            await apply(await acnode.approveApplication(await contractCall([an], ACNODE, 'approveApplication', next), next, ACNODE));
            expect((await readJSON<{ status: string }>(NSkey.accountableNodeData('applicant')))!.status).toBe(AccountableNodeStatus.ACTIVE);
            expect(await Store.get(NSkey.bootstrapCompletion()) ?? null).toBeNull();
        });
    });

    describe('setRewardAddress of the Accountable Node and validator contracts', () => {
        const wallet = key();

        async function readyForRewardAddress(): Promise<void> {
            await freshStore();
            await activateNode('node1', an);
            await putJSON(NSkey.validatorList(), ['validator1']);
            await putValidator('validator1', v1.publicKey, 'ACTIVE');
        }

        async function nodeSet(signers: Key[], rewardAddress: string, nodeId: string = 'node1'): Promise<ContractMethodResult> {
            const params = { nodeId, rewardAddress };
            return acnode.setRewardAddress(await contractCall(signers, ACNODE, 'setRewardAddress', params), params, ACNODE);
        }

        async function validatorSet(signers: Key[], rewardAddress: string, validatorId: string = 'validator1'): Promise<ContractMethodResult> {
            const params = { validatorId, rewardAddress };
            return validators.setRewardAddress(await contractCall(signers, VALIDATOR, 'setRewardAddress', params), params, VALIDATOR);
        }

        it('validator_v1.register records the deposit owner; the mint reward address is recorded at the approval', async () => {
            await freshStore();
            const params = { validatorId: 'validator1', signing_pubkey: encodePublicKey(v1.publicKey) };
            await apply(await validators.register(await bootstrapCall([v1], VALIDATOR, 'register', params), params, VALIDATOR));
            expect(await readText(NSkey.validatorDeposit('validator1'))).toBe(v1.address);
            expect(await readText(NSkey.mintRewardAddress('validator1'))).toBe(null);
            await apply(await validators.approve(await bootstrapCall([an], VALIDATOR, 'approve', { validator_id: 'validator1' }), { validator_id: 'validator1' }, VALIDATOR));
            expect(await readText(NSkey.mintRewardAddress('validator1'))).toBe(v1.address);
        });

        it('validator_v1.register during the bootstrap: refuses the id of another policy validator, of the Accountable Node, and an id outside the policy', async () => {
            await freshStore();
            for (const validatorId of ['validator2', 'node1', 'validator9']) {
                const params = { validatorId, signing_pubkey: encodePublicKey(v1.publicKey) };
                await refused(await validators.register(await bootstrapCall([v1], VALIDATOR, 'register', params), params, VALIDATOR), `is not the bootstrap policy id of the sender's key`);
            }
            expect(await Store.get(NSkey.validatorData('validator2')) ?? null).toBeNull();
        });

        it('an Accountable Node sets any valid address with its own registered key', async () => {
            await readyForRewardAddress();
            await apply(await nodeSet([an], wallet.address));
            expect(await readText(NSkey.mintRewardAddress('node1'))).toBe(wallet.address);
        });

        it('an Accountable Node: refuses another sender, a co-signed call, an invalid address and an unknown node', async () => {
            await readyForRewardAddress();
            await refused(await nodeSet([outsider], wallet.address), 'registered key of node node1');
            await refused(await nodeSet([v1], wallet.address), 'registered key of node node1');
            await refused(await nodeSet([an, v1], wallet.address), 'signed by that key alone');
            await refused(await nodeSet([an], 'SNotAnAddress'), 'rewardAddress must be a valid address');
            await refused(await nodeSet([an], wallet.address, 'node9'), 'Node node9 not found');
            expect(await readText(NSkey.mintRewardAddress('node1'))).toBe(null);
        });

        it('a validator sets any valid address with its own registered key; the deposit owner is unchanged', async () => {
            await readyForRewardAddress();
            await Store.put(NSkey.validatorDeposit('validator1'), encodeDeterministic(v1.address));
            await apply(await validatorSet([v1], wallet.address));
            expect(await readText(NSkey.mintRewardAddress('validator1'))).toBe(wallet.address);
            expect(await readText(NSkey.validatorDeposit('validator1'))).toBe(v1.address);
        });

        it('a validator: refuses another sender, a co-signed call, an invalid address and an unknown validator', async () => {
            await readyForRewardAddress();
            await refused(await validatorSet([outsider], wallet.address), 'registered key of validator validator1');
            await refused(await validatorSet([an], wallet.address), 'registered key of validator validator1');
            await refused(await validatorSet([v1, an], wallet.address), 'signed by that key alone');
            await refused(await validatorSet([v1], 'SNotAnAddress'), 'rewardAddress must be a valid address');
            await refused(await validatorSet([v1], wallet.address, 'validator9'), `Validator 'validator9' not found`);
            expect(await readText(NSkey.mintRewardAddress('validator1'))).toBe(null);
        });
    });

    describe('accountable_node_v1.addKey and removeKey', () => {
        const newKey = key();

        async function change(method: 'addKey' | 'removeKey', signers: Key[], publicKey: string | SignerPublicKey): Promise<ContractMethodResult> {
            // The parameters as a caller sends them: a key object too, which the contract must refuse
            const params = { nodeId: 'node1', publicKey } as AccountableNodeKeyChangeParams;
            const tx = await contractCall(signers, ACNODE, method, params);
            return method === 'addKey' ? acnode.addKey(tx, params, ACNODE) : acnode.removeKey(tx, params, ACNODE);
        }

        async function registeredKeys(): Promise<SignerPublicKey[]> {
            return (await readJSON<{ publicKeys: SignerPublicKey[] }>(NSkey.accountableNodeData('node1')))!.publicKeys;
        }

        /** The policy asks for two validator signatures; validator1 and validator2 are ACTIVE, validator3 is not */
        async function readyForKeyChange(): Promise<void> {
            await freshStore();
            await activateNode('node1', an);
            await putJSON(NSkey.validatorList(), ['validator1', 'validator2', 'validator3']);
            await putValidator('validator1', v1.publicKey, 'ACTIVE');
            await putValidator('validator2', v2.publicKey, 'ACTIVE');
            await putValidator('validator3', v3.publicKey, 'APPROVAL_REQUESTED');
        }

        it('refuses too few validator signatures, a signer that is not an ACTIVE validator, and a sender key that is not registered', async () => {
            await readyForKeyChange();
            await refused(await change('addKey', [an], encodePublicKey(newKey.publicKey)), 'needs 2 validator signatures, got 0');
            await refused(await change('addKey', [an, v1], encodePublicKey(newKey.publicKey)), 'needs 2 validator signatures, got 1');
            await refused(await change('addKey', [an, v1, v3], encodePublicKey(newKey.publicKey)), 'is not an ACTIVE validator');
            await refused(await change('addKey', [an, v1, outsider], encodePublicKey(newKey.publicKey)), 'is not an ACTIVE validator');
            await refused(await change('addKey', [outsider, v1, v2], encodePublicKey(newKey.publicKey)), 'registered key of node node1');
            // Two validators alone, without the node: the sender is no registered key of the node
            await refused(await change('addKey', [v1, v2], encodePublicKey(newKey.publicKey)), 'registered key of node node1');
            expect(await registeredKeys()).toEqual([an.publicKey]);
        });

        it('adds a key with the node key and two ACTIVE validators; the added key then acts for the node', async () => {
            await readyForKeyChange();
            // A key is given as its public key string: the key object is refused, and so is a string that was changed
            await refused(await change('addKey', [an, v1, v2], newKey.publicKey), 'must be a public key string');
            await refused(await change('addKey', [an, v1, v2], damaged(encodePublicKey(newKey.publicKey))), 'Not a public key string');
            await refused(await change('addKey', [an, v1, v2], encodePublicKey(an.publicKey)), 'already a registered key');

            await apply(await change('addKey', [an, v1, v2], encodePublicKey(newKey.publicKey)));
            expect(await registeredKeys()).toEqual([an.publicKey, newKey.publicKey]);

            // The added key is an Accountable Node key: it approves a validator and sends a key change itself
            await putValidator('newcomer', applicant.publicKey, 'APPROVAL_REQUESTED');
            const approval = { validator_id: 'newcomer' };
            await apply(await validators.approve(await contractCall([newKey], VALIDATOR, 'approve', approval), approval, VALIDATOR));
            await apply(await change('addKey', [newKey, v1, v2], encodePublicKey(outsider.publicKey)));
            expect(await registeredKeys()).toHaveLength(3);
        });

        it('removes a key, which then no longer acts for the node, and refuses an unregistered key and the last key', async () => {
            await readyForKeyChange();
            await refused(await change('removeKey', [an, v1, v2], encodePublicKey(an.publicKey)), 'last registered key');
            await apply(await change('addKey', [an, v1, v2], encodePublicKey(newKey.publicKey)));
            await refused(await change('removeKey', [an, v1, v2], encodePublicKey(outsider.publicKey)), 'is not a registered key');

            // The new key removes the old one
            await apply(await change('removeKey', [newKey, v1, v2], encodePublicKey(an.publicKey)));
            expect(await registeredKeys()).toEqual([newKey.publicKey]);

            await refused(await change('addKey', [an, v1, v2], encodePublicKey(outsider.publicKey)), 'registered key of node node1');
            await putValidator('newcomer', applicant.publicKey, 'APPROVAL_REQUESTED');
            const approval = { validator_id: 'newcomer' };
            await refused(await validators.approve(await contractCall([an], VALIDATOR, 'approve', approval), approval, VALIDATOR), 'is not an Accountable Node');
        });
    });
});
