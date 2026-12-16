// tests/unit/node/accountable_node/LookupClient.test.ts
// Verifies the Accountable Node's lookup client against docs/contracts/external-payment-design.md, section 9:
// request cells become jobs at the worker, vanished cells withdraw them, a restart registers what is present,
// results are turned into signed callback contract calls and acknowledged only when the call is accepted,
// a refused call stays unacknowledged and is logged once, and the worker's reachability is reported.
// The worker is a stub HTTP server; the mempool is a stub listener on the node's transaction submit event.

import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { describe, it, expect, beforeAll, afterAll, mock } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
import * as Store from '../../../../node/src/storage/index';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { NSkey, TxType, ContractFiles, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { LookupRequest, ContractCallTransaction, DetachedSignatures, TransactionSubmission } from 'streembit-bc-types';
import { createContractAddress, encodeDeterministic, createKeyPair, samePublicKey, decodeDeterministicJSON, resolveTransaction } from 'streembit-bc-sdk';
import nodeEvents, { NODE_EVENTS } from '../../../../node/src/common/services/nodeevents';
import { GetNodeIdentity } from '../../../../node/src/common/services/config';
import { initRegistry } from '../../../../node/src/common/services/registry';
import { logger } from '../../../../node/src/common/util/logger';
import { LookupClient, type LookupResult } from '../../../../node/src/accountable_node/LookupClient';

const CID = createContractAddress(ContractFiles.EXTERNAL_PAYMENT, createKeyPair(SCHEME_ED25519_MLDSA65));

interface WorkerStub {
    server: Server;
    url: string;
    jobs: Map<string, unknown>;
    deleted: string[];
    results: LookupResult[];
    acked: string[];
    requests: Array<{ method: string; path: string }>;
    down: boolean;
    // Job ids the worker refuses with 400 on registration
    refuse: Set<string>;
    // Job ids whose acknowledgement the worker answers with 404, as for a result it already dropped
    unknownAck: Set<string>;
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise(resolve => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => resolve(body));
    });
}

async function startWorker(): Promise<WorkerStub> {
    const stub: WorkerStub = { server: null as unknown as Server, url: '', jobs: new Map(), deleted: [], results: [], acked: [], requests: [], down: false, refuse: new Set(), unknownAck: new Set() };
    stub.server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const method = req.method ?? '';
        const path = decodeURIComponent(req.url ?? '');
        stub.requests.push({ method, path });
        if (stub.down) {
            res.writeHead(503).end();
            return;
        }
        const reply = (status: number, body?: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(body === undefined ? '' : JSON.stringify(body));
        };
        if (method === 'POST' && path === '/lookups') {
            const job = JSON.parse(await readBody(req));
            if (stub.refuse.has(job.id)) {
                return reply(400, { error: 'malformed job' });
            }
            stub.jobs.set(job.id, job);
            return reply(200, { id: job.id });
        }
        if (method === 'DELETE' && path.startsWith('/lookups/')) {
            const id = path.slice('/lookups/'.length);
            stub.jobs.delete(id);
            stub.deleted.push(id);
            return reply(200);
        }
        if (method === 'GET' && path === '/lookups/results') {
            return reply(200, stub.results);
        }
        if (method === 'POST' && path.startsWith('/lookups/') && path.endsWith('/ack')) {
            const id = path.slice('/lookups/'.length, -'/ack'.length);
            if (stub.unknownAck.has(id)) {
                stub.results = stub.results.filter(r => r.id !== id);
                return reply(404, { error: 'ERR_NOT_FOUND' });
            }
            stub.acked.push(id);
            stub.results = stub.results.filter(r => r.id !== id);
            return reply(200);
        }
        reply(404);
    });
    await new Promise<void>(resolve => stub.server.listen(0, '127.0.0.1', () => resolve()));
    const address = stub.server.address();
    stub.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    return stub;
}

function request(id: string, address: string): LookupRequest {
    return { id, type: 'btc-address', origin: 'external_payment_v1', params: { address, expectedSats: 1000, confirmations: 3, deadline: 1_700_000_000_000 }, callback: { method: 'settle', params: { saleId: id.split(':')[0] } } };
}

async function writeRequest(req: LookupRequest): Promise<void> {
    await Store.put(NSkey.lookupRequest(CID, req.id), encodeDeterministic(JSON.stringify(req)));
}

function result(id: string): LookupResult {
    return { id: `${CID}:${id}`, verdict: 'reached', observation: { chain: 'bitcoin', address: 'addr', tipHeight: 10, outputs: [{ txid: '00'.repeat(32), vout: 0, sats: 1000, blockHeight: 7, confirmations: 3 }], totalSats: 1000 } };
}

function finalizeBlock(): void {
    eventBus.emit(EVENTS.BLOCK_FINALIZED, {} as never, 0, 'hash', []);
}

async function settle(ms = 150): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, ms));
}

describe('LookupClient', () => {
    let worker: WorkerStub;
    const submitted: ContractCallTransaction[] = [];
    // The detached part each submitted transaction came with, in the same order
    const submittedDetached: DetachedSignatures[] = [];
    let mempoolVerdict: { success: boolean; errors?: string[] } = { success: true };

    beforeAll(async () => {
        setupTests('lookup-client');
        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);
        await initRegistry();
        // The contract metadata the call builder reads
        await Store.put(NSkey.accountMeta(CID), Buffer.from(JSON.stringify({ type: 'contract', cid: CID, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32), location: 'fs', versions: [] })));
        // The mempool: every submitted transaction is answered with the current verdict
        nodeEvents.on(NODE_EVENTS.TRANSACTION_SUBMIT, (requestId: string, submission: TransactionSubmission) => {
            submitted.push(submission.transaction as ContractCallTransaction);
            submittedDetached.push(submission.detached);
            setTimeout(() => eventBus.emit(EVENTS.TRANSACTION_RESPONSE, { requestId, success: mempoolVerdict.success, errors: mempoolVerdict.errors }), 5);
        });
        worker = await startWorker();
    });

    afterAll(async () => {
        await new Promise<void>(resolve => worker.server.close(() => resolve()));
        cleanupTestEnvironment('lookup-client');
    });

    it('registers the request cells present at start and the ones a block adds, withdraws the ones a block removes', async () => {
        await writeRequest(request('sale1:payment', 'addr1'));
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000 });
        await client.start();
        expect(Array.from(worker.jobs.keys())).toEqual([`${CID}:sale1:payment`]);
        expect(worker.jobs.get(`${CID}:sale1:payment`)).toEqual({ id: `${CID}:sale1:payment`, type: 'btc-address', origin: 'external_payment_v1', params: { address: 'addr1', expectedSats: 1000, confirmations: 3, deadline: 1_700_000_000_000 } });
        expect(client.status().openRequests).toBe(1);
        expect(client.status().workerReachable).toBe(true);

        await writeRequest(request('sale2:payment', 'addr2'));
        finalizeBlock();
        await client.sync();
        expect(worker.jobs.has(`${CID}:sale2:payment`)).toBe(true);
        expect(client.status().openRequests).toBe(2);

        await Store.del(NSkey.lookupRequest(CID, 'sale1:payment'));
        finalizeBlock();
        await client.sync();
        expect(worker.deleted).toEqual([`${CID}:sale1:payment`]);
        expect(worker.jobs.has(`${CID}:sale1:payment`)).toBe(false);
        expect(client.status().openRequests).toBe(1);
        client.stop();
    });

    it('a job the worker refuses is logged once and skipped, the jobs behind it are still registered and withdrawn', async () => {
        const errors = mock.method(logger, 'error', () => undefined);
        await writeRequest(request('bad:payment', 'addr-bad'));
        await writeRequest(request('sale3:payment', 'addr3'));
        worker.refuse.add(`${CID}:bad:payment`);
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000 });
        await client.start();
        expect(worker.jobs.has(`${CID}:bad:payment`)).toBe(false);
        expect(worker.jobs.has(`${CID}:sale3:payment`)).toBe(true);
        expect(client.status().workerReachable).toBe(true);
        expect(String(client.status().lastError)).toContain('HTTP 400');
        const before = worker.requests.length;
        finalizeBlock();
        await client.sync();
        finalizeBlock();
        await client.sync();
        // no new registration attempt of the refused job
        expect(worker.requests.slice(before).filter(r => r.method === 'POST' && r.path === '/lookups')).toHaveLength(0);
        expect(errors.mock.calls.filter(c => String(c.arguments[0]).includes('refused the registration'))).toHaveLength(1);
        // a withdrawal still works while the refused job stands
        await Store.del(NSkey.lookupRequest(CID, 'sale3:payment'));
        finalizeBlock();
        await client.sync();
        expect(worker.deleted).toContain(`${CID}:sale3:payment`);
        // the refused job is retried when its cell changes
        worker.refuse.clear();
        await writeRequest(request('bad:payment', 'addr-bad-fixed'));
        finalizeBlock();
        await client.sync();
        expect(worker.jobs.has(`${CID}:bad:payment`)).toBe(true);
        await Store.del(NSkey.lookupRequest(CID, 'bad:payment'));
        finalizeBlock();
        await client.sync();
        errors.mock.restore();
        client.stop();
    });

    it('turns a result into a signed callback call and acknowledges the job once the call is accepted', async () => {
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000 });
        await client.start();
        worker.results.push(result('sale2:payment'));
        submitted.length = 0;
        submittedDetached.length = 0;
        await client.poll();
        expect(submitted).toHaveLength(1);
        const tx = submitted[0];
        expect(tx.type).toBe(TxType.CONTRACT_CALL);
        expect(tx.to).toBe(CID);
        expect(tx.method).toBe('settle');
        // The call is signed with the node's key: the key and the signature are beside the compact transaction
        expect(samePublicKey(resolveTransaction(tx, submittedDetached[0]).signature[0], GetNodeIdentity().publicKey)).toBe(true);
        const params = decodeDeterministicJSON<{ saleId: string; observation: { totalSats: number } }>(Buffer.from(tx.data, 'hex'));
        expect(params.saleId).toBe('sale2');
        expect(params.observation.totalSats).toBe(1000);
        expect(worker.acked).toEqual([`${CID}:sale2:payment`]);
        expect(worker.results).toHaveLength(0);
        expect(client.status().lastCallbackVerdict).toBe('included');
        client.stop();
    });

    it('leaves a refused callback unacknowledged, logs it once, and retries on the next poll', async () => {
        const errors = mock.method(logger, 'error', () => undefined);
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000 });
        await client.start();
        mempoolVerdict = { success: false, errors: ['Error ERR_CONTRACT_EXECUTION_FAILED: Sale sale2 is RELEASED, nothing to settle'] };
        worker.results.push(result('sale2:payment'));
        worker.acked.length = 0;
        submitted.length = 0;
        await client.poll();
        await client.poll();
        expect(submitted).toHaveLength(2);
        expect(worker.acked).toHaveLength(0);
        expect(worker.results).toHaveLength(1);
        expect(client.status().lastCallbackVerdict).toBe('rejected');
        expect(String(client.status().lastError)).toContain('nothing to settle');
        const refusedLines = errors.mock.calls.filter(c => String(c.arguments[0]).includes('refused'));
        expect(refusedLines).toHaveLength(1);
        mempoolVerdict = { success: true };
        await client.poll();
        expect(worker.acked).toEqual([`${CID}:sale2:payment`]);
        errors.mock.restore();
        client.stop();
    });

    it('acknowledges a late result whose request cell is gone without calling any contract', async () => {
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000 });
        await client.start();
        worker.results.push(result('gone:payment'));
        worker.acked.length = 0;
        submitted.length = 0;
        await client.poll();
        expect(submitted).toHaveLength(0);
        expect(worker.acked).toEqual([`${CID}:gone:payment`]);
        client.stop();
    });

    it('a 404 on an acknowledgement is the result already dropped, not the worker unreachable', async () => {
        const errors = mock.method(logger, 'error', () => undefined);
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000 });
        await client.start();
        mempoolVerdict = { success: true };
        worker.results.push(result('sale4:payment'));
        worker.unknownAck.add(`${CID}:sale4:payment`);
        await writeRequest(request('sale4:payment', 'addr4'));
        submitted.length = 0;
        await client.poll();
        expect(submitted).toHaveLength(1);
        expect(client.status().workerReachable).toBe(true);
        expect(client.status().lastCallbackVerdict).toBe('included');
        expect(errors.mock.calls.filter(c => String(c.arguments[0]).includes('unreachable'))).toHaveLength(0);
        await Store.del(NSkey.lookupRequest(CID, 'sale4:payment'));
        finalizeBlock();
        await client.sync();
        errors.mock.restore();
        client.stop();
    });

    it('registers every open request again on the resync poll, so a worker that lost its store heals by itself', async () => {
        await writeRequest(request('sale5:payment', 'addr5'));
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000, resyncEvery: 2 });
        await client.start();
        expect(worker.jobs.has(`${CID}:sale5:payment`)).toBe(true);
        // the worker loses its store
        worker.jobs.clear();
        const before = worker.requests.length;
        await client.poll();
        expect(worker.jobs.has(`${CID}:sale5:payment`)).toBe(false);
        expect(worker.requests.slice(before).filter(r => r.method === 'POST' && r.path === '/lookups')).toHaveLength(0);
        await client.poll();
        // every request cell present on the chain is registered again, this one and the ones earlier tests left open
        expect(worker.jobs.has(`${CID}:sale5:payment`)).toBe(true);
        expect(worker.requests.slice(before).filter(r => r.method === 'POST' && r.path === '/lookups')).toHaveLength(client.status().openRequests);
        await Store.del(NSkey.lookupRequest(CID, 'sale5:payment'));
        finalizeBlock();
        await client.sync();
        client.stop();
    });

    it('reports the worker unreachable once and reachable again once', async () => {
        const errors = mock.method(logger, 'error', () => undefined);
        const infos = mock.method(logger, 'info', () => undefined);
        const client = new LookupClient({ workerUrl: worker.url, pollMs: 60_000 });
        await client.start();
        worker.down = true;
        await client.poll();
        await client.poll();
        expect(client.status().workerReachable).toBe(false);
        expect(errors.mock.calls.filter(c => String(c.arguments[0]).includes('unreachable'))).toHaveLength(1);
        worker.down = false;
        await client.poll();
        expect(client.status().workerReachable).toBe(true);
        expect(infos.mock.calls.filter(c => String(c.arguments[0]).includes('reachable again'))).toHaveLength(1);
        errors.mock.restore();
        infos.mock.restore();
        client.stop();
        await settle(10);
    });
});
