/**
 * Validator Providers - Provider pattern implementation for validators
 *
 * Exports:
 * - ValidatorProvider: Interface defining provider contract
 * - NetworkValidatorProvider: Remote set attestation via signed HTTP request to the validator's P2P endpoint
 * - ValidatorManager: Selection of the validator for a set and the fallback over the next candidates
 *
 * Availability model (HTTP mesh): binary, judged from the set traffic first and from probes otherwise. A set
 * attempt that cannot reach the validator (connection refused or reset, no answer by the set deadline) takes it
 * out of set selection at once; any other failed attempt starts one probe of it and the probe decides. An
 * available validator is probed via its /p2p/latest endpoint only when nothing was heard from it for
 * PROBE_INTERVAL_MS, so under load the sets are the probe; a validator that is out is probed every
 * PROBE_RETRY_MS so it returns promptly. One probe of a validator is in flight at a time, and a probe's answer
 * applies only if nothing newer was observed while it ran.
 * Every state change is logged once: unavailable at warn, or at error when fewer than the configured minimum
 * (consensus.minValidators) stay available; available again at info with the outage length; no validator
 * available at error, with one summary per NO_VALIDATOR_REPORT_MS while it lasts. The minimum changes the log
 * level and the status only, never block production: the one production rule is no validator, no block.
 *
 * Selection: the candidates are the available, not excluded network validators sorted by validator id; the
 * selected one is at position (first txid of the set) mod (candidate count). When it does not answer, the set
 * goes to the next candidates in that order, at most SET_MAX_ATTEMPTS in all. During the bootstrap run the
 * genesis keys attest a set with no available validator locally and no fee is paid; a running creator never
 * does, its set fails and the chain waits for a validator.
 */

import { URL } from 'node:url';

import { Transaction, SetAttestation, ValidatorInfo, LatestResponse } from "streembit-bc-types";
import { AppError, ErrorCode } from "../../common/errors/index";
import { logger } from "../../common/util/logger";
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { createSignedRequestHeaders, verifySignedResponse } from '../../api/rest/auth/peer-auth';
import { getPeerMesh } from '../../api/rest/service/PeerMesh';
import { verifySetAttestation } from '../../core/block/Block';
import { Consensus, SetDeadlineMs } from '../../common/services/config';
import { getBlockIndexByCount } from '../../storage';
import { REQUESTS, RequestPayloads, ReplyPayloads } from 'streembit-bc-events';
import { NO_VALIDATOR_REPORT_MS, PROBE_INTERVAL_MS, PROBE_RETRY_MS, PROBE_TICK_MS, PROBE_TIMEOUT_MS, SET_MAX_ATTEMPTS } from './ValidatorConstants';


/**
 * Type aliases for set request/reply payloads
 */
type SetRequestPayload = RequestPayloads[typeof REQUESTS.VALIDATE_SET];
type SetReplyPayload = ReplyPayloads[typeof REQUESTS.VALIDATE_SET];

const PARENT_MISSING = 'parent missing';

/** The validator answered that it does not hold the parent block the set names */
export class ParentMissingError extends Error {
    constructor(validatorId: string, detail: string) {
        super(`validator ${validatorId} reports ${detail}`);
        this.name = 'ParentMissingError';
    }
}

/** The set request did not reach the validator, or no answer came by the set deadline: connection refused or reset, no route, timeout */
export class ValidatorUnreachableError extends Error {
    constructor(validatorId: string, detail: string) {
        super(`validator ${validatorId} unreachable: ${detail}`);
        this.name = 'ValidatorUnreachableError';
    }
}

/** What a failed fetch says: the system error behind it (ECONNREFUSED, ECONNRESET), or the deadline when it timed out */
function fetchFailure(error: unknown, deadlineMs: number): string {
    if (error instanceof Error && error.name === 'TimeoutError') {
        return `no answer within ${deadlineMs} ms`;
    }
    const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
    if (cause && (cause.code || cause.message)) {
        return cause.code ?? cause.message!;
    }
    return error instanceof Error ? error.message : String(error);
}

/** The answer to a set request: the signed attestation and, unsigned, the validator's reason per invalid transaction by txid */
export interface SetResult {
    attestation: SetAttestation;
    reasons: Record<string, string>;
}

/**
 * ValidatorProvider interface
 * Defines the contract for all validator providers
 */
export interface ValidatorProvider {
    validatorId: string;
    attestSet(request: SetRequestPayload): Promise<SetResult>;
}

export interface SetCounters {
    // Sets that received an attestation
    attested: number;
    // Sets that failed after every attempt
    failed: number;
}

/** A validator that halted after rejecting the creator's block, as its /p2p/latest reply reports it */
export interface HaltedValidator {
    validatorId: string;
    height: number;
    reason: string;
}

/** A network validator's state: in set selection, or out because it did not answer, its verdicts disagreed, or it reported a halt */
export type ValidatorState = 'available' | 'unavailable' | 'excluded' | 'halted';

/** One network validator as the status route reports it: its state, since when (ms epoch), the height its last probe reported, and its last answer */
export interface ValidatorStatus {
    validatorId: string;
    state: ValidatorState;
    since: number;
    height: number | null;
    lastContact: number | null;
}

/**
 * Availability of the network validators, reported by the public status route: how many are known, the
 * configured minimum, the ids of those currently unavailable, the ids excluded from set selection after a
 * disagreement, the halted ones with the block and the reason their probe reply carries, every validator's
 * state with its timing, and the set counters, so one monitor on the creator sees which validator is out,
 * since when, and why
 */
export interface ValidatorAvailability {
    total: number;
    // consensus.minValidators: below it a validator outage is logged at error; it never stops block production
    minimum: number;
    unavailable: string[];
    disagreed: string[];
    halted: HaltedValidator[];
    states: ValidatorStatus[];
    sets: SetCounters;
}

/**
 * Network Validator Provider
 * Sends signed HTTP set requests to a remote validator's P2P endpoint.
 * Tracks availability from probes; every transition is logged once.
 */
export class NetworkValidatorProvider implements ValidatorProvider {
    readonly validatorId: string;
    readonly baseUrl: string;
    // The validator's registered public keys (lower-case hex); every attestation it sends must carry one of them
    readonly publicKeys: string[];
    private _isActive: boolean = true;
    // Height of the parent the validator disagreed on; null while in selection
    private excludedAtHeight: number | null = null;
    // The halt the validator's last probe reply carried; null while it applies blocks
    private _halted: { height: number; reason: string } | null = null;
    // When the current state began (ms epoch)
    private _since: number = Date.now();
    // The last time the validator answered a probe or a set, and the height its last probe reported
    private _lastContact: number | null = null;
    private _height: number | null = null;
    // When the last probe of it started; the manager's tick reads it to decide when the next one is due
    lastProbeAt: number = 0;
    // Counts every applied observation; a probe's answer applies only if the count is what it was when the probe started
    private _epoch: number = 0;
    // The probe in flight, shared by every caller until it settles
    private inFlight: Promise<LatestResponse | null> | null = null;

    constructor(validator: ValidatorInfo, baseUrl: string) {
        this.validatorId = validator.id;
        this.baseUrl = baseUrl;
        this.publicKeys = (validator.publicKeys ?? []).map(key => key.toLowerCase());
    }

    /** True when the other provider has the same endpoint and the same registered keys, so this one can stand for it */
    sameEndpointAndKeys(other: NetworkValidatorProvider): boolean {
        return this.baseUrl === other.baseUrl && this.publicKeys.join(',') === other.publicKeys.join(',');
    }

    get isActive(): boolean {
        return this._isActive;
    }

    /** True once the validator's verdicts differed from the creator's; out of set selection until it has caught up (readmit) */
    get disagreed(): boolean {
        return this.excludedAtHeight !== null;
    }

    /** The halt the validator reported on its last probe, null while it applies blocks */
    get halted(): { height: number; reason: string } | null {
        return this._halted;
    }

    /**
     * What the validator's probe reply says about itself: halted after rejecting the creator's block at a
     * height (then out of set selection from that height, until an operator rebuilt it and it reports no halt
     * and a matching block above), or applying blocks. Logs the halt once.
     */
    recordHalt(halted: { height: number; reason: string } | undefined): void {
        if (!halted) {
            if (this._halted) {
                this._halted = null;
                this._since = Date.now();
            }
            return;
        }
        if (!this._halted) {
            this._since = Date.now();
            logger.error(`[Validator Manager] Validator ${this.validatorId} reports it is halted at block ${halted.height}: ${halted.reason}; operator action required on that node`);
        }
        this._halted = { height: halted.height, reason: halted.reason };
        this.excludeFromSelection(`halted at block ${halted.height}: ${halted.reason}`, halted.height - 1);
    }

    /** The validator's state as the status route reports it */
    get state(): ValidatorState {
        if (this._halted) {
            return 'halted';
        }
        if (this.excludedAtHeight !== null) {
            return 'excluded';
        }
        return this._isActive ? 'available' : 'unavailable';
    }

    /** When the current state began (ms epoch) */
    get since(): number {
        return this._since;
    }

    /** The height the validator's last probe reported, null before the first answer */
    get height(): number | null {
        return this._height;
    }

    /** When the validator last answered a probe or a set, null before the first answer */
    get lastContact(): number | null {
        return this._lastContact;
    }

    /** The observation count; a probe reads it at start and its answer applies only if it is unchanged at the end */
    get epoch(): number {
        return this._epoch;
    }

    /** The validator answered a probe (with its height) or a set: an observation, so an older probe's answer is dropped */
    noteContact(height?: number): void {
        this._lastContact = Date.now();
        if (typeof height === 'number') {
            this._height = height;
        }
        this._epoch += 1;
    }

    /** The validator answered: back in set selection. Returns true on the transition; the manager logs it. */
    markActive(): boolean {
        this._epoch += 1;
        if (this._isActive) {
            return false;
        }
        this._isActive = true;
        this._since = Date.now();
        return true;
    }

    /** The validator did not answer: out of set selection. Returns true on the transition; the manager logs it. */
    markInactive(): boolean {
        this._epoch += 1;
        if (!this._isActive) {
            return false;
        }
        this._isActive = false;
        this._since = Date.now();
        return true;
    }

    /**
     * Its verdicts differed from the creator's on the parent at parentHeight: excluded from set selection until
     * a probe shows it above that height on the creator's tip. Logs once.
     */
    excludeFromSelection(reason: string, parentHeight: number): void {
        if (this.excludedAtHeight === null) {
            this.excludedAtHeight = parentHeight;
            this._since = Date.now();
            logger.error(`[Validator Manager] Validator ${this.validatorId} excluded from set selection at height ${parentHeight}: ${reason}`);
        }
    }

    /**
     * A probe showed the validator's tip equal to the creator's own block at that height, above the disagreement:
     * it is on the creator's chain again and has applied the creator's blocks since, so it is back in set
     * selection. Logs once.
     */
    readmit(latest: LatestResponse): boolean {
        if (this.excludedAtHeight === null || latest.height <= this.excludedAtHeight) {
            return false;
        }
        logger.info(`[Validator Manager] Validator ${this.validatorId} back in set selection: its block ${latest.hash} at height ${latest.height} is the creator's, excluded at ${this.excludedAtHeight}`);
        this.excludedAtHeight = null;
        this._since = Date.now();
        return true;
    }

    /**
     * Liveness probe: signed request to the validator's /p2p/latest endpoint.
     * Returns the validator's tip when it answered with a valid signed response, null otherwise.
     * One request in flight at a time: a caller that probes while one is running gets the running one's answer.
     */
    async probe(): Promise<LatestResponse | null> {
        if (!this.inFlight) {
            this.inFlight = this.fetchLatest().finally(() => {
                this.inFlight = null;
            });
        }
        return this.inFlight;
    }

    /** The signed /p2p/latest request itself; null on any failure */
    private async fetchLatest(): Promise<LatestResponse | null> {
        try {
            const path = '/p2p/latest';
            const canonicalBody = encodeDeterministicJSON({}, { asString: true });
            const headers = await createSignedRequestHeaders('POST', path, canonicalBody);
            const url = new URL(path, `${this.baseUrl}/`).toString();

            const response = await fetch(url, {
                method: 'POST',
                headers,
                body: canonicalBody,
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
            });

            if (!response.ok) {
                return null;
            }

            const text = await response.text();
            await verifySignedResponse('POST', path, text, response.headers, this.validatorId);
            const latest = JSON.parse(text) as LatestResponse;
            if (typeof latest?.height !== 'number' || typeof latest?.hash !== 'string') {
                return null;
            }
            return latest;
        } catch {
            return null;
        }
    }

    /**
     * The checks on a validator's reply: it names this validator and its registered key, it is for this set
     * and parent, it carries one verdict per transaction, and its signature verifies. Throws on the first failure.
     */
    checkAttestation(request: SetRequestPayload, attestation: SetAttestation | undefined): SetAttestation {
        if (!attestation || attestation.validatorId !== this.validatorId) {
            throw new Error(`set ${request.setNumber}: attestation names validator ${attestation?.validatorId ?? 'nobody'} instead of ${this.validatorId}`);
        }
        if (typeof attestation.attestorPubKey !== 'string' || !this.publicKeys.includes(attestation.attestorPubKey.toLowerCase())) {
            throw new Error(`set ${request.setNumber}: attestation from ${this.validatorId} is signed with a key other than its registered ones`);
        }
        if (attestation.setNumber !== request.setNumber || attestation.parentHash !== request.parentHash) {
            throw new Error(`set ${request.setNumber}: attestation from ${this.validatorId} is for set ${attestation.setNumber} on parent ${attestation.parentHash}`);
        }
        if (!Array.isArray(attestation.verdicts) || attestation.verdicts.length !== request.transactions.length) {
            throw new Error(`set ${request.setNumber}: attestation from ${this.validatorId} carries ${attestation.verdicts?.length ?? 0} verdicts for ${request.transactions.length} transactions`);
        }
        if (!verifySetAttestation(attestation)) {
            throw new Error(`set ${request.setNumber}: attestation signature from ${this.validatorId} does not verify`);
        }
        return attestation;
    }

    /**
     * Send the set and return the validator's attestation with its reasons. Throws ValidatorUnreachableError
     * when the request did not reach the validator or no answer came by the deadline, ParentMissingError when
     * it does not hold the parent, a plain Error on an HTTP error, a refused reply or an attestation that does
     * not match the request; the caller moves on to the next candidate.
     */
    async attestSet(request: SetRequestPayload): Promise<SetResult> {
        const path = '/p2p/set';
        const canonicalBody = encodeDeterministicJSON(request, { asString: true });
        const headers = await createSignedRequestHeaders('POST', path, canonicalBody);
        const url = new URL(path, `${this.baseUrl}/`).toString();
        const deadlineMs = SetDeadlineMs(request.transactions.length);

        let response: Response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers,
                body: canonicalBody,
                signal: AbortSignal.timeout(deadlineMs)
            });
        } catch (error) {
            throw new ValidatorUnreachableError(this.validatorId, fetchFailure(error, deadlineMs));
        }

        if (!response.ok) {
            throw new Error(`validator ${this.validatorId} returned HTTP ${response.status}`);
        }

        const text = await response.text();
        await verifySignedResponse('POST', path, text, response.headers, this.validatorId);

        const reply = JSON.parse(text) as SetReplyPayload;

        if (!reply.success) {
            const error = reply.error || 'unknown error';
            if (error.startsWith(PARENT_MISSING)) {
                throw new ParentMissingError(this.validatorId, error);
            }
            throw new Error(`validator ${this.validatorId} refused set ${request.setNumber} (${reply.reason}): ${error}`);
        }

        const reasons = reply.reasons && typeof reply.reasons === 'object' ? reply.reasons : {};
        return { attestation: this.checkAttestation(request, reply.attestation), reasons };
    }
}

// ============================================================================
// VALIDATOR MANAGER
// ============================================================================

/**
 * Validator Manager
 * Selects the validator of a set and falls back over the next candidates
 */
export class ValidatorManager {
    private networkProviders: NetworkValidatorProvider[];
    private probeTimer: NodeJS.Timeout | null = null;
    private probing: boolean = false;
    private readonly counters: SetCounters = { attested: 0, failed: 0 };
    // Since when no network validator is in set selection (ms epoch); null while at least one is
    private noCandidateSince: number | null = null;
    private refusedSets: number = 0;
    private lastNoCandidateReport: number = 0;

    constructor(networkProviders: NetworkValidatorProvider[]) {
        this.networkProviders = ValidatorManager.sorted(networkProviders);

        // Probe every network validator periodically
        this.startLivenessProbing();
    }

    private static sorted(providers: NetworkValidatorProvider[]): NetworkValidatorProvider[] {
        return [...providers].sort((a, b) => a.validatorId.localeCompare(b.validatorId));
    }

    /**
     * Replace the candidate list after the chain's validator list changed. A validator already known keeps its
     * provider, so its availability and exclusion state survive; a new one is probed at once; a removed one is
     * dropped. An attempt in flight keeps its own provider reference.
     */
    updateNetworkProviders(next: NetworkValidatorProvider[]): void {
        const known = new Map(this.networkProviders.map(p => [p.validatorId, p]));
        const merged: NetworkValidatorProvider[] = [];
        const added: NetworkValidatorProvider[] = [];
        for (const provider of next) {
            const existing = known.get(provider.validatorId);
            if (existing && existing.sameEndpointAndKeys(provider)) {
                merged.push(existing);
            } else {
                merged.push(provider);
                added.push(provider);
            }
        }
        const removed = this.networkProviders.filter(p => !next.some(n => n.validatorId === p.validatorId));
        this.networkProviders = ValidatorManager.sorted(merged);

        if (added.length > 0 || removed.length > 0) {
            logger.info(`[Validator Manager] Candidate list updated: ${this.networkProviders.length} network validator(s), added ${added.map(p => p.validatorId).join(',') || 'none'}, removed ${removed.map(p => p.validatorId).join(',') || 'none'}`);
        }
        for (const provider of added) {
            void this.probeOne(provider);
        }
        if (this.probeTimer === null && this.networkProviders.length > 0) {
            this.startLivenessProbing();
        }
        this.afterStateChange();
    }

    /** The network validators as known, with their state, for a rebuilt service (config reload) to carry over */
    providers(): NetworkValidatorProvider[] {
        return [...this.networkProviders];
    }

    /**
     * Start availability probing: a tick every PROBE_TICK_MS probes the validators that are due, an available
     * one when nothing was heard from it (a probe answer or an attested set) for PROBE_INTERVAL_MS, one that
     * is out every PROBE_RETRY_MS.
     */
    private startLivenessProbing(): void {
        if (this.networkProviders.length === 0) {
            return;
        }

        // First round at once, so a validator that is down at start is not reported available until the first interval
        void this.probeValidators();
        this.probeTimer = setInterval(() => {
            this.tick();
        }, PROBE_TICK_MS);
        // A background timer: it must not keep a process alive on its own (the bootstrap script exits when its
        // work is done; the node is kept alive by its HTTP servers)
        this.probeTimer.unref();

        logger.info(`[Validator Manager] Availability probing started for ${this.networkProviders.length} network validator(s): every ${PROBE_INTERVAL_MS} ms of silence while available, every ${PROBE_RETRY_MS} ms while out`);
    }

    /** Probe the validators that are due; a probe already in flight is joined, not doubled */
    private tick(): void {
        const now = Date.now();
        for (const provider of this.networkProviders) {
            const heard = Math.max(provider.lastContact ?? 0, provider.lastProbeAt);
            const due = provider.state === 'available' ? now - heard >= PROBE_INTERVAL_MS : now - provider.lastProbeAt >= PROBE_RETRY_MS;
            if (due) {
                void this.probeOne(provider);
            }
        }
    }

    /**
     * One probe of one validator; its answer sets the validator's availability, unless something newer was
     * observed while it ran (a set answered or failed, another probe applied): then it is dropped. An excluded
     * validator whose tip is the creator's own block at that height, above the disagreement height, is
     * readmitted: the comparison is by height, not with the creator's moving tip, so it does not depend on the
     * block rate. Never rejects.
     */
    private async probeOne(provider: NetworkValidatorProvider): Promise<void> {
        try {
            provider.lastProbeAt = Date.now();
            const epoch = provider.epoch;
            const latest = await provider.probe();
            if (provider.epoch !== epoch) {
                return;
            }
            if (!latest) {
                this.setUnavailable(provider, 'probe failed');
                return;
            }
            provider.noteContact(latest.height);
            this.setAvailable(provider, 'probe succeeded');
            provider.recordHalt(latest.halted);
            if (provider.disagreed && !provider.halted) {
                const own = await getBlockIndexByCount(latest.height);
                if (own && own.hash === latest.hash) {
                    provider.readmit(latest);
                }
            }
            this.afterStateChange();
        } catch (error) {
            logger.error(`[Validator Manager] Probe of ${provider.validatorId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Probe every network validator once, in parallel, and set its availability from the answer;
     * a round takes about one probe timeout regardless of the validator count.
     * Fully guarded: this runs detached from a timer, so an escaped rejection
     * would become an unhandledRejection and terminate the process.
     */
    async probeValidators(): Promise<void> {
        if (this.probing) {
            return;
        }
        this.probing = true;

        try {
            await Promise.all(this.networkProviders.map((provider) => this.probeOne(provider)));
        } catch (error) {
            logger.error(`[Validator Manager] Availability probe round failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.probing = false;
        }
    }

    /** The network validators in set selection: available, not excluded, not halted */
    private serving(): number {
        return this.networkProviders.filter(p => p.state === 'available').length;
    }

    /** The validator answered: back in set selection. Logs the transition once, with the outage length. */
    private setAvailable(provider: NetworkValidatorProvider, reason: string): void {
        const outageMs = Date.now() - provider.since;
        if (!provider.markActive()) {
            return;
        }
        logger.info(`[Validator Manager] Validator ${provider.validatorId} available again after ${Math.round(outageMs / 1000)} s: ${reason}; ${this.serving()} of ${this.networkProviders.length} validator(s) available`);
        this.afterStateChange();
    }

    /**
     * The validator did not answer: out of set selection at once. Logs the transition once, at warn while at
     * least the configured minimum (consensus.minValidators) stay available, at error below it. The minimum
     * changes the log level only; blocks are produced while any validator is available.
     */
    private setUnavailable(provider: NetworkValidatorProvider, reason: string): void {
        if (!provider.markInactive()) {
            return;
        }
        const serving = this.serving();
        const minimum = Consensus().minValidators;
        const line = `[Validator Manager] Validator ${provider.validatorId} unavailable: ${reason}; ${serving} of ${this.networkProviders.length} validator(s) available, minimum ${minimum}`;
        if (serving < minimum) {
            logger.error(line);
        } else {
            logger.warn(line);
        }
        this.afterStateChange();
    }

    /**
     * After any state change: the transition to no validator in set selection is logged once at error, since
     * no block is produced until one returns; the return is logged once at info with the refused set count.
     */
    private afterStateChange(): void {
        if (this.networkProviders.length === 0) {
            return;
        }
        const serving = this.serving();
        if (serving === 0 && this.noCandidateSince === null) {
            this.noCandidateSince = Date.now();
            this.refusedSets = 0;
            this.lastNoCandidateReport = this.noCandidateSince;
            const a = this.availability();
            logger.error(`[Validator Manager] No validator available: ${a.total} configured, ${a.unavailable.length} unavailable, ${a.disagreed.length} excluded of which ${a.halted.length} halted; no block is produced and every set is refused with "retry" until one returns`);
        } else if (serving > 0 && this.noCandidateSince !== null) {
            logger.info(`[Validator Manager] A validator is available again after ${Math.round((Date.now() - this.noCandidateSince) / 1000)} s without any: ${this.refusedSets} set(s) refused meanwhile`);
            this.noCandidateSince = null;
        }
    }

    /** A set refused for want of a validator: counted, with one summary line per NO_VALIDATOR_REPORT_MS while it lasts; the engine logs the set itself at debug */
    private refuseSet(): void {
        if (this.noCandidateSince === null) {
            this.afterStateChange();
        }
        this.refusedSets += 1;
        const now = Date.now();
        if (this.noCandidateSince !== null && now - this.lastNoCandidateReport >= NO_VALIDATOR_REPORT_MS) {
            this.lastNoCandidateReport = now;
            logger.warn(`[Validator Manager] Still no validator available after ${Math.round((now - this.noCandidateSince) / 1000)} s: ${this.refusedSets} set(s) refused`);
        }
    }

    /** Number of network validators, the configured minimum, the ids of the unavailable and the excluded ones, the halted ones with block and reason, every validator's state, and the set counters */
    availability(): ValidatorAvailability {
        return {
            total: this.networkProviders.length,
            minimum: Consensus().minValidators,
            unavailable: this.networkProviders.filter(p => !p.isActive).map(p => p.validatorId),
            disagreed: this.networkProviders.filter(p => p.disagreed).map(p => p.validatorId),
            halted: this.networkProviders.filter(p => p.halted).map(p => ({ validatorId: p.validatorId, height: p.halted!.height, reason: p.halted!.reason })),
            states: this.networkProviders.map(p => ({ validatorId: p.validatorId, state: p.state, since: p.since, height: p.height, lastContact: p.lastContact })),
            sets: { ...this.counters }
        };
    }

    /** True when a network validator will attest the set, so its fees are paid; false when the genesis keys attest */
    hasCandidate(firstTxid: string): boolean {
        return this.networkProviders.length > 0 && this.candidatesFor(firstTxid).length > 0;
    }

    /** Take a validator out of set selection after its verdicts differed from the creator's on the parent at parentHeight */
    excludeValidator(validatorId: string, reason: string, parentHeight: number): void {
        const provider = this.networkProviders.find(p => p.validatorId === validatorId);
        if (provider) {
            provider.excludeFromSelection(reason, parentHeight);
            this.afterStateChange();
        }
    }

    /**
     * The candidates of a set, in attempt order: the available, not excluded network validators sorted by id,
     * starting at (first txid) mod (count), at most SET_MAX_ATTEMPTS of them.
     */
    private candidatesFor(firstTxid: string): NetworkValidatorProvider[] {
        const active = this.networkProviders.filter(p => p.isActive && !p.disagreed);
        if (active.length === 0) {
            return [];
        }
        const start = Number(BigInt('0x' + firstTxid) % BigInt(active.length));
        const count = Math.min(SET_MAX_ATTEMPTS, active.length);
        return Array.from({ length: count }, (_, i) => active[(start + i) % active.length]);
    }

    /**
     * Obtain the attestation of a set. Every attempt is logged with the set number and the validator id. A
     * validator that reports the parent missing is retried once after the tip push; any other failure moves on
     * to the next candidate and starts one probe of the failed validator. Throws ERR_NO_VALIDATORS when no
     * candidate is available or every attempt failed: no validator, no block.
     */
    async attestSet(setNumber: number, parentHash: string, transactions: Transaction[], txids: string[], creatorId: string): Promise<SetResult> {
        if (transactions.length === 0 || txids.length !== transactions.length) {
            throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `set ${setNumber} is empty or its ids do not match its transactions`);
        }

        // No candidate: none configured, or every configured one unavailable or excluded. No block is produced
        // without a validator: the set fails and its transactions are answered "retry".
        const candidates = this.networkProviders.length === 0 ? [] : this.candidatesFor(txids[0]);
        if (candidates.length === 0) {
            this.counters.failed += 1;
            this.refuseSet();
            throw new AppError(ErrorCode.ERR_NO_VALIDATORS, `set ${setNumber}: no validator available, ${this.networkProviders.length} network validator(s) configured, none available or excluded`, { noCandidate: true });
        }

        let attempts = 0;
        for (const provider of candidates) {
            let parentRetried = false;
            while (attempts < SET_MAX_ATTEMPTS) {
                attempts += 1;
                try {
                    // A failed push is not a failed attempt: the validator then reports the parent missing
                    try {
                        await getPeerMesh().pushTipIfBehind(provider.validatorId);
                    } catch (error) {
                        logger.warn(`[Set] set ${setNumber}: tip push to ${provider.validatorId} failed: ${error instanceof Error ? error.message : String(error)}`);
                    }
                    logger.debug(`[Set] set ${setNumber} to ${provider.validatorId} attempt ${attempts}/${SET_MAX_ATTEMPTS}`);
                    const result = await provider.attestSet({ setNumber, parentHash, transactions, creatorId, validatorId: provider.validatorId });
                    this.counters.attested += 1;
                    // The answered set is the liveness signal under load: no probe of this validator for PROBE_INTERVAL_MS
                    provider.noteContact();
                    return result;
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    if (error instanceof ParentMissingError && !parentRetried) {
                        parentRetried = true;
                        logger.warn(`[Set] set ${setNumber}: ${message}; pushing the tip and retrying once`);
                        continue;
                    }
                    logger.warn(`[Set] set ${setNumber}: ${provider.validatorId} failed: ${message}`);
                    if (error instanceof ValidatorUnreachableError) {
                        // Not reached: out of set selection at once; the tick probes it every PROBE_RETRY_MS until it answers
                        this.setUnavailable(provider, message);
                    } else {
                        // Reached but no attestation: one immediate probe decides its availability; detached and guarded
                        void this.probeOne(provider);
                    }
                    break;
                }
            }
            if (attempts >= SET_MAX_ATTEMPTS) {
                break;
            }
        }

        this.counters.failed += 1;
        throw new AppError(ErrorCode.ERR_NO_VALIDATORS, `set ${setNumber}: no validator available after ${attempts} attempt(s)`);
    }

    /**
     * Cleanup availability probing
     * Called during service shutdown
     */
    async destroy(): Promise<void> {
        if (this.probeTimer) {
            clearInterval(this.probeTimer);
            this.probeTimer = null;
        }

        logger.info('[Validator Manager] Availability probing stopped');
    }
}
