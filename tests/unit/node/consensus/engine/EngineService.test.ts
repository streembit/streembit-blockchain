// tests/unit/node/consensus/engine/EngineService.test.ts
// Verifies the hand-over of an incoming block from the network side to the engine service, on a validator. The
// network side (PeerMesh.deliverInboundBlock) emits the node event BLOCK_RECEIVED and does nothing else with the
// block; the engine service gives it to the engine, which decides what the block is to this node's chain, and
// answers through the callback: the next block is applied, a duplicate is answered as applied, a conflicting block, a wrong hash
// and an envelope without a block are refused with their errors, and a block further ahead is refused as a gap
// with the node event BLOCK_GAP emitted. Before the engine service is started nothing takes a block.
// On a machine of the Accountable Node the engine service answers the cluster service's leave-active request: it
// stops the batcher from cutting a further set, waits until the set in work is released, answers, and lets the
// batcher run again.

import { describe, it, expect, beforeAll, afterAll, mock } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { inboundEnvelope } from '../../../../setup/blocks';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { checkAndApply } from '../../../../../node/src/consensus/engine/BlockPass';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { initEngineService } from '../../../../../node/src/consensus/engine/EngineService';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { getPeerMesh } from '../../../../../node/src/api/rest/service/PeerMesh';
import { createApprovedBlock } from '../../../../../node/src/core/block/Block';
import { ChainId, Version } from '../../../../../node/src/common/services/config';
import { initCluster } from '../../../../../node/src/common/services/cluster';
import { initTransactionPool, destroyTransactionPool } from '../../../../../node/src/mempool/TransactionPool';
import { initTransactionBatcher, destroyTransactionBatcher } from '../../../../../node/src/mempool/TransactionBatcher';
import { initRegistry } from '../../../../../node/src/common/services/registry';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import { logger } from '../../../../../node/src/common/util/logger';
import { generateKeyPair, createUserAddress, buildTransferTx, computeTxId, signTransaction, SoftwareSigner, encodeDeterministic, decodeDeterministic } from 'streembit-bc-sdk';
import { NSkey, AssetId, AccountableNodeStatus } from 'streembit-bc-types';
import type { Block, Transaction, NodeIdentity } from 'streembit-bc-types';

const TIMESTAMP = 1760700000000;
const PARENT = 'ef'.repeat(32);
const attestor = generateKeyPair();
const ATTESTOR = createUserAddress(attestor.publicKey);
const alice = generateKeyPair();
const ALICE = createUserAddress(alice.publicKey);
const BOB = createUserAddress(generateKeyPair().publicKey);
const CAROL = createUserAddress(generateKeyPair().publicKey);
// The creator of every received block: the ACTIVE Accountable Node 'creator', signing with its registered key
const creatorKeys = generateKeyPair();
const creator = { nodeId: 'creator', role: 'creator', publicKey: creatorKeys.publicKey, privateKey: creatorKeys.privateKey } as NodeIdentity;
// A validator's config must name an Accountable Node peer
const CREATOR_PEER = { nodeId: 'creator', name: 'Creator Node', roles: ['creator'], baseUrl: 'http://127.0.0.1:19930', publicKey: creatorKeys.publicKey };

async function transfer(to: string, amount: string, sequence: number): Promise<Transaction> {
    const unsigned = buildTransferTx({ chainId: ChainId(), version: Version(), from: ALICE, to, amount, asset: AssetId.SBRIT, sequence, timestamp: TIMESTAMP + sequence });
    return signTransaction(unsigned, [new SoftwareSigner(alice.privateKey)]);
}

async function balance(address: string): Promise<string> {
    const raw = await Store.get(NSkey.accountBalance(address, AssetId.SBRIT));
    return raw ? decodeDeterministic(raw) : '0';
}

/** A block of the creator on the given parent, attested by validator1, with the state hash the creator sends */
async function blockOn(parent: string, txs: Transaction[]): Promise<{ block: Block; stateHash: string }> {
    const attestation = await new Validator('validator1', attestor.publicKey, attestor.privateKey).validateSet(1, parent, txs, 'creator');
    const view = Store.newBlockView();
    const stateHash = await Store.runPass(view, async () => {
        await checkAndApply(view, txs, txs.map(tx => computeTxId(tx)), 'creator', { allOrNothing: true, signaturesVerified: true, label: 'expected' });
        await StateBuilder.creditFees(ATTESTOR);
        return StateBuilder.stateHashOf(view.toBatchOps());
    });
    return { block: createApprovedBlock(txs, creator, parent, attestation), stateHash };
}

async function refusal(run: () => Promise<unknown>): Promise<{ code: string; message: string }> {
    try {
        await run();
    } catch (error) {
        return { code: (error as { code?: string }).code ?? '', message: error instanceof Error ? error.message : String(error) };
    }
    return { code: '', message: '' };
}

describe('Engine service: a block handed over by the network side', () => {
    let gaps = 0;
    const onGap = (): void => { gaps += 1; };
    let warnMock: ReturnType<typeof mock.method>;
    let applied: { block: Block; stateHash: string };

    beforeAll(async () => {
        setupTests('engine-service', { role: 'validator', peers: [CREATOR_PEER] });
        await initCluster();
        await initRegistry();
        // A chain state of one block at the tip PARENT, the creator admitted, validator1 ACTIVE, alice funded
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await Store.put(NSkey.metaBlockCount(), encodeDeterministic('1'));
        await Store.put(NSkey.metaTip(), encodeDeterministic(PARENT));
        await Store.put(NSkey.genesisTimestamp(), encodeDeterministic(String(TIMESTAMP - 1000)));
        await Store.put(NSkey.accountableNodeData('creator'), Buffer.from(JSON.stringify({ nodeId: 'creator', status: AccountableNodeStatus.ACTIVE, publicKeys: [creatorKeys.publicKey.toLowerCase()], deposit: { amount: '1000000', depositFrom: createUserAddress(creatorKeys.publicKey) } })));
        await Store.put(NSkey.validatorData('validator1'), Buffer.from(JSON.stringify({ vid: 'validator1', publicKeys: [attestor.publicKey.toLowerCase()], status: 'ACTIVE' })));
        await Store.put(NSkey.accountBalance(ALICE, AssetId.SBRIT), encodeDeterministic('100'));

        nodeEvents.on(NODE_EVENTS.BLOCK_GAP, onGap);
        warnMock = mock.method(logger, 'warn', () => undefined);
        applied = await blockOn(PARENT, [await transfer(BOB, '5', 1)]);
    });

    afterAll(async () => {
        nodeEvents.off(NODE_EVENTS.BLOCK_GAP, onGap);
        warnMock.mock.restore();
        await Store.closeStorage();
        cleanupTestEnvironment('engine-service');
    });

    it('nothing takes a block before the engine service is started', async () => {
        const refused = await refusal(() => getPeerMesh().deliverInboundBlock(inboundEnvelope(applied.block, 2, applied.stateHash)));
        expect(refused.code).toBe('ERR_NOT_INITIALIZED');
        expect(refused.message).toContain('No module takes incoming blocks');
        expect(await Store.getBlocksCount()).toBe(1);
    });

    it('the next block is applied by the engine and answered with its cursor', async () => {
        await initEngineService();
        const envelope = inboundEnvelope(applied.block, 2, applied.stateHash);
        const cursor = await getPeerMesh().deliverInboundBlock(envelope);
        expect(cursor).toEqual(envelope.cursor);
        expect(await Store.getBlocksCount()).toBe(2);
        expect(await balance(ALICE)).toBe('94.99');
        expect(await balance(BOB)).toBe('5');
    });

    it('the same block again is a duplicate: answered as applied and written once', async () => {
        const envelope = inboundEnvelope(applied.block, 2, applied.stateHash);
        const cursor = await getPeerMesh().deliverInboundBlock(envelope);
        expect(cursor).toEqual(envelope.cursor);
        expect(await Store.getBlocksCount()).toBe(2);
        expect(await balance(BOB)).toBe('5');
    });

    it('a different block at a height this node has is refused as a conflict', async () => {
        const other = await blockOn(PARENT, [await transfer(CAROL, '7', 2)]);
        const refused = await refusal(() => getPeerMesh().deliverInboundBlock(inboundEnvelope(other.block, 2, other.stateHash)));
        expect(refused.code).toBe('ERR_INVALID_BLOCK');
        expect(refused.message).toBe('Conflicting block at existing height');
        expect(await Store.getBlocksCount()).toBe(2);
        expect(await balance(CAROL)).toBe('0');
    });

    it('a block whose hash is not the one its cursor names is refused', async () => {
        const envelope = inboundEnvelope(applied.block, 3, applied.stateHash);
        envelope.cursor.hash = 'aa'.repeat(32);
        const refused = await refusal(() => getPeerMesh().deliverInboundBlock(envelope));
        expect(refused.code).toBe('ERR_INVALID_BLOCK');
        expect(refused.message).toBe('Block hash mismatch');
    });

    it('an envelope without a block is refused', async () => {
        const envelope = { cursor: { height: 3, hash: 'ff' } } as unknown as ReturnType<typeof inboundEnvelope>;
        const refused = await refusal(() => getPeerMesh().deliverInboundBlock(envelope));
        expect(refused.code).toBe('ERR_INVALID_JSON');
        expect(refused.message).toBe('Missing block envelope payload');
    });

    it('a block more than one ahead is refused as a gap, and the gap is announced once', async () => {
        gaps = 0;
        const refused = await refusal(() => getPeerMesh().deliverInboundBlock(inboundEnvelope(applied.block, 4, applied.stateHash)));
        expect(refused.code).toBe('ERR_SYNC_FAILED');
        expect(refused.message).toBe('Block height gap detected');
        expect(gaps).toBe(1);
        expect(await Store.getBlocksCount()).toBe(2);
    });

    it('blocks handed over at the same moment are applied one after the other', async () => {
        const tip = await Store.getTipHash();
        const third = await blockOn(tip, [await transfer(CAROL, '1', 2)]);
        const envelope = inboundEnvelope(third.block, 3, third.stateHash);
        const [first, second] = await Promise.all([getPeerMesh().deliverInboundBlock(envelope), getPeerMesh().deliverInboundBlock(envelope)]);
        expect(first).toEqual(envelope.cursor);
        expect(second).toEqual(envelope.cursor);
        expect(await Store.getBlocksCount()).toBe(3);
        expect(await balance(CAROL)).toBe('1');
    });
});

describe('Engine service: the machine is about to stop being active', () => {
    let infoMock: ReturnType<typeof mock.method>;

    beforeAll(async () => {
        setupTests('engine-service-creator');
        await initCluster();
        await initRegistry();
        initTransactionPool();
        initTransactionBatcher();
        infoMock = mock.method(logger, 'info', () => undefined);
        await initEngineService();
    });

    afterAll(() => {
        infoMock.mock.restore();
        destroyTransactionBatcher();
        destroyTransactionPool();
        cleanupTestEnvironment('engine-service-creator');
    });

    it('with no set in work the request is answered, and the batcher cuts sets again', async () => {
        const { getTransactionBatcher } = await import('../../../../../node/src/mempool/TransactionBatcher');
        let answered = 0;
        expect(nodeEvents.emit(NODE_EVENTS.LEAVE_ACTIVE_REQUEST, () => { answered += 1; })).toBe(true);
        await new Promise(resolve => setImmediate(resolve));
        expect(answered).toBe(1);
        expect(getTransactionBatcher().stats().paused).toBe(false);
    });

    it('with a set in work the batcher is stopped and the request is answered only once that set is released', async () => {
        const { getTransactionBatcher } = await import('../../../../../node/src/mempool/TransactionBatcher');
        const batcher = getTransactionBatcher();
        // The set in work, as the batcher reports it: released when the test says so
        let release: () => void = () => undefined;
        const idle = mock.method(batcher, 'idle', () => new Promise<void>(resolve => { release = resolve; }));
        try {
            let answered = 0;
            nodeEvents.emit(NODE_EVENTS.LEAVE_ACTIVE_REQUEST, () => { answered += 1; });
            await new Promise(resolve => setImmediate(resolve));
            expect(idle.mock.callCount()).toBe(1);
            expect(batcher.stats().paused).toBe(true);
            expect(answered).toBe(0);

            release();
            await new Promise(resolve => setImmediate(resolve));
            expect(answered).toBe(1);
            expect(batcher.stats().paused).toBe(false);
        } finally {
            idle.mock.restore();
        }
    });
});
