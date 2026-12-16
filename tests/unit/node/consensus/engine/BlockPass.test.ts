// tests/unit/node/consensus/engine/BlockPass.test.ts
// The one check-and-apply pass: the same transactions give the same verdicts and the same state on the creator's
// path (checkAndApply on a view), the validator's path (checkSet) and the receiver's path (the validator
// engine's inbound path, ApplyInboundBlock); a
// transaction that fails is discarded without a trace and the later ones see only the valid ones; a receiving
// node rejects a block with one failing transaction and writes nothing; signatures are verified unless the
// caller verified them. The transactions and the block header are in the compact form: the public keys and
// signatures travel beside them, must be exactly those the envelopes name, and are stored once with the block.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { inboundEnvelope, testSet, approvedBlock } from '../../../../setup/blocks';
import type { SignedBlock, TestSet } from '../../../../setup/blocks';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { checkAndApply } from '../../../../../node/src/consensus/engine/BlockPass';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { EngineValidator } from '../../../../../node/src/consensus/engine/EngineValidator';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import type { BlockNotApplied } from '../../../../../node/src/common/types/nodeTypes';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { computeBlockHash } from '../../../../../node/src/core/block/Block';
import { createKeyPair, createUserAddress, buildTransferTx, computeTxId, signTransaction, encodeDeterministic, decodeDeterministic, decodeDeterministicJSON, signatureHash } from 'streembit-bc-sdk';
import { NSkey, AssetId, AccountableNodeStatus, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Transaction, TransactionSubmission, SignerPublicKey, TxSignParam } from 'streembit-bc-types';

const TIMESTAMP = 1760700000000;
const PARENT = 'ef'.repeat(32);
const attestor = createKeyPair(SCHEME_ED25519_MLDSA65);
const ATTESTOR = createUserAddress(attestor);
const alice = createKeyPair(SCHEME_ED25519_MLDSA65);
const ALICE = createUserAddress(alice);
const bob = createKeyPair(SCHEME_ED25519_MLDSA65);
const BOB = createUserAddress(bob);
const CAROL = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
// The creator of every received block: the ACTIVE Accountable Node 'creator', signing with its registered key
const creatorKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
const publicKeyOf = (pair: TxSignParam): SignerPublicKey => ({ keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme });

const CREATOR = createUserAddress(creatorKeys);

/** A signed transfer in its compact form with the sender's public key and signatures beside it */
async function transfer(keys: TxSignParam, to: string, amount: string, sequence: number): Promise<TransactionSubmission> {
    const from = createUserAddress(keys);
    const unsigned = buildTransferTx({ from, to, amount, asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP + sequence });
    return signTransaction(unsigned, [keys]);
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
    await Store.put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', status: AccountableNodeStatus.ACTIVE, publicKeys: [publicKeyOf(creatorKeys)], deposit: { amount: '1000000', depositFrom: '' } })));
    // The attester of every block: an ACTIVE validator of the chain state
    await Store.put(NSkey.validatorData('validator1'), Buffer.from(JSON.stringify({ vid: 'validator1', publicKeys: [publicKeyOf(attestor)], status: 'ACTIVE' })));
    await Store.put(NSkey.accountBalance(ALICE, AssetId.SBRIT), encodeDeterministic('100'));
}

/** The balances and sequences the layer holds, as text, sorted by key */
function accountEntries(view: Store.StateView): Array<[string, string | null]> {
    return sortedEntries(view.toBatchOps()
        .filter(op => op.key.startsWith('acct/') && !op.key.endsWith('/publickey'))
        .map(op => [op.key, op.type === 'put' ? decodeDeterministic(op.value!) : null] as [string, string | null]));
}

function sortedEntries(entries: Array<[string, string | null]>): Array<[string, string | null]> {
    return [...entries].sort((a, b) => a[0].localeCompare(b[0]));
}

/** The public key records the layer holds, by address */
function publicKeyRecords(view: Store.StateView): Record<string, SignerPublicKey> {
    const records: Record<string, SignerPublicKey> = {};
    for (const op of view.toBatchOps()) {
        if (op.key.startsWith('acct/') && op.key.endsWith('/publickey')) {
            records[op.key.slice('acct/'.length, -'/publickey'.length)] = decodeDeterministicJSON<SignerPublicKey>(op.value!);
        }
    }
    return records;
}

/** The pass of the creator over a set whose signatures were verified at intake */
function creatorPass(view: Store.StateView, set: TestSet, label: string, signaturesVerified = true) {
    return checkAndApply(view, set.transactions, set.resolved, set.detached, set.txids, 'creator', signaturesVerified ? { signaturesVerified: true, label } : { label });
}

/** The state hash the creator sends with a block: the pass over its transactions on this state, the fee credit, the keys of the two header signers, the hash of the writes */
async function expectedStateHash(set: TestSet, signed: SignedBlock, feeTo: string): Promise<string> {
    const view = Store.newBlockView();
    return Store.runPass(view, async () => {
        await checkAndApply(view, set.transactions, set.resolved, set.detached, set.txids, 'creator', { allOrNothing: true, signaturesVerified: true, label: 'expected' });
        await StateBuilder.creditFees(feeTo);
        await StateBuilder.addNodeKeys(signed.block, signed.detached);
        return StateBuilder.stateHashOf(view.toBatchOps());
    });
}

/** The attestation of validator1 that marks every transaction of the set valid, with its detached part */
function attestAll(set: TestSet, validatorId = 'validator1', key: TxSignParam = attestor) {
    return new Validator(validatorId, key).signSet(1, PARENT, set.txids.map(txid => ({ txid, valid: true })));
}

/** The block the creator builds from the set, attested by validator1 */
async function blockOf(set: TestSet, key: TxSignParam = creatorKeys): Promise<SignedBlock> {
    return approvedBlock(set, 'creator', key, PARENT, await attestAll(set));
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
        const set = testSet([await transfer(alice, BOB, '5', 1)]);
        const txids = set.txids;

        // The creator: verified signatures at intake, pass on a view
        const creatorView = Store.newBlockView();
        const own = await creatorPass(creatorView, set, 'set 1');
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
        const validator = new Validator('validator1', attestor);
        const attested = await validator.checkSet(1, PARENT, set.transactions, set.resolved, set.detached, 'creator');
        expect(attested.attestation.verdicts).toEqual([{ txid: txids[0], valid: true }]);
        expect(await balance(ALICE)).toBe('100');

        // The receiver: applies the creator's signed block through the same pass and commits it
        const block = await approvedBlock(set, 'creator', creatorKeys, PARENT, attested);
        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, await expectedStateHash(set, block, ATTESTOR)));
        expect(await balance(ALICE)).toBe('94.99');
        expect(await balance(BOB)).toBe('5');
        expect(await balance(ATTESTOR)).toBe('0.01');
        expect(await Store.getBlocksCount()).toBe(2);
    });

    it('a failing transaction is discarded without a trace and the later ones see only the valid ones', async () => {
        await freshState();
        // alice -> bob 10, bob -> carol 50 (bob has 10: fails), bob -> carol 4 with the sequence bob still has
        const set = testSet([await transfer(alice, BOB, '10', 1), await transfer(bob, CAROL, '50', 1), await transfer(bob, CAROL, '4', 1)]);
        const txs = set.transactions;

        const view = Store.newBlockView();
        const result = await creatorPass(view, set, 'set 2');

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
        const forged = testSet([{ transaction: { ...good.transaction, amount: '2' } as Transaction, detached: good.detached }]);

        const verified = await creatorPass(Store.newBlockView(), forged, 'trusted');
        expect(verified.verdicts[0].valid).toBe(true);

        const checked = await creatorPass(Store.newBlockView(), forged, 'checked', false);
        expect(checked.verdicts.map(v => v.valid)).toEqual([false]);
        expect(checked.included).toEqual([]);
    });

    it('a receiving node rejects a block with one failing transaction and writes nothing', async () => {
        await freshState();
        const set = testSet([await transfer(alice, BOB, '500', 1)]);
        const block = await blockOf(set);

        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, '00'.repeat(32)))).rejects.toThrow('Insufficient balance');

        expect(await Store.getBlock(computeBlockHash(block.block))).toBeNull();
        expect(await Store.getBlocksCount()).toBe(1);
        expect(await balance(ALICE)).toBe('100');
        expect(await Store.get(NSkey.stateDiff(2))).toBe(undefined);
    });

    it('a receiving node pays the fee to the ACTIVE attesting validator and refuses an attester that is not one', async () => {
        await freshState();

        // Attested by validator1, ACTIVE in the chain state
        const set = testSet([await transfer(alice, BOB, '5', 1)]);
        const attested = await blockOf(set);

        // A block without the hash of its state writes is never applied
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(attested, 2))).rejects.toThrow('carries no state hash');
        expect(await Store.getBlocksCount()).toBe(1);

        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(attested, 2, await expectedStateHash(set, attested, ATTESTOR)));

        expect(await Store.getBlocksCount()).toBe(2);
        expect(await balance(ALICE)).toBe('94.99');
        expect(await balance(BOB)).toBe('5');
        expect(await balance(ATTESTOR)).toBe('0.01');

        // Attested by a key no ACTIVE validator holds, with no bootstrap policy recorded: ineligible
        await freshState();
        const stranger = createKeyPair(SCHEME_ED25519_MLDSA65);
        const refused = await approvedBlock(set, 'creator', creatorKeys, PARENT, await attestAll(set, 'validator9', stranger));

        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(refused, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE validator');
        expect(await Store.getBlocksCount()).toBe(1);
    });

    it('the state hash: the same block gives the same hash on the creator and the receiver, a different one rejects the block', async () => {
        await freshState();
        const set = testSet([await transfer(alice, BOB, '5', 1)]);
        const block = await blockOf(set);
        const hash = computeBlockHash(block.block);

        // The creator's pass gives the hash over the block's state writes, which it sends with the block
        const stateHash = await expectedStateHash(set, block, ATTESTOR);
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
        const engine = new EngineValidator();
        const failures: BlockNotApplied[] = [];
        const onFailure = (failure: BlockNotApplied): void => { failures.push(failure); };
        nodeEvents.on(NODE_EVENTS.BLOCK_NOT_APPLIED, onFailure);

        try {
            // A forged signature: the block is not applied and that is announced
            const good = await transfer(alice, BOB, '5', 1);
            const forged = testSet([{ transaction: { ...good.transaction, amount: '6' } as Transaction, detached: good.detached }]);
            const badSignature = await blockOf(forged);
            await expect(engine.ApplyInboundBlock(inboundEnvelope(badSignature, 2, '00'.repeat(32)))).rejects.toThrow('Invalid signature');
            expect(failures.length).toBe(1);
            expect(failures[0]).toMatchObject({ height: 2, hash: computeBlockHash(badSignature.block) });
            expect(failures[0].reason).toContain('Invalid signature');

            // The pass rejects a block, and rejects it again when it arrives again: announced at every try
            const tooMuch = testSet([await transfer(alice, BOB, '500', 1)]);
            const rejected = await blockOf(tooMuch);
            await expect(engine.ApplyInboundBlock(inboundEnvelope(rejected, 2, '00'.repeat(32)))).rejects.toThrow('Insufficient balance');
            await expect(engine.ApplyInboundBlock(inboundEnvelope(rejected, 2, '00'.repeat(32)))).rejects.toThrow('Insufficient balance');
            expect(failures.length).toBe(3);
            expect(failures[2]).toMatchObject({ height: 2, hash: computeBlockHash(rejected.block) });
            expect(failures[2].reason).toContain('Insufficient balance');
            expect(await Store.getBlocksCount()).toBe(1);
            expect(await balance(ALICE)).toBe('100');

            // The engine remembers nothing of it: a block that applies is applied, and nothing is announced
            const fine = testSet([await transfer(alice, BOB, '5', 1)]);
            const applicable = await blockOf(fine);
            await engine.ApplyInboundBlock(inboundEnvelope(applicable, 2, await expectedStateHash(fine, applicable, ATTESTOR)));
            expect(failures.length).toBe(3);
            expect(await Store.getBlocksCount()).toBe(2);
            expect(await balance(BOB)).toBe('5');
        } finally {
            nodeEvents.off(NODE_EVENTS.BLOCK_NOT_APPLIED, onFailure);
        }
    });

    it('a receiving node refuses a block whose creator key is not registered for the Accountable Node, and a block without a creator signature', async () => {
        await freshState();
        const set = testSet([await transfer(alice, BOB, '5', 1)]);

        // Signed by a key the Accountable Node 'creator' never registered: the signature verifies, the key is not the node's
        const strangerKeys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const forged = await blockOf(set, strangerKeys);
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(forged, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The registered key in the header, no signature
        const unsigned = await blockOf(set);
        unsigned.block.header.creatorApproval.signature = [];
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(unsigned, 2, '00'.repeat(32)))).rejects.toThrow('carries no creator signature');
        expect(await Store.getBlocksCount()).toBe(1);
    });

    it('while the bootstrap is open a receiving node accepts the bootstrap policy Accountable Node as the creator, and nobody else', async () => {
        await freshState();
        // The Accountable Node is registered but not ACTIVE yet; the policy names it with its key
        await Store.put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', status: AccountableNodeStatus.APPLICATION_PENDING, publicKeys: [publicKeyOf(creatorKeys)], deposit: { amount: '1000000', depositFrom: '' } })));
        const set = testSet([await transfer(alice, BOB, '5', 1)]);
        const block = await blockOf(set);

        // No policy recorded and the node not ACTIVE: refused
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The policy names another key for the node: refused
        const policy = { accountableNode: { nodeId: 'creator', publicKey: publicKeyOf(createKeyPair(SCHEME_ED25519_MLDSA65)) }, validators: [{ validatorId: 'validator1', publicKey: publicKeyOf(attestor) }], approvalThreshold: 1, approvalSender: 'validator1' };
        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, '00'.repeat(32)))).rejects.toThrow('not an ACTIVE Accountable Node signing with a registered key');

        // The policy names the node with its key: accepted
        policy.accountableNode.publicKey = publicKeyOf(creatorKeys);
        await Store.put(NSkey.bootstrapPolicy(), Buffer.from(JSON.stringify(policy)));
        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, await expectedStateHash(set, block, ATTESTOR)));
        expect(await Store.getBlocksCount()).toBe(2);
    });

    it('allOrNothing throws on the first failing transaction with its reason', async () => {
        await freshState();
        const set = testSet([await transfer(alice, BOB, '1', 1), await transfer(alice, BOB, '1', 5)]);

        await expect(checkAndApply(Store.newBlockView(), set.transactions, set.resolved, set.detached, set.txids, 'creator', { allOrNothing: true, label: 'block 2' }))
            .rejects.toThrow(`block 2: transaction ${set.txids[1]} invalid`);
    });

    it('the first transaction of a sender, sequence 1, stores its public key; a later one writes no key and reads none', async () => {
        await freshState();
        // Sequence 1 and 2 of alice in one set: the first writes her key, the second nothing
        const first = testSet([await transfer(alice, BOB, '1', 1), await transfer(alice, BOB, '1', 2)]);
        const view = Store.newBlockView();
        const result = await creatorPass(view, first, 'set 1');
        expect(result.verdicts.map(v => v.valid)).toEqual([true, true]);
        expect(publicKeyRecords(view)).toEqual({ [ALICE]: publicKeyOf(alice) });
        expect(result.txLogs[0].some(entry => entry.key === NSkey.accountPublicKey(ALICE))).toBe(true);
        expect(result.txLogs[1].some(entry => entry.key === NSkey.accountPublicKey(ALICE))).toBe(false);

        // A sender whose sequence is already above 0 in the state: no key record is written by the pass
        await freshState();
        await Store.put(NSkey.accountSequence(ALICE), encodeDeterministic('1'));
        const later = testSet([await transfer(alice, BOB, '1', 2)]);
        const laterView = Store.newBlockView();
        expect((await creatorPass(laterView, later, 'set 2')).verdicts.map(v => v.valid)).toEqual([true]);
        expect(publicKeyRecords(laterView)).toEqual({});

        // A transaction that fails leaves no key record
        await freshState();
        const failing = testSet([await transfer(bob, CAROL, '50', 1)]);
        const failingView = Store.newBlockView();
        expect((await creatorPass(failingView, failing, 'set 3')).verdicts.map(v => v.valid)).toEqual([false]);
        expect(publicKeyRecords(failingView)).toEqual({});
    });

    it('a written block stores the keys of its signers once and its signatures by hash, and the stored block is served with them', async () => {
        await freshState();
        const set = testSet([await transfer(alice, BOB, '5', 1)]);
        const block = await blockOf(set);
        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, await expectedStateHash(set, block, ATTESTOR)));

        // The sender, the attesting validator and the creator: one key record each
        for (const [address, pair] of [[ALICE, alice], [ATTESTOR, attestor], [CREATOR, creatorKeys]] as Array<[string, TxSignParam]>) {
            expect(decodeDeterministicJSON<SignerPublicKey>((await Store.get(NSkey.accountPublicKey(address)))!)).toEqual(publicKeyOf(pair));
        }
        // One signature record per envelope, under the hash the envelope names
        const stored = (await Store.getBlock(computeBlockHash(block.block)))!;
        for (const envelope of [...stored.transactions[0].signature, stored.header.attestation, stored.header.creatorApproval]) {
            expect(envelope.keysource).toBe('location');
            expect(envelope.signaturesource).toBe('hash');
            expect(signatureHash(block.detached.signatures[envelope.signature[0]])).toBe(envelope.signature[0]);
            expect(await Store.has(NSkey.signature(envelope.signature[0]))).toBe(true);
        }
        // What a peer is sent with the stored block is what the block arrived with
        expect(await Store.getBlockDetached(stored)).toEqual(block.detached);

        // The next block of the same signers writes no key record again: the two nodes' keys are already there
        const next = testSet([await transfer(alice, BOB, '1', 2)]);
        const tip = computeBlockHash(block.block);
        const attestedNext = await new Validator('validator1', attestor).signSet(2, tip, next.txids.map(txid => ({ txid, valid: true })));
        const nextBlock = await approvedBlock(next, 'creator', creatorKeys, tip, attestedNext);
        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            await checkAndApply(view, next.transactions, next.resolved, next.detached, next.txids, 'creator', { allOrNothing: true, signaturesVerified: true, label: 'next' });
            await StateBuilder.addNodeKeys(nextBlock.block, nextBlock.detached);
        });
        expect(publicKeyRecords(view)).toEqual({});
    });

    it('a receiving node refuses a block whose detached part is not exactly what its envelopes name', async () => {
        await freshState();
        const set = testSet([await transfer(alice, BOB, '5', 1)]);
        const block = await blockOf(set);
        const stateHash = await expectedStateHash(set, block, ATTESTOR);

        // A public key no envelope of the block names rides along
        const surplus: SignedBlock = { block: block.block, detached: { publicKeys: { ...block.detached.publicKeys, [BOB]: publicKeyOf(bob) }, signatures: block.detached.signatures } };
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(surplus, 2, stateHash))).rejects.toThrow('which no signature envelope names');

        // The signatures of the sender are left out
        const senderHash = block.block.transactions[0].signature[0].signature[0];
        const signatures = { ...block.detached.signatures };
        delete signatures[senderHash];
        const missing: SignedBlock = { block: block.block, detached: { publicKeys: block.detached.publicKeys, signatures } };
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(missing, 2, stateHash))).rejects.toThrow(`The signatures of the signature hash ${senderHash} are not supplied`);

        // Another key under the sender's address
        const swapped: SignedBlock = { block: block.block, detached: { publicKeys: { ...block.detached.publicKeys, [ALICE]: publicKeyOf(bob) }, signatures: block.detached.signatures } };
        await expect(new EngineValidator().ApplyInboundBlock(inboundEnvelope(swapped, 2, stateHash))).rejects.toThrow('does not give that address');
        expect(await Store.getBlocksCount()).toBe(1);

        // The block as it was built applies
        await new EngineValidator().ApplyInboundBlock(inboundEnvelope(block, 2, stateHash));
        expect(await Store.getBlocksCount()).toBe(2);
    });
});
