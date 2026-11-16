// tests/unit/node/consensus/engine/BlockPass.test.ts
// The one check-and-apply pass: the same transactions give the same verdicts and the same state on the creator's
// path (checkAndApply on a view), the validator's path (validateSet) and the receiver's path (SubmitBlock); a
// transaction that fails is discarded without a trace and the later ones see only the valid ones; a receiving
// node rejects a block with one failing transaction and writes nothing; signatures are verified unless the
// caller verified them; a genesis transaction is refused outside the genesis block.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { checkAndApply } from '../../../../../node/src/consensus/engine/BlockPass';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { Engine } from '../../../../../node/src/consensus/engine/Engine';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { computeBlockHash, createApprovedBlock } from '../../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { generateKeyPair, createUserAddress, buildTransferTx, computeTxId, signTransaction, SoftwareSigner, encodeDeterministic, decodeDeterministic } from 'streembit-bc-sdk';
import { NSkey, AssetId, TxType, GENESIS_FROM, AccountableNodeStatus } from 'streembit-bc-types';
import type { Block, Transaction, SetAttestation, NodeIdentity } from 'streembit-bc-types';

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

function attestationOf(txs: Transaction[]): SetAttestation {
    return { setNumber: 1, parentHash: PARENT, validatorId: 'validator1', attestorPubKey: attestor.publicKey, verdicts: txs.map(t => ({ txid: computeTxId(t), valid: true })), signature: 'sig' };
}

function blockOf(txs: Transaction[], height: number): Block {
    return {
        header: { chainId: ChainId(), version: Version(), txRoot: 'ef'.repeat(32), timestamp: TIMESTAMP + height, parentHash: PARENT, attestation: attestationOf(txs), creatorApproval: { creatorId: 'creator', creatorPubKey: '', signature: '' } } as Block['header'],
        transactions: txs
    };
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

class TestEngine extends Engine {
    constructor() {
        super('instant');
    }
    public async create(): Promise<void> {}
    async HandleTransaction(): Promise<void> {}
    OnExtendedEvents(): void {}
    protected ClearProcessedTransactions(): void {}
    async BuildBlock(): Promise<Block> {
        throw new Error('not used');
    }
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

        // The receiver: applies the creator's block through the same pass and commits it
        await new TestEngine().SubmitBlock(blockOf(txs, 2), { propagate: false });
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

    it('verifies the signatures unless the caller did, and refuses a genesis transaction', async () => {
        await freshState();
        const good = await transfer(alice, BOB, '1', 1);
        const forged = { ...good, amount: '2' } as Transaction;
        const genesis = { ...good, type: TxType.GENESIS, from: GENESIS_FROM } as Transaction;
        const txs = [forged, genesis];
        const txids = txs.map(tx => computeTxId(tx));

        const verified = await checkAndApply(Store.newBlockView(), [forged], [txids[0]], 'creator', { signaturesVerified: true, label: 'trusted' });
        expect(verified.verdicts[0].valid).toBe(true);

        const checked = await checkAndApply(Store.newBlockView(), txs, txids, 'creator', { label: 'checked' });
        expect(checked.verdicts.map(v => v.valid)).toEqual([false, false]);
        expect(checked.verdicts[1].reason).toContain('genesis transaction');
        expect(checked.included).toEqual([]);
    });

    it('a receiving node rejects a block with one failing transaction and writes nothing', async () => {
        await freshState();
        const txs = [await transfer(alice, BOB, '500', 1)];
        const block = blockOf(txs, 2);

        await expect(new TestEngine().SubmitBlock(block, { propagate: false })).rejects.toThrow('Insufficient balance');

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

        // A block without the hash of its state writes is never applied after block 1
        await expect(new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(attested)), 2)).rejects.toThrow('carries no state hash');
        expect(await Store.getBlocksCount()).toBe(1);

        await new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(attested)), 2, await expectedStateHash(txs, ATTESTOR));

        expect(await Store.getBlocksCount()).toBe(2);
        expect(await balance(ALICE)).toBe('94.99');
        expect(await balance(BOB)).toBe('5');
        expect(await balance(ATTESTOR)).toBe('0.01');

        // Attested by a key no ACTIVE validator holds, with no bootstrap policy recorded: ineligible
        await freshState();
        const stranger = generateKeyPair();
        const strangerSigner = new Validator('validator9', stranger.publicKey, stranger.privateKey);
        const refused = createApprovedBlock(txs, creator, PARENT, strangerSigner.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true }))));

        await expect(new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(refused)), 2, '00'.repeat(32))).rejects.toThrow('not an ACTIVE validator');
        expect(await Store.getBlocksCount()).toBe(1);
    });

    it('the state hash: the same block gives the same hash on the creator and the receiver, a different one rejects the block', async () => {
        await freshState();
        const txs = [await transfer(alice, BOB, '5', 1)];
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const block = createApprovedBlock(txs, creator, PARENT, chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true }))));
        const hash = computeBlockHash(block);

        // The creator's commit records the hash over the block's state writes in the block index
        await new TestEngine().SubmitBlock(block, { propagate: false });
        const index = await Store.getBlockIndex(hash) as { stateHash?: string } | null;
        expect(typeof index?.stateHash).toBe('string');
        expect(index!.stateHash!.length).toBe(64);
        const stateHash = index!.stateHash!;

        // A receiver with the same state computes the same hash and applies the block
        await freshState();
        await new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(block)), 2, stateHash);
        expect(await Store.getBlocksCount()).toBe(2);
        expect((await Store.getBlockIndex(hash) as { stateHash?: string })!.stateHash).toBe(stateHash);

        // A receiver whose state differs (bob already holds 1) computes another hash: the block is rejected before it is written
        await freshState();
        await Store.put(NSkey.accountBalance(BOB, AssetId.SBRIT), encodeDeterministic('1'));
        await expect(new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(block)), 2, stateHash)).rejects.toThrow('state hash mismatch');
        expect(await Store.getBlocksCount()).toBe(1);
        expect(await Store.getBlock(hash)).toBeNull();
    });

    it('a receiving node halts after the same block is rejected twice by the pass, not after a signature error, and then refuses every block', async () => {
        await freshState();
        const chainKey = new Validator('validator1', attestor.publicKey, attestor.privateKey);
        const sign = (txs: Transaction[]) => chainKey.signSet(1, PARENT, txs.map(t => ({ txid: computeTxId(t), valid: true })));
        const engine = new TestEngine();

        // A forged signature is not a verdict of the pass: no count towards the halt
        const good = await transfer(alice, BOB, '5', 1);
        const forged = { ...good, amount: '6' } as Transaction;
        const badSignature = createApprovedBlock([forged], creator, PARENT, sign([forged]));
        await expect(engine.ApplyInboundBlock(JSON.parse(JSON.stringify(badSignature)), 2, '00'.repeat(32))).rejects.toThrow('Invalid signature');
        expect(engine.halted()).toBe(null);

        // The pass rejects the same block twice: insufficient balance, deterministic on this state
        const tooMuch = [await transfer(alice, BOB, '500', 1)];
        const rejected = createApprovedBlock(tooMuch, creator, PARENT, sign(tooMuch));
        await expect(engine.ApplyInboundBlock(JSON.parse(JSON.stringify(rejected)), 2, '00'.repeat(32))).rejects.toThrow('Insufficient balance');
        expect(engine.halted()).toBe(null);
        await expect(engine.ApplyInboundBlock(JSON.parse(JSON.stringify(rejected)), 2, '00'.repeat(32))).rejects.toThrow('Insufficient balance');
        expect(engine.halted()).toMatchObject({ height: 2 });
        expect(engine.halted()!.reason).toContain('Insufficient balance');

        // Halted: even a block that would apply, with the right hash, is refused, and the store is untouched
        const fine = [await transfer(alice, BOB, '5', 1)];
        const applicable = createApprovedBlock(fine, creator, PARENT, sign(fine));
        await expect(engine.ApplyInboundBlock(JSON.parse(JSON.stringify(applicable)), 2, await expectedStateHash(fine, ATTESTOR))).rejects.toThrow('halted at block 2');
        expect(await Store.getBlocksCount()).toBe(1);
        expect(await balance(ALICE)).toBe('100');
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
        await expect(new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(forged)), 2, '00'.repeat(32))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The registered key in the header, no signature
        const unsigned = createApprovedBlock(txs, creator, PARENT, attestation);
        unsigned.header.creatorApproval.signature = '';
        await expect(new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(unsigned)), 2, '00'.repeat(32))).rejects.toThrow('carries no creator signature');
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
        await expect(new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(block)), 2, '00'.repeat(32))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The policy names another key for the node: refused
        const policy = { accountableNode: { nodeId: 'creator', publicKey: generateKeyPair().publicKey }, validators: [{ validatorId: 'validator1', publicKey: attestor.publicKey }], approvalThreshold: 1, approvalSender: 'validator1' };
        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
        await expect(new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(block)), 2, '00'.repeat(32))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The policy names the node with its key: accepted
        policy.accountableNode.publicKey = creatorKeys.publicKey;
        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
        await new TestEngine().ApplyInboundBlock(JSON.parse(JSON.stringify(block)), 2, await expectedStateHash(txs, ATTESTOR));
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
