// tests/unit/node/consensus/engine/BlockPass.test.ts
// The one check-and-apply pass: the same transactions give the same verdicts and the same state on the creator's
// path (checkAndApply on a view), the validator's path (validateSet) and the receiver's path (the validator
// engine's inbound path, ApplyInboundBlock); a
// transaction that fails is discarded without a trace and the later ones see only the valid ones; a receiving
// node rejects a block with one failing transaction and writes nothing; signatures are verified unless the
// caller verified them.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { inboundEnvelope } from '../../../../setup/blocks';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { checkAndApply } from '../../../../../node/src/consensus/engine/BlockPass';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { EngineValidator } from '../../../../../node/src/consensus/engine/EngineValidator';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import type { BlockNotApplied } from '../../../../../node/src/common/types/nodeTypes';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { computeBlockHash, createApprovedBlock } from '../../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { generateKeyPair, createUserAddress, buildTransferTx, computeTxId, signTransaction, SoftwareSigner, encodeDeterministic, decodeDeterministic } from 'streembit-bc-sdk';
import { NSkey, AssetId, AccountableNodeStatus } from 'streembit-bc-types';
import type { Transaction, NodeIdentity } from 'streembit-bc-types';

const TIMESTAMP = 1760700000000;
const PARENT = 'ef'.repeat(32);
const attestor = generateKeyPair();
const ATTESTOR = createUserAddress(attestor.publicKey);
const alice = generateKeyPair();
const ALICE = createUserAddress(alice.publicKey);
const bob = generateKeyPair();
const BOB = createUserAddress(bob.publicKey);
const CAROL = createUserAddress(generateKeyPair().publicKey);
// The creator of every received block: the ACTIVE Accountable Node 'creator', signing with its registered key
const creatorKeys = generateKeyPair();
const creator = { nodeId: 'creator', role: 'creator', publicKey: creatorKeys.publicKey, privateKey: creatorKeys.privateKey } as NodeIdentity;

async function transfer(keys: { publicKey: string; privateKey: string }, to: string, amount: string, sequence: number): Promise<Transaction> {
    const from = createUserAddress(keys.publicKey);
    const unsigned = buildTransferTx({ chainId: ChainId(), version: Version(), from, to, amount, asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP + sequence });
    return signTransaction(unsigned, [new SoftwareSigner(keys.privateKey)]);
}

async function balance(address: string): Promise<string> {
    const raw = await Store.get(NSkey.accountBalance(address, AssetId.SBRIT));
    return raw ? decodeDeterministic(raw) : '0';
}

/** A fresh in-memory chain state: one block at the tip PARENT, the genesis timestamp, validator1 ACTIVE with the attestor key, alice funded */
async function freshState(): Promise<void> {
    Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
    await Store.put(NSkey.metaBlockCount(), encodeDeterministic('1'));
    await Store.put(NSkey.metaTip(), encodeDeterministic(PARENT));
    await Store.put(NSkey.genesisTimestamp(), encodeDeterministic(String(TIMESTAMP - 1000)));
    // The creator is an admitted Accountable Node with a deposit covering the transfers (D >= 2 x TV)
    await Store.put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', status: AccountableNodeStatus.ACTIVE, publicKeys: [creatorKeys.publicKey.toLowerCase()], deposit: { amount: '1000000', depositFrom: '' } })));
    // The attester of every block: an ACTIVE validator of the chain state
    await Store.put(NSkey.validatorData('validator1'), Buffer.from(JSON.stringify({ vid: 'validator1', publicKeys: [attestor.publicKey.toLowerCase()], status: 'ACTIVE' })));
    await Store.put(NSkey.accountBalance(ALICE, AssetId.SBRIT), encodeDeterministic('100'));
}

/** The account keys the layer holds, as text, sorted by key */
function accountEntries(view: Store.StateView): Array<[string, string | null]> {
    return sortedEntries(view.toBatchOps()
        .filter(op => op.key.startsWith('acct/'))
        .map(op => [op.key, op.type === 'put' ? decodeDeterministic(op.value!) : null] as [string, string | null]));
}

function sortedEntries(entries: Array<[string, string | null]>): Array<[string, string | null]> {
    return [...entries].sort((a, b) => a[0].localeCompare(b[0]));
}

/** The state hash the creator sends with a block: the pass over its transactions on this state, the fee credit, the hash of the writes */
async function expectedStateHash(txs: Transaction[], feeTo: string): Promise<string> {
    const view = Store.newBlockView();
    return Store.runPass(view, async () => {
        await checkAndApply(view, txs, txs.map(tx => computeTxId(tx)), 'creator', { allOrNothing: true, signaturesVerified: true, label: 'expected' });
        await StateBuilder.creditFees(feeTo);
        return StateBuilder.stateHashOf(view.toBatchOps());
    });
}

describe('BlockPass.checkAndApply - one pass on every node', () => {
    beforeAll(async () => {
        setupTests('block-pass');
        await freshState();
    });

    afterAll(() => {
        cleanupTestEnvironment('block-pass');
    });

    it('the creator path and the validator path give the same verdicts; the receiver path leaves the same state', async () => {
        const txs = [await transfer(alice, BOB, '5', 1)];
        const txids = txs.map(tx => computeTxId(tx));

        // The creator: verified signatures at intake, pass on a view
        const creatorView = Store.newBlockView();
        const own = await checkAndApply(creatorView, txs, txids, 'creator', { signaturesVerified: true, label: 'set 1' });
        expect(own.verdicts).toEqual([{ txid: txids[0], valid: true }]);
        expect(own.includedIds).toEqual(txids);
        expect(own.fees).toEqual([{ txid: txids[0], asset: AssetId.SBRIT, amount: '0.01' }]);
        const creatorState = accountEntries(creatorView);
        expect(creatorState).toEqual(sortedEntries([
            [NSkey.accountBalance(ALICE, AssetId.SBRIT), '94.99'],
            [NSkey.accountBalance(BOB, AssetId.SBRIT), '5'],
            [NSkey.accountSequence(ALICE), '1']
        ]));

        // The validator: verifies the signatures itself, same verdicts, keeps nothing
        const validator = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const attestation = await validator.validateSet(1, PARENT, txs, 'creator');
        expect(attestation.verdicts).toEqual([{ txid: txids[0], valid: true }]);
        expect(await balance(ALICE)).toBe('100');

        // The receiver: applies the creator's signed block through the same pass and commits it
        const block = createApprovedBlock(txs, creator, PARENT, attestation);
        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, await expectedStateHash(txs, ATTESTOR)));
        expect(await balance(ALICE)).toBe('94.99');
        expect(await balance(BOB)).toBe('5');
        expect(await balance(ATTESTOR)).toBe('0.01');
        expect(await Store.getBlocksCount()).toBe(2);
    });

    it('a failing transaction is discarded without a trace and the later ones see only the valid ones', async () => {
        await freshState();
        // alice -> bob 10, bob -> carol 50 (bob has 10: fails), bob -> carol 4 with the sequence bob still has
        const txs = [await transfer(alice, BOB, '10', 1), await transfer(bob, CAROL, '50', 1), await transfer(bob, CAROL, '4', 1)];
        const txids = txs.map(tx => computeTxId(tx));

        const view = Store.newBlockView();
        const result = await checkAndApply(view, txs, txids, 'creator', { signaturesVerified: true, label: 'set 2' });

        expect(result.verdicts.map(v => v.valid)).toEqual([true, false, true]);
        expect(result.verdicts[1].reason).toContain('Insufficient balance');
        expect(result.included).toEqual([txs[0], txs[2]]);
        expect(result.txLogs.length).toBe(2);
        expect(accountEntries(view)).toEqual(sortedEntries([
            [NSkey.accountBalance(ALICE, AssetId.SBRIT), '89.99'],
            [NSkey.accountBalance(BOB, AssetId.SBRIT), '5.99'],
            [NSkey.accountBalance(CAROL, AssetId.SBRIT), '4'],
            [NSkey.accountSequence(ALICE), '1'],
            [NSkey.accountSequence(BOB), '1']
        ]));
        expect(view.feeTotals()).toEqual(new Map([[AssetId.SBRIT, '0.02']]));
    });

    it('verifies the signatures unless the caller did', async () => {
        await freshState();
        const good = await transfer(alice, BOB, '1', 1);
        const forged = { ...good, amount: '2' } as Transaction;
        const txids = [computeTxId(forged)];

        const verified = await checkAndApply(Store.newBlockView(), [forged], [txids[0]], 'creator', { signaturesVerified: true, label: 'trusted' });
        expect(verified.verdicts[0].valid).toBe(true);

        const checked = await checkAndApply(Store.newBlockView(), [forged], txids, 'creator', { label: 'checked' });
        expect(checked.verdicts.map(v => v.valid)).toEqual([false]);
        expect(checked.included).toEqual([]);
    });

    it('a receiving node rejects a block with one failing transaction and writes nothing', async () => {
        await freshState();
        const txs = [await transfer(alice, BOB, '500', 1)];
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const block = createApprovedBlock(txs, creator, PARENT, chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true }))));

        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, '00'.repeat(32)))).rejects.toThrow('Insufficient balance');

        expect(await Store.getBlock(computeBlockHash(block))).toBeNull();
        expect(await Store.getBlocksCount()).toBe(1);
        expect(await balance(ALICE)).toBe('100');
        expect(await Store.get(NSkey.stateDiff(2))).toBe(undefined);
    });

    it('a receiving node pays the fee to the ACTIVE attesting validator and refuses an attester that is not one', async () => {
        await freshState();

        // Attested by validator1, ACTIVE in the chain state
        const txs = [await transfer(alice, BOB, '5', 1)];
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const attested = createApprovedBlock(txs, creator, PARENT, chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true }))));

        // A block without the hash of its state writes is never applied
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(attested, 2))).rejects.toThrow('carries no state hash');
        expect(await Store.getBlocksCount()).toBe(1);

        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(attested, 2, await expectedStateHash(txs, ATTESTOR)));

        expect(await Store.getBlocksCount()).toBe(2);
        expect(await balance(ALICE)).toBe('94.99');
        expect(await balance(BOB)).toBe('5');
        expect(await balance(ATTESTOR)).toBe('0.01');

        // Attested by a key no ACTIVE validator holds, with no bootstrap policy recorded: ineligible
        await freshState();
        const stranger = generateKeyPair();
        const strangerSigner = new Validator('validator9', stranger.publicKey, stranger.privateKey);
        const refused = createApprovedBlock(txs, creator, PARENT, strangerSigner.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true }))));

        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(refused, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE validator');
        expect(await Store.getBlocksCount()).toBe(1);
    });

    it('the state hash: the same block gives the same hash on the creator and the receiver, a different one rejects the block', async () => {
        await freshState();
        const txs = [await transfer(alice, BOB, '5', 1)];
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const block = createApprovedBlock(txs, creator, PARENT, chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true }))));
        const hash = computeBlockHash(block);

        // The creator's pass gives the hash over the block's state writes, which it sends with the block
        const stateHash = await expectedStateHash(txs, ATTESTOR);
        expect(stateHash.length).toBe(64);

        // A receiver with the same state computes the same hash, applies the block and records the hash in the block index
        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, stateHash));
        expect(await Store.getBlocksCount()).toBe(2);
        expect((await Store.getBlockIndex(hash) as { stateHash?: string })!.stateHash).toBe(stateHash);

        // A receiver whose state differs (bob already holds 1) computes another hash: the block is rejected before it is written
        await freshState();
        await Store.put(NSkey.accountBalance(BOB, AssetId.SBRIT), encodeDeterministic('1'));
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, stateHash))).rejects.toThrow('state hash mismatch');
        expect(await Store.getBlocksCount()).toBe(1);
        expect(await Store.getBlock(hash)).toBeNull();
    });

    it('a receiving node announces every block it cannot apply with its height, hash and reason, keeps no state about it, and applies a good block afterwards', async () => {
        await freshState();
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const sign = (txs: Transaction[]) => chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true })));
        const engine = new EngineValidator();
        const failures: BlockNotApplied[] = [];
        const onFailure = (failure: BlockNotApplied): void => { failures.push(failure); };
        nodeEvents.on(NODE_EVENTS.BLOCK_NOT_APPLIED, onFailure);

        try {
            // A forged signature: the block is not applied and that is announced
            const good = await transfer(alice, BOB, '5', 1);
            const forged = { ...good, amount: '6' } as Transaction;
            const badSignature = createApprovedBlock([forged], creator, PARENT, sign([forged]));
            await expect(engine.ApplyInboundBlock(inboundEnvelope(badSignature, 2, '00'.repeat(32)))).rejects.toThrow('Invalid signature');
            expect(failures.length).toBe(1);
            expect(failures[0]).toMatchObject({ height: 2, hash: computeBlockHash(badSignature) });
            expect(failures[0].reason).toContain('Invalid signature');

            // The pass rejects a block, and rejects it again when it arrives again: announced at every try
            const tooMuch = [await transfer(alice, BOB, '500', 1)];
            const rejected = createApprovedBlock(tooMuch, creator, PARENT, sign(tooMuch));
            await expect(engine.ApplyInboundBlock(inboundEnvelope(rejected, 2, '00'.repeat(32)))).rejects.toThrow('Insufficient balance');
            await expect(engine.ApplyInboundBlock(inboundEnvelope(rejected, 2, '00'.repeat(32)))).rejects.toThrow('Insufficient balance');
            expect(failures.length).toBe(3);
            expect(failures[2]).toMatchObject({ height: 2, hash: computeBlockHash(rejected) });
            expect(failures[2].reason).toContain('Insufficient balance');
            expect(await Store.getBlocksCount()).toBe(1);
            expect(await balance(ALICE)).toBe('100');

            // The engine remembers nothing of it: a block that applies is applied, and nothing is announced
            const fine = [await transfer(alice, BOB, '5', 1)];
            const applicable = createApprovedBlock(fine, creator, PARENT, sign(fine));
            await engine.ApplyInboundBlock(inboundEnvelope(applicable, 2, await expectedStateHash(fine, ATTESTOR)));
            expect(failures.length).toBe(3);
            expect(await Store.getBlocksCount()).toBe(2);
            expect(await balance(BOB)).toBe('5');
        } finally {
            nodeEvents.off(NODE_EVENTS.BLOCK_NOT_APPLIED, onFailure);
        }
    });

    it('a receiving node refuses a block whose creator key is not registered for the Accountable Node, and a block without a creator signature', async () => {
        await freshState();
        const txs = [await transfer(alice, BOB, '5', 1)];
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const attestation = chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true })));

        // Signed by a key the Accountable Node 'creator' never registered: the signature verifies, the key is not the node's
        const strangerKeys = generateKeyPair();
        const stranger = { nodeId: 'creator', role: 'creator', publicKey: strangerKeys.publicKey, privateKey: strangerKeys.privateKey } as NodeIdentity;
        const forged = createApprovedBlock(txs, stranger, PARENT, attestation);
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(forged, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The registered key in the header, no signature
        const unsigned = createApprovedBlock(txs, creator, PARENT, attestation);
        unsigned.header.creatorApproval.signature = '';
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(unsigned, 2, '00'.repeat(32)))).rejects.toThrow('carries no creator signature');
        expect(await Store.getBlocksCount()).toBe(1);
    });

    it('while the bootstrap is open a receiving node accepts the bootstrap policy Accountable Node as the creator, and nobody else', async () => {
        await freshState();
        // The Accountable Node is registered but not ACTIVE yet; the policy names it with its key
        await Store.put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', status: AccountableNodeStatus.APPLICATION_PENDING, publicKeys: [creatorKeys.publicKey.toLowerCase()], deposit: { amount: '1000000', depositFrom: '' } })));
        const txs = [await transfer(alice, BOB, '5', 1)];
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const block = createApprovedBlock(txs, creator, PARENT, chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true }))));

        // No policy recorded and the node not ACTIVE: refused
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The policy names another key for the node: refused
        const policy = { accountableNode: { nodeId: 'creator', publicKey: generateKeyPair().publicKey }, validators: [{ validatorId: 'validator1', publicKey: attestor.publicKey }], approvalThreshold: 1, approvalSender: 'validator1' };
        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The policy names the node with its key: accepted
        policy.accountableNode.publicKey = creatorKeys.publicKey;
        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, await expectedStateHash(txs, ATTESTOR)));
        expect(await Store.getBlocksCount()).toBe(2);
    });

    it('allOrNothing throws on the first failing transaction with its reason', async () => {
        await freshState();
        const txs = [await transfer(alice, BOB, '1', 1), await transfer(alice, BOB, '1', 5)];
        const txids = txs.map(tx => computeTxId(tx));

        await expect(checkAndApply(Store.newBlockView(), txs, txids, 'creator', { allOrNothing: true, label: 'block 2' }))
            .rejects.toThrow(`block 2: transaction ${txids[1]} invalid`);
    });
});
