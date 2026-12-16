// tests/unit/node/api/rest/faucet.test.ts
// Verifies the faucet route of the public API: the Accountable Node of devnet and of testnet pays FAUCET_AMOUNT
// from its own address, mainnet rejects every call with 403 and submits nothing, a validator rejects, and the
// address and balance limits hold. No mempool or engine runs: a listener on the node's submit event stands in for them,
// records each submitted transaction, applies its sequence and answers it as included.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import type { TestConfigOverrides } from '../../../../setup/testEnv';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import * as Store from '../../../../../node/src/storage/index';
import { buildExternalServer } from '../../../../../node/src/api/rest/external';
import { initCluster, joinCluster } from '../../../../../node/src/common/services/cluster';
import { PUBLIC_ROUTES } from '../../../../../node/src/api/rest/routes/public';
import { FAUCET_AMOUNT } from '../../../../../node/src/api/rest/routes/public/handlers';
import { initRegistry, getCurrentNodeIdentity } from '../../../../../node/src/common/services/registry';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { createKeyPair, encodePublicKey, createUserAddress, createContractAddress, computeTxId, encodeDeterministic } from 'streembit-bc-sdk';
import { NSkey, AssetId, TxType, SBRIT_FEE_AMOUNT, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { Transaction, TransactionSubmission } from 'streembit-bc-types';
import type { FastifyInstance } from 'fastify';

// Each suite listens on its own port: a connection kept alive to a closed server is never reused
let nextPort = 19981;
let baseUrl = '';

// A validator's config must name an Accountable Node peer
const CREATOR_PEER = { nodeId: 'creator-node', name: 'Creator Node', roles: ['creator', 'public'], baseUrl: 'http://127.0.0.1:19980', publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };

interface FaucetAnswer { status: number; body: any; }

function newAddress(): string {
    return createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
}

async function postFaucet(body: string | null): Promise<FaucetAnswer> {
    const init: RequestInit = body === null
        ? { method: 'POST', signal: AbortSignal.timeout(5000) }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000) };
    const response = await fetch(`${baseUrl}${PUBLIC_ROUTES.faucet}`, init);
    return { status: response.status, body: await response.json() };
}

function requestFor(address: string): Promise<FaucetAnswer> {
    return postFaucet(JSON.stringify({ address }));
}

/**
 * One server on the given network and role, with an in-memory store, the node's own address funded with
 * nodeBalance, and the stand-in for the mempool. submitted holds every transaction that reached the submit event.
 */
class FaucetSuite {
    server: FastifyInstance | null = null;
    submitted: Transaction[] = [];
    nodeAddress = '';

    constructor(private readonly name: string, private readonly overrides: TestConfigOverrides, private readonly nodeBalance: string) { }

    private readonly onSubmit = (requestId: string, submission: TransactionSubmission): void => {
        const tx = submission.transaction;
        this.submitted.push(tx);
        void Store.put(NSkey.accountSequence(tx.from), encodeDeterministic(String(tx.sequence))).then(() => {
            eventBus.emit(EVENTS.TRANSACTION_RESPONSE, { requestId, success: true, txId: computeTxId(tx) });
        });
    };

    async start(): Promise<void> {
        setupTests(this.name, this.overrides);
        // The faucet is a write route: it asks the cluster service whether this machine is the active one
        await initCluster();
        await joinCluster();
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));

        const identity = await getCurrentNodeIdentity();
        this.nodeAddress = createUserAddress(identity.publicKey);
        await Store.put(NSkey.accountBalance(this.nodeAddress, AssetId.SBRIT), encodeDeterministic(this.nodeBalance));

        nodeEvents.on(NODE_EVENTS.TRANSACTION_SUBMIT, this.onSubmit);
        this.server = buildExternalServer();
        const port = nextPort++;
        await this.server.listen({ port, host: '127.0.0.1' });
        baseUrl = `http://127.0.0.1:${port}`;
    }

    async stop(): Promise<void> {
        nodeEvents.off(NODE_EVENTS.TRANSACTION_SUBMIT, this.onSubmit);
        if (this.server) {
            await this.server.close();
            this.server = null;
        }
        await Store.closeStorage();
        cleanupTestEnvironment(this.name);
    }
}

/** A faucet grant as the route must submit it: a 0.5 SBRIT transfer from the node's own address to the requester */
function expectGrant(tx: Transaction, from: string, to: string): void {
    expect(tx.type).toBe(TxType.TRANSFER);
    expect(tx.from).toBe(from);
    expect(tx.to).toBe(to);
    expect(tx.amount).toBe(FAUCET_AMOUNT);
    expect(tx.asset).toBe(AssetId.SBRIT);
}

for (const network of ['devnet', 'testnet'] as const) {
    describe(`Faucet route on ${network}`, () => {
        const suite = new FaucetSuite(`faucet-${network}`, { network }, '100');

        beforeAll(() => suite.start());
        afterAll(() => suite.stop());

        it('pays the faucet amount from the node address to a new address', async () => {
            const address = newAddress();
            const result = await requestFor(address);
            expect(result.status).toBe(200);
            expect(result.body.status).toBe('included');
            expect(result.body.amount).toBe(FAUCET_AMOUNT);
            expect(suite.submitted).toHaveLength(1);
            expectGrant(suite.submitted[0], suite.nodeAddress, address);
            expect(result.body.txid).toBe(computeTxId(suite.submitted[0]));
        });

        it('rejects an invalid address, a contract address and a body without an address, and submits nothing', async () => {
            const before = suite.submitted.length;
            const contract = createContractAddress('dist/node/smart-contracts/test.js', createKeyPair(SCHEME_ED25519_MLDSA65));
            for (const body of [JSON.stringify({ address: 'not-an-address' }), JSON.stringify({ address: contract }), '{}', '[]']) {
                const result = await postFaucet(body);
                expect(result.status).toBe(400);
                expect(result.body.error).toBe('ERR_INVALID_ADDRESS');
            }
            expect(suite.submitted).toHaveLength(before);
        });

        it('refuses an address that holds the faucet amount and pays one that holds just below it', async () => {
            const before = suite.submitted.length;
            const full = newAddress();
            await Store.put(NSkey.accountBalance(full, AssetId.SBRIT), encodeDeterministic(FAUCET_AMOUNT));
            const refused = await requestFor(full);
            expect(refused.status).toBe(400);
            expect(refused.body.error).toBe('ERR_INVALID_TRANSACTION');
            expect(suite.submitted).toHaveLength(before);

            const below = newAddress();
            await Store.put(NSkey.accountBalance(below, AssetId.SBRIT), encodeDeterministic('0.49'));
            const paid = await requestFor(below);
            expect(paid.status).toBe(200);
            expect(suite.submitted).toHaveLength(before + 1);
            expectGrant(suite.submitted[before], suite.nodeAddress, below);
        });

        it('gives two requests made at the same moment consecutive sequences', async () => {
            const before = suite.submitted.length;
            const results = await Promise.all([requestFor(newAddress()), requestFor(newAddress())]);
            expect(results[0].status).toBe(200);
            expect(results[1].status).toBe(200);
            expect(suite.submitted).toHaveLength(before + 2);
            expect(suite.submitted[before + 1].sequence).toBe(suite.submitted[before].sequence + 1);
        });
    });
}

describe('Faucet route on mainnet', () => {
    const suite = new FaucetSuite('faucet-mainnet', { network: 'mainnet' }, '100');

    beforeAll(() => suite.start());
    afterAll(() => suite.stop());

    it('rejects a valid request with 403 and submits nothing', async () => {
        const result = await requestFor(newAddress());
        expect(result.status).toBe(403);
        expect(result.body.error).toBe('ERR_FORBIDDEN');
        expect(suite.submitted).toHaveLength(0);
    });

    it('rejects an invalid address, a body without an address and a request without a body with 403', async () => {
        for (const body of [JSON.stringify({ address: 'not-an-address' }), '{}', '[]', null]) {
            const result = await postFaucet(body);
            expect(result.status).toBe(403);
            expect(result.body.error).toBe('ERR_FORBIDDEN');
        }
        expect(suite.submitted).toHaveLength(0);
    });

    it('does not move the balance of the node address or of the requester', async () => {
        const address = newAddress();
        await requestFor(address);
        expect(await Store.get(NSkey.accountBalance(address, AssetId.SBRIT))).toBe(undefined);
        expect(suite.submitted).toHaveLength(0);
    });
});

describe('Faucet route on a validator', () => {
    const suite = new FaucetSuite('faucet-validator', { network: 'devnet', role: 'validator', peers: [CREATOR_PEER] }, '100');

    beforeAll(() => suite.start());
    afterAll(() => suite.stop());

    it('has no faucet route: only the Accountable Node serves it', async () => {
        const result = await requestFor(newAddress());
        expect(result.status).toBe(404);
        expect(suite.submitted).toHaveLength(0);
    });
});

describe('Faucet route with an empty faucet', () => {
    // Exactly the faucet amount: the fee on top of it is missing
    const suite = new FaucetSuite('faucet-empty', { network: 'devnet' }, FAUCET_AMOUNT);

    beforeAll(() => suite.start());
    afterAll(() => suite.stop());

    it('refuses while the node address holds less than the amount plus the fee', async () => {
        const result = await requestFor(newAddress());
        expect(result.status).toBe(400);
        expect(result.body.error).toBe('ERR_INSUFFICIENT_BALANCE');
        expect(suite.submitted).toHaveLength(0);
    });

    it('pays once the node address holds the amount plus the fee', async () => {
        const required = (Number(FAUCET_AMOUNT) + Number(SBRIT_FEE_AMOUNT)).toString();
        await Store.put(NSkey.accountBalance(suite.nodeAddress, AssetId.SBRIT), encodeDeterministic(required));
        const address = newAddress();
        const result = await requestFor(address);
        expect(result.status).toBe(200);
        expect(suite.submitted).toHaveLength(1);
        expectGrant(suite.submitted[0], suite.nodeAddress, address);
    });
});
