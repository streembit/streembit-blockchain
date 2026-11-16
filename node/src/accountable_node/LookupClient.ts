/**
 * Lookup client of the Accountable Node
 *
 * A smart contract that needs a fact from outside the chain writes a lookup request cell under
 * lookup/request/<cid>/<id> (NSkey.lookupRequest) naming the lookup and the method of its own to call back with the
 * result. This client, running on the Accountable Node only, is the generic bridge between those cells and the
 * lookup worker, the separate application that watches external chains:
 *
 *  - after each applied block it compares the request cells with the jobs it registered: a new cell becomes a job
 *    at the worker (POST /lookups), a vanished cell withdraws its job (DELETE /lookups/:id); on start it registers
 *    every cell present, so the worker's store and the chain state converge after a restart on either side;
 *  - every resyncEvery polls it registers every open request again, whether it believes the worker has it or not;
 *    the worker answers an identical job with 200 and changes nothing, so a worker that lost its store gets every
 *    job back within that period without anyone acting;
 *  - every pollMs it asks the worker for completed jobs (GET /lookups/results), builds for each one a CONTRACT_CALL
 *    to the request's contract and callback method with the fixed parameters plus the observation, signs it with
 *    the node identity key, submits it through the node's own mempool, and acknowledges the job
 *    (POST /lookups/:id/ack) once the call is accepted; a refused call is logged with its reason and comes back on
 *    the next poll.
 *
 * The client knows no contract. One call in flight at a time, since one address lands one transaction per block.
 * Nothing on the node listens for the worker. Design: docs/contracts/external-payment-design.md, section 9.
 */

import eventBus, { EVENTS } from 'streembit-bc-events';
import { NSkey, TxType, AssetId } from 'streembit-bc-types';
import type { LookupRequest, ExternalPaymentObservation, NodeIdentity } from 'streembit-bc-types';
import { createUserAddress, decodeDeterministic } from 'streembit-bc-sdk';
import { logger } from '../common/util/logger';
import { Lookup, type LookupConfig } from '../common/services/config';
import { getCurrentNodeIdentity } from '../common/services/registry';
import * as Store from '../storage/index';
import { createTransaction, SubmitSignedTx } from '../core/transaction/Transaction';

const DEFAULT_POLL_MS = 10_000;
const DEFAULT_RESYNC_EVERY = 30;
const HTTP_TIMEOUT_MS = 5_000;

/** A completed job as the worker reports it */
export interface LookupResult {
    id: string;
    verdict: 'reached' | 'deadline';
    observation: ExternalPaymentObservation & { observedAt?: number };
}

export interface LookupStatus {
    enabled: boolean;
    workerUrl: string | null;
    // null until the first exchange with the worker
    workerReachable: boolean | null;
    openRequests: number;
    lastResultAt: number | null;
    lastCallbackAt: number | null;
    // 'included' | 'pending' | 'rejected' of the last callback call
    lastCallbackVerdict: string | null;
    lastError: string | null;
}

interface KnownRequest {
    cid: string;
    request: LookupRequest;
}

/** An answer from the worker that is not 2xx; a 4xx is the worker's refusal of that one request, a 5xx a passing failure */
class WorkerHttpError extends Error {
    constructor(message: string, public readonly status: number) {
        super(message);
        this.name = 'WorkerHttpError';
    }
}

/** Job id at the worker: the contract and the request id, which may itself contain ':' */
function jobIdOf(cid: string, requestId: string): string {
    return `${cid}:${requestId}`;
}

function splitJobId(jobId: string): { cid: string; requestId: string } | null {
    const at = jobId.indexOf(':');
    if (at <= 0 || at === jobId.length - 1) {
        return null;
    }
    return { cid: jobId.slice(0, at), requestId: jobId.slice(at + 1) };
}

export class LookupClient {
    private readonly workerUrl: string;
    private readonly pollMs: number;
    private readonly resyncEvery: number;
    private polls = 0;
    private identity: NodeIdentity | null = null;
    private from = '';
    private readonly known = new Map<string, KnownRequest>();
    private timer: NodeJS.Timeout | null = null;
    private syncing: Promise<void> | null = null;
    private syncRequested = false;
    private polling = false;
    private stopped = false;
    private workerReachable: boolean | null = null;
    private lastResultAt: number | null = null;
    private lastCallbackAt: number | null = null;
    private lastCallbackVerdict: string | null = null;
    private lastError: string | null = null;
    private readonly refusedLogged = new Set<string>();
    // Jobs the worker refused with a 4xx, by job id, with the request as it was: retried only when the cell changes
    private readonly refusedJobs = new Map<string, string>();

    private readonly onBlockFinalized = (): void => {
        void this.sync();
    };

    constructor(config: LookupConfig) {
        this.workerUrl = config.workerUrl.replace(/\/+$/, '');
        this.pollMs = config.pollMs ?? DEFAULT_POLL_MS;
        this.resyncEvery = config.resyncEvery ?? DEFAULT_RESYNC_EVERY;
    }

    async start(): Promise<void> {
        this.identity = await getCurrentNodeIdentity();
        if (!this.identity.privateKey) {
            throw new Error('Lookup client needs the node identity private key to sign callback calls');
        }
        this.from = this.identity.address ?? createUserAddress(this.identity.publicKey);
        eventBus.on(EVENTS.BLOCK_FINALIZED, this.onBlockFinalized);
        await this.sync();
        // unref: the timer never keeps a process alive on its own; in the node the servers do
        this.timer = setInterval(() => { void this.poll(); }, this.pollMs);
        this.timer.unref();
        logger.info(`[LookupClient] Started: worker ${this.workerUrl}, poll ${this.pollMs} ms, ${this.known.size} open request(s)`);
    }

    stop(): void {
        this.stopped = true;
        eventBus.off(EVENTS.BLOCK_FINALIZED, this.onBlockFinalized);
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    status(): LookupStatus {
        return {
            enabled: true,
            workerUrl: this.workerUrl,
            workerReachable: this.workerReachable,
            openRequests: this.known.size,
            lastResultAt: this.lastResultAt,
            lastCallbackAt: this.lastCallbackAt,
            lastCallbackVerdict: this.lastCallbackVerdict,
            lastError: this.lastError
        };
    }

    /**
     * Bring the worker's jobs in line with the request cells. One sync at a time; a request during a sync runs
     * one more when it ends, so the state the last request saw is always applied. With `everything` the requests
     * the client believes registered are registered again as well, which heals a worker that lost its store.
     */
    sync(everything = false): Promise<void> {
        if (this.syncing) {
            this.syncRequested = true;
            this.syncEverything = this.syncEverything || everything;
            return this.syncing;
        }
        this.syncEverything = everything;
        this.syncing = (async () => {
            do {
                this.syncRequested = false;
                const all = this.syncEverything;
                this.syncEverything = false;
                try {
                    await this.syncOnce(all);
                } catch (error) {
                    this.noteFailure(error);
                }
            } while (this.syncRequested && !this.stopped);
            this.syncing = null;
        })();
        return this.syncing;
    }

    private syncEverything = false;

    /**
     * One job at a time, each with its own catch: a 4xx is the worker refusing that job, logged once and not
     * retried until its cell changes, the others go on; a network failure or a 5xx ends the round, since the
     * worker as a whole is not answering, and the round runs again on the next block or poll.
     */
    private async syncOnce(everything: boolean): Promise<void> {
        const present = await this.readRequests();
        for (const [jobId, entry] of present) {
            if (this.known.has(jobId) && !everything) {
                continue;
            }
            const body = { id: jobId, type: entry.request.type, origin: entry.request.origin, params: entry.request.params };
            const serialized = JSON.stringify(body);
            if (this.refusedJobs.get(jobId) === serialized) {
                continue;
            }
            try {
                await this.http('POST', '/lookups', body);
                const wasKnown = this.known.has(jobId);
                this.known.set(jobId, entry);
                this.refusedJobs.delete(jobId);
                if (!wasKnown) {
                    logger.debug(`[LookupClient] Registered lookup ${jobId} (${entry.request.type}) at the worker`);
                }
            } catch (error) {
                if (!this.refuseJob(jobId, serialized, error, 'registration')) {
                    throw error;
                }
            }
        }
        for (const jobId of Array.from(this.known.keys())) {
            if (present.has(jobId)) {
                continue;
            }
            try {
                await this.http('DELETE', `/lookups/${encodeURIComponent(jobId)}`);
            } catch (error) {
                // 404: the worker does not have the job any more, which is the state wanted
                if (!(error instanceof WorkerHttpError && error.status === 404)) {
                    if (!this.refuseJob(jobId, 'delete', error, 'withdrawal')) {
                        throw error;
                    }
                    continue;
                }
            }
            this.known.delete(jobId);
            logger.debug(`[LookupClient] Withdrew lookup ${jobId} from the worker`);
        }
    }

    /** True when the error is the worker's 4xx refusal of this one job: recorded and logged once; false otherwise */
    private refuseJob(jobId: string, serialized: string, error: unknown, action: string): boolean {
        if (!(error instanceof WorkerHttpError) || error.status < 400 || error.status >= 500) {
            return false;
        }
        if (this.refusedJobs.get(jobId) !== serialized) {
            this.refusedJobs.set(jobId, serialized);
            logger.error(`[LookupClient] The worker refused the ${action} of lookup ${jobId}: ${error.message}; not retried until the request cell changes`);
        }
        this.lastError = `${jobId}: ${error.message}`;
        return true;
    }

    /** Every request cell on the chain, keyed by job id */
    private async readRequests(): Promise<Map<string, KnownRequest>> {
        const prefix = NSkey.lookupRequestPrefix();
        const found = new Map<string, KnownRequest>();
        const iterator = await Store.iterate({ gte: prefix, lt: `${prefix}￿` });
        for await (const [key, value] of iterator) {
            const rest = key.slice(prefix.length);
            const at = rest.indexOf('/');
            if (at <= 0) {
                continue;
            }
            const cid = rest.slice(0, at);
            const request = JSON.parse(decodeDeterministic(value)) as LookupRequest;
            found.set(jobIdOf(cid, request.id), { cid, request });
        }
        return found;
    }

    /** Fetch the completed jobs and call back the contracts, one call in flight at a time */
    async poll(): Promise<void> {
        if (this.polling || this.stopped) {
            return;
        }
        this.polling = true;
        try {
            this.polls += 1;
            if (this.polls % this.resyncEvery === 0) {
                await this.sync(true);
            }
            const results = await this.http('GET', '/lookups/results') as LookupResult[];
            if (!Array.isArray(results)) {
                throw new Error('the worker answered /lookups/results with something other than a list');
            }
            if (results.length > 0) {
                this.lastResultAt = Date.now();
            }
            for (const result of results) {
                if (this.stopped) {
                    break;
                }
                await this.callback(result);
            }
        } catch (error) {
            this.noteFailure(error);
        } finally {
            this.polling = false;
        }
    }

    private async callback(result: LookupResult): Promise<void> {
        const parts = result && typeof result.id === 'string' ? splitJobId(result.id) : null;
        if (!parts) {
            logger.error(`[LookupClient] Result with an unusable job id ${String(result?.id)} ignored`);
            return;
        }
        const raw = await Store.get(NSkey.lookupRequest(parts.cid, parts.requestId));
        if (!raw) {
            // The contract closed the request by another path; the result is late and the job is dropped
            await this.acknowledge(result.id);
            this.known.delete(result.id);
            return;
        }
        const request = JSON.parse(decodeDeterministic(raw)) as LookupRequest;
        const identity = this.identity!;
        const data = { ...request.callback.params, observation: result.observation };
        const tx = await createTransaction({
            type: TxType.CONTRACT_CALL,
            from: this.from,
            to: parts.cid,
            amount: '0',
            asset: AssetId.SBRIT,
            method: request.callback.method,
            data,
            publickey: identity.publicKey,
            privatekey: identity.privateKey
        });
        const submitted = await SubmitSignedTx(tx);
        this.lastCallbackAt = Date.now();
        this.lastCallbackVerdict = submitted.status;
        if (submitted.status === 'rejected') {
            const reason = (submitted.errors ?? []).join('; ') || 'rejected';
            this.lastError = `${result.id}: ${reason}`;
            const mark = `${result.id}|${reason}`;
            if (!this.refusedLogged.has(mark)) {
                this.refusedLogged.add(mark);
                logger.error(`[LookupClient] Callback ${request.callback.method} on ${parts.cid} for ${result.id} refused: ${reason}; the result stays at the worker and is retried on the next poll`);
            }
            return;
        }
        await this.acknowledge(result.id);
        logger.debug(`[LookupClient] Callback ${request.callback.method} on ${parts.cid} for ${result.id} ${submitted.status} as ${submitted.txid}`);
    }

    /**
     * Drops the result at the worker. A 4xx means the worker no longer holds it, for example a result acknowledged
     * once already, which is the state wanted; a network failure or a 5xx propagates as the worker not answering.
     */
    private async acknowledge(jobId: string): Promise<void> {
        try {
            await this.http('POST', `/lookups/${encodeURIComponent(jobId)}/ack`);
        } catch (error) {
            if (error instanceof WorkerHttpError && error.status >= 400 && error.status < 500) {
                logger.debug(`[LookupClient] Acknowledgement of ${jobId} answered ${error.status}: the worker no longer holds the result`);
                return;
            }
            throw error;
        }
    }

    private async http(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
        let response: Response;
        try {
            response = await fetch(`${this.workerUrl}${path}`, {
                method,
                headers: body === undefined ? {} : { 'content-type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
            });
        } catch (error) {
            throw new Error(`worker ${method} ${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!response.ok) {
            if (response.status >= 400 && response.status < 500) {
                // The worker answered: it is reachable, it refused this one request
                this.noteReachable();
            }
            throw new WorkerHttpError(`worker ${method} ${path}: HTTP ${response.status}`, response.status);
        }
        this.noteReachable();
        const text = await response.text();
        return text.length > 0 ? JSON.parse(text) : null;
    }

    private noteReachable(): void {
        if (this.workerReachable === false) {
            logger.info(`[LookupClient] Lookup worker ${this.workerUrl} reachable again`);
        }
        this.workerReachable = true;
    }

    private noteFailure(error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = message;
        if (message.startsWith('worker ')) {
            if (this.workerReachable !== false) {
                logger.error(`[LookupClient] Lookup worker ${this.workerUrl} unreachable: ${message}; requests and results wait until it answers`);
            }
            this.workerReachable = false;
            return;
        }
        logger.error(`[LookupClient] ${message}`);
    }
}

// ============================================================================
// Facade
// ============================================================================

let client: LookupClient | null = null;

/** Starts the client when the config has a lookup section; otherwise logs that lookups are off */
export async function startLookupClient(): Promise<LookupClient | null> {
    const config = Lookup();
    if (!config || !config.workerUrl) {
        logger.info('[LookupClient] No lookup section in the config: contract lookups are off on this node');
        return null;
    }
    client = new LookupClient(config);
    await client.start();
    return client;
}

export function stopLookupClient(): void {
    client?.stop();
    client = null;
}

/** The client's state for the status route; null when the client is not running */
export function lookupStatus(): LookupStatus | null {
    return client ? client.status() : null;
}
