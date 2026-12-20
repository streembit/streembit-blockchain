// tests/unit/node/consensus/validators/ValidatorProviders.test.ts
// Verifies the binary availability of network validators (a failed probe takes a validator out of set selection,
// a successful probe returns it, the status list follows), the selection of the validator for a set from the
// first txid over the sorted candidates, the fallback over the next candidates, the attempt cap, the refusal
// with no network validator, the exclusion of a disagreeing validator, that an unreachable validator
// is taken out by the set attempt at once while any other failed attempt starts a probe that decides, that a
// probe's answer is dropped when something newer was observed while it ran, that one probe is in flight per
// validator, and the log lines: unavailable at warn or at error below the configured minimum, available again
// with the outage length, no validator available once, and the return.

import { describe, it, expect, afterAll, beforeAll, mock } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { NetworkValidatorProvider, ValidatorManager, ParentMissingError, ValidatorUnreachableError } from '../../../../../node/src/consensus/validators/ValidatorProviders';
import { logger } from '../../../../../node/src/common/util/logger';
import { Consensus } from '../../../../../node/src/common/services/config';
import { Validator } from '../../../../../node/src/consensus/validators/Validator';
import { initValidatorSrvc, shutdownValidatorSrvc, getValidatorAvailability } from '../../../../../node/src/consensus/validators/ValidatorService';
import { initRegistry } from '../../../../../node/src/common/services/registry';
import * as Store from '../../../../../node/src/storage/index';
import { setTimeout as sleep } from 'node:timers/promises';
import eventBus, { EVENTS } from 'streembit-bc-events';
import { createKeyPair, createUserAddress, buildTransferTx, computeTxId, encodePublicKey } from 'streembit-bc-sdk';
import { AssetId, NSkey, TxType, SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import type { DetachedSignatures, SetAttestation, SignerPublicKey, Transaction, TxSignParam } from 'streembit-bc-types';
import type { LatestReply } from '../../../../../node/src/api/rest/messages/p2p';

const SENDER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
const RECEIVER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
const PARENT = 'ab'.repeat(32);
const EMPTY_SETS = { attested: 0, failed: 0 };
// The manager passes the set's detached collection on to the selected validator and reads nothing of it; the scripted validators answer without one
const NO_DETACHED: DetachedSignatures = { publicKeys: {}, signatures: {} };
/** The public key of a pair, alone */
function publicKeyOf(pair: TxSignParam): SignerPublicKey {
    return { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
}

const KEY = publicKeyOf(createKeyPair(SCHEME_ED25519_MLDSA65));

function tx(sequence: number): Transaction {
    return buildTransferTx({ from: SENDER, to: RECEIVER, amount: '1', asset: AssetId.SBRIT, sequence, timestamp: 1760700000000 + sequence });
}

/** The ids the pool would have computed at admission */
function idsOf(txs: Transaction[]): string[] {
    return txs.map(t => computeTxId(t));
}

/** A provider whose probe is scripted: alive answers a tip, dead answers null */
function provider(id: string, alive: () => boolean, tip: () => LatestReply = () => ({ height: 1, hash: 'ff'.repeat(32) })): NetworkValidatorProvider {
    const p = new NetworkValidatorProvider({ id, publicKeys: [KEY] });
    // The probe is a signed HTTP request; the test replaces it with the scripted answer
    p.probe = async () => (alive() ? tip() : null);
    return p;
}

/** A provider whose set request is scripted: answers an attestation naming itself, or throws */
function scripted(id: string, answer: (setNumber: number) => SetAttestation | Error, alive: () => boolean = () => true): NetworkValidatorProvider {
    const p = provider(id, alive);
    p.attestSet = async (request) => {
        const result = answer(request.setNumber);
        if (result instanceof Error) {
            throw result;
        }
        return { attestation: result, detached: NO_DETACHED, reasons: {} };
    };
    return p;
}

function attestationBy(id: string, setNumber: number): SetAttestation {
    return { setNumber, parentHash: PARENT, validatorId: id, ...KEY, verdicts: [], signature: ['sig'], signaturesource: 'signature' };
}

/** The candidate the manager selects for a set whose first transaction is txs[0], over the sorted ids */
function expectedFor(txs: Transaction[], ids: string[]): string {
    const sorted = [...ids].sort((a, b) => a.localeCompare(b));
    return sorted[Number(BigInt('0x' + computeTxId(txs[0])) % BigInt(sorted.length))];
}

describe('NetworkValidatorProvider - availability transitions', () => {
    it('starts available and not excluded', () => {
        const p = provider('v1', () => true);
        expect(p.isActive).toBe(true);
        expect(p.disagreed).toBe(false);
    });

    it('is excluded from selection after a disagreement, once, and readmitted only above the disagreement height', () => {
        const p = provider('v1', () => true);
        p.excludeFromSelection('verdict mismatch', 40);
        p.excludeFromSelection('verdict mismatch again', 41);
        expect(p.disagreed).toBe(true);
        expect(p.isActive).toBe(true);
        expect(p.readmit({ height: 40, hash: 'aa'.repeat(32) })).toBe(false);
        expect(p.disagreed).toBe(true);
        expect(p.readmit({ height: 41, hash: 'aa'.repeat(32) })).toBe(true);
        expect(p.disagreed).toBe(false);
    });

    it('checkAttestation refuses an attestation signed with a key other than the registered one, and a detached part that is not exactly the attestation\'s', async () => {
        const keys = createKeyPair(SCHEME_ED25519_MLDSA65);
        const registered = new NetworkValidatorProvider({ id: 'v1', publicKeys: [publicKeyOf(keys)] });
        const validator = new Validator('v1', keys);
        const set = [tx(1)];
        const request = { setNumber: 3, parentHash: PARENT, transactions: set, detached: NO_DETACHED, creatorId: 'creator', validatorId: 'v1' };
        const txid = computeTxId(set[0]);
        const { attestation: good, detached } = await validator.signSet(3, PARENT, [{ txid, valid: true }]);
        expect(registered.checkAttestation(request, good, detached)).toEqual(good);

        const other = createKeyPair(SCHEME_ED25519_MLDSA65);
        const otherKey = await new Validator('v1', other).signSet(3, PARENT, [{ txid, valid: true }]);
        expect(() => registered.checkAttestation(request, otherKey.attestation, otherKey.detached)).toThrow('key other than its registered one');
        expect(() => registered.checkAttestation(request, { ...good, validatorId: 'v2' }, detached)).toThrow('names validator v2');
        expect(() => registered.checkAttestation(request, { ...good, parentHash: 'cd'.repeat(32) }, detached)).toThrow('on parent');
        expect(() => registered.checkAttestation(request, { ...good, verdicts: [] }, detached)).toThrow('carries 0 verdicts');
        expect(() => registered.checkAttestation(request, { ...good, verdicts: [{ txid, valid: false }] }, detached)).toThrow('does not verify');
        expect(() => registered.checkAttestation(request, undefined, detached)).toThrow('names validator nobody');

        // The detached part of the reply: the signatures the attestation names are not there, a key rides along, another key is under the validator's address
        expect(() => registered.checkAttestation(request, { ...good, signature: ['ab'.repeat(32)] }, detached)).toThrow('are not supplied');
        expect(() => registered.checkAttestation(request, good, { publicKeys: { ...detached.publicKeys, [createUserAddress(other)]: publicKeyOf(other) }, signatures: detached.signatures })).toThrow('which no signature envelope names');
        expect(() => registered.checkAttestation(request, good, { publicKeys: { [createUserAddress(keys)]: publicKeyOf(other) }, signatures: detached.signatures })).toThrow('does not give that address');
        expect(() => registered.checkAttestation(request, good, NO_DETACHED)).toThrow('is not supplied');
    });
});

describe('ValidatorManager - probing sets availability', () => {
    let alive1 = true;
    let alive2 = true;
    const p1 = provider('v1', () => alive1);
    const p2 = provider('v2', () => alive2);
    const manager = new ValidatorManager([p2, p1]);

    beforeAll(() => {
        setupTests('validator-probing');
    });

    afterAll(async () => {
        await manager.destroy();
        cleanupTestEnvironment('validator-probing');
    });

    it('lists no unavailable validator at start, every validator available with its timing', () => {
        expect(manager.availability()).toMatchObject({ total: 2, unavailable: [], disagreed: [], stalled: [], sets: EMPTY_SETS });
        const states = manager.availability().states;
        expect(states.map(s => s.validatorId)).toEqual(['v1', 'v2']);
        expect(states.every(s => s.state === 'available' && s.since > 0)).toBe(true);
    });

    it('marks a validator unavailable after one failed probe', async () => {
        alive2 = false;
        await manager.probeValidators();
        expect(p2.isActive).toBe(false);
        expect(manager.availability()).toMatchObject({ total: 2, unavailable: ['v2'], disagreed: [], stalled: [], sets: EMPTY_SETS });
        expect(manager.availability().states.find(s => s.validatorId === 'v2')?.state).toBe('unavailable');
    });

    it('marks it available again after one successful probe, with the height it reported', async () => {
        alive2 = true;
        await manager.probeValidators();
        expect(p2.isActive).toBe(true);
        expect(manager.availability()).toMatchObject({ total: 2, unavailable: [], disagreed: [], stalled: [], sets: EMPTY_SETS });
        const v2 = manager.availability().states.find(s => s.validatorId === 'v2')!;
        expect(v2.state).toBe('available');
        expect(v2.height).toBe(1);
        expect(v2.lastContact).not.toBeNull();
    });

    it('probes every validator, not only the unavailable ones', async () => {
        alive1 = false;
        alive2 = false;
        await manager.probeValidators();
        expect(manager.availability()).toMatchObject({ total: 2, unavailable: ['v1', 'v2'], disagreed: [], stalled: [], sets: EMPTY_SETS });
    });

    it('drops a probe\'s answer when something newer was observed while it ran', async () => {
        alive1 = true;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        p1.probe = async () => { await gate; return { height: 5, hash: 'ff'.repeat(32) }; };

        const round = manager.probeValidators();
        // A set attempt failed on v1 while its probe was in flight: the newer observation wins
        p1.markInactive();
        release();
        await round;
        expect(p1.isActive).toBe(false);

        // The next probe, with nothing newer meanwhile, returns it
        p1.probe = async () => ({ height: 6, hash: 'ff'.repeat(32) });
        await manager.probeValidators();
        expect(p1.isActive).toBe(true);
        expect(manager.availability().states.find(s => s.validatorId === 'v1')?.height).toBe(6);
    });

    it('keeps one probe in flight per validator: concurrent callers share the request', async () => {
        const p = new NetworkValidatorProvider({ id: 'v7', publicKeys: [KEY] });
        let requests = 0;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        (p as unknown as { fetchLatest: () => Promise<LatestReply | null> }).fetchLatest = async () => { requests += 1; await gate; return { height: 1, hash: 'ff'.repeat(32) }; };

        const first = p.probe();
        const second = p.probe();
        release();
        expect(await first).toEqual({ height: 1, hash: 'ff'.repeat(32) });
        expect(await second).toEqual({ height: 1, hash: 'ff'.repeat(32) });
        expect(requests).toBe(1);

        // Settled: the next call is a new request
        await p.probe();
        expect(requests).toBe(2);
    });

    it('a validator without a peer entry in the config is not reachable: its probe answers null and a set to it throws unreachable', async () => {
        const p = new NetworkValidatorProvider({ id: 'v8', publicKeys: [KEY] });
        expect(await p.probe()).toBe(null);
        let thrown: unknown = null;
        try {
            await p.attestSet({ setNumber: 1, parentHash: PARENT, transactions: [tx(1)], detached: NO_DETACHED, creatorId: 'creator', validatorId: 'v8' });
        } catch (error) {
            thrown = error;
        }
        expect(thrown instanceof ValidatorUnreachableError).toBe(true);
        expect((thrown as Error).message).toContain('no peer entry with a baseUrl in the config');
    });
});

describe('ValidatorManager - selection and fallback over the sorted candidates', () => {
    const ids = ['v3', 'v1', 'v2'];
    const calls: string[] = [];
    const failing = new Set<string>();
    const providers = ids.map(id => scripted(id, (setNumber) => {
        calls.push(id);
        return failing.has(id) ? new Error(`${id} timed out`) : attestationBy(id, setNumber);
    }));
    const manager = new ValidatorManager(providers);
    const byId = (id: string) => providers.find(p => p.validatorId === id)!;

    beforeAll(() => {
        setupTests('validator-selection');
    });

    afterAll(async () => {
        await manager.destroy();
        cleanupTestEnvironment('validator-selection');
    });

    it('selects the candidate at (first txid) mod (count) over the ids sorted', async () => {
        const set = [tx(1), tx(2)];
        calls.length = 0;
        const { attestation } = await manager.attestSet(1, PARENT, set, NO_DETACHED, idsOf(set), 'creator');
        expect(attestation.validatorId).toBe(expectedFor(set, ids));
        expect(calls).toEqual([attestation.validatorId]);
        expect(manager.availability().sets).toEqual({ attested: 1, failed: 0 });
    });

    it('falls back to the next candidates in sorted order when the selected one fails, and probes the failed one', async () => {
        const set = [tx(3)];
        const selected = expectedFor(set, ids);
        const sorted = [...ids].sort((a, b) => a.localeCompare(b));
        const next = sorted[(sorted.indexOf(selected) + 1) % sorted.length];
        failing.clear();
        failing.add(selected);
        calls.length = 0;

        const { attestation } = await manager.attestSet(2, PARENT, set, NO_DETACHED, idsOf(set), 'creator');
        expect(attestation.validatorId).toBe(next);
        expect(calls).toEqual([selected, next]);
        // The failed attempt did not mark the validator unavailable; the probe it started answered alive
        expect(byId(selected).isActive).toBe(true);
    });

    it('fails the set after the attempt cap and counts it', async () => {
        failing.clear();
        for (const id of ids) {
            failing.add(id);
        }
        calls.length = 0;
        const set4 = [tx(4)];
        await expect(manager.attestSet(3, PARENT, set4, NO_DETACHED, idsOf(set4), 'creator')).rejects.toThrow('no validator available after 3 attempt(s)');
        expect(calls.length).toBe(3);
        expect(manager.availability().sets).toEqual({ attested: 2, failed: 1 });
        failing.clear();
    });

    it('excludes a disagreeing validator from selection and reports it', async () => {
        const set = [tx(5)];
        const selected = expectedFor(set, ids);
        manager.excludeValidator(selected, 'verdict mismatch', 10);
        calls.length = 0;

        const { attestation } = await manager.attestSet(4, PARENT, set, NO_DETACHED, idsOf(set), 'creator');
        expect(attestation.validatorId).not.toBe(selected);
        expect(calls).toEqual([expectedFor(set, ids.filter(id => id !== selected))]);
        expect(manager.availability().disagreed).toEqual([selected]);
    });

    it('fails the set without an attempt when every candidate is unavailable or excluded', async () => {
        for (const p of providers) {
            p.markInactive();
        }
        calls.length = 0;
        const set6 = [tx(6)];
        let refused: { message: string; context: Record<string, unknown> } | null = null;
        await manager.attestSet(5, PARENT, set6, NO_DETACHED, idsOf(set6), 'creator').catch((e) => { refused = e; });
        expect(refused!.message.includes('3 network validator(s) configured, none available or excluded')).toBe(true);
        // The engine logs a set refused for want of a validator at debug; the manager logged the transition
        expect(refused!.context.noCandidate).toBe(true);
        expect(calls).toEqual([]);
        expect(manager.availability().sets).toEqual({ attested: 3, failed: 2 });
        for (const p of providers) {
            p.markActive();
        }
    });

    it('retries the same validator once when it reports the parent missing', async () => {
        const set = [tx(7)];
        const selected = expectedFor(set, ids.filter(id => !byId(id).disagreed));
        let first = true;
        byId(selected).attestSet = async (request) => {
            calls.push(selected);
            if (first) {
                first = false;
                throw new ParentMissingError(selected, 'parent missing: have x need y');
            }
            return { attestation: attestationBy(selected, request.setNumber), detached: NO_DETACHED, reasons: {} };
        };
        calls.length = 0;

        const { attestation } = await manager.attestSet(6, PARENT, set, NO_DETACHED, idsOf(set), 'creator');
        expect(attestation.validatorId).toBe(selected);
        expect(calls).toEqual([selected, selected]);
    });

    it('replaces the candidate list and keeps the state of the validators it already knows', async () => {
        const kept = providers.find(p => !p.disagreed)!;
        const excluded = providers.find(p => p.disagreed)!;
        const added = scripted('v9', (setNumber) => attestationBy('v9', setNumber));
        manager.updateNetworkProviders([kept, excluded, added]);

        const availability = manager.availability();
        expect(availability.total).toBe(3);
        expect(availability.disagreed).toEqual([excluded.validatorId]);
    });
});

describe('ValidatorManager - an excluded validator returns once a probe shows it on the creator chain', () => {
    // The creator's own blocks at heights 10 to 12; its tip moves on, the comparison is by height
    const CREATOR_BLOCKS: Record<number, string> = { 10: 'aa'.repeat(32), 11: 'ee'.repeat(32), 12: 'ff'.repeat(32) };
    let validatorTip: LatestReply = { height: 10, hash: 'dd'.repeat(32) };
    const p = provider('v1', () => true, () => validatorTip);
    const manager = new ValidatorManager([p]);

    beforeAll(async () => {
        setupTests('validator-readmit');
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        for (const [height, hash] of Object.entries(CREATOR_BLOCKS)) {
            await Store.put(NSkey.blockCountIndex(Number(height)), Buffer.from(hash));
            await Store.put(NSkey.blockIndex(hash), Buffer.from(JSON.stringify({ hash, blockCount: Number(height), timestamp: 0, txCount: 1, totalValue: '0', creatorId: 'creator' })));
        }
        await Store.put(NSkey.metaTip(), Buffer.from(CREATOR_BLOCKS[12]));
    });

    afterAll(async () => {
        await manager.destroy();
        cleanupTestEnvironment('validator-readmit');
    });

    it('stays excluded while its block differs from the creator\'s at that height or is not above the disagreement, returns after', async () => {
        manager.excludeValidator('v1', 'verdict mismatch', 10);
        expect(manager.availability().disagreed).toEqual(['v1']);

        // Above the disagreement but a different block at that height
        validatorTip = { height: 11, hash: 'dd'.repeat(32) };
        await manager.probeValidators();
        expect(manager.availability().disagreed).toEqual(['v1']);

        // The creator's block, but at the disagreement height itself
        validatorTip = { height: 10, hash: CREATOR_BLOCKS[10] };
        await manager.probeValidators();
        expect(manager.availability().disagreed).toEqual(['v1']);

        // The creator's block one above the disagreement, while the creator's tip is already at 12
        validatorTip = { height: 11, hash: CREATOR_BLOCKS[11] };
        await manager.probeValidators();
        expect(manager.availability().disagreed).toEqual([]);
        expect(p.isActive).toBe(true);
    });

    it('a validator reporting a block it cannot apply is excluded below that block and listed with the block, its hash and the reason; a reply without the failure does not clear it; it returns only with the creator\'s block at the failed height and no failure', async () => {
        const failure = { height: 12, hash: CREATOR_BLOCKS[12], reason: 'block 12: state hash mismatch: this node aa, the creator bb' };
        validatorTip = { height: 11, hash: CREATOR_BLOCKS[11], stalled: failure };
        await manager.probeValidators();
        expect(manager.availability().disagreed).toEqual(['v1']);
        expect(manager.availability().stalled).toEqual([{ validatorId: 'v1', ...failure }]);
        expect(manager.availability().states[0].state).toBe('stalled');

        // Restarted below the failed block and reporting nothing: the failure is not cleared and it stays out
        validatorTip = { height: 11, hash: CREATOR_BLOCKS[11] };
        await manager.probeValidators();
        expect(manager.availability().disagreed).toEqual(['v1']);
        expect(manager.availability().stalled).toEqual([{ validatorId: 'v1', ...failure }]);

        // The creator's block at the failed height, but the reply still carries the failure: it stays out
        validatorTip = { height: 12, hash: CREATOR_BLOCKS[12], stalled: failure };
        await manager.probeValidators();
        expect(manager.availability().disagreed).toEqual(['v1']);

        // The block is applied: no failure in the reply and the creator's block at the failed height
        validatorTip = { height: 12, hash: CREATOR_BLOCKS[12] };
        await manager.probeValidators();
        expect(manager.availability().stalled).toEqual([]);
        expect(manager.availability().disagreed).toEqual([]);
        expect(manager.availability().states[0].state).toBe('available');
    });
});

describe('ValidatorService - a refresh requested during a refresh runs once more', () => {
    const SUITE = 'validator-service-refresh';
    const keys = ['v1', 'v2', 'v3'].map(() => createKeyPair(SCHEME_ED25519_MLDSA65));
    const ids = ['v1', 'v2', 'v3'];

    async function registerActive(count: number): Promise<void> {
        await Store.put(NSkey.validatorList(), Buffer.from(JSON.stringify(ids.slice(0, count))));
        for (let i = 0; i < count; i++) {
            await Store.put(NSkey.validatorData(ids[i]), Buffer.from(JSON.stringify({ status: 'ACTIVE', publicKeys: [publicKeyOf(keys[i])] })));
        }
    }

    function contractCallBlock(): unknown {
        return { header: {}, transactions: [{ type: TxType.CONTRACT_CALL }] };
    }

    beforeAll(async () => {
        setupTests(SUITE, { peers: ids.map((id, i) => ({ nodeId: id, name: id, roles: ['validator'], baseUrl: `http://127.0.0.1:2${i}`, publicKey: encodePublicKey(keys[i]) })) });
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await registerActive(1);
        await initValidatorSrvc();
    });

    afterAll(async () => {
        await shutdownValidatorSrvc();
        cleanupTestEnvironment(SUITE);
    });

    it('loads the state the last request saw, not only the first', async () => {
        expect(getValidatorAvailability()?.total).toBe(1);

        // Block with a contract call: the refresh starts and reads state asynchronously
        await registerActive(2);
        eventBus.emit(EVENTS.BLOCK_FINALIZED, contractCallBlock() as any, 0, 'h2', []);
        // A second validator-changing block lands while that refresh runs
        await registerActive(3);
        eventBus.emit(EVENTS.BLOCK_FINALIZED, contractCallBlock() as any, 0, 'h3', []);

        await sleep(100);
        expect(getValidatorAvailability()?.total).toBe(3);
    });
});

describe('ValidatorManager - no network validator configured', () => {
    beforeAll(() => {
        setupTests('validator-none');
    });

    afterAll(() => {
        cleanupTestEnvironment('validator-none');
    });

    it('fails the set: no other attester exists', async () => {
        const none = new ValidatorManager([]);
        const set = [tx(4)];
        await expect(none.attestSet(4, PARENT, set, NO_DETACHED, idsOf(set), 'creator')).rejects.toThrow('no validator available, 0 network validator(s) configured');
        expect(none.availability().sets).toEqual({ attested: 0, failed: 1 });
        await none.destroy();
    });
});

describe('ValidatorManager - availability from the set traffic, and the log lines', () => {
    const SUITE = 'validator-availability-log';
    const ids = ['v1', 'v2', 'v3'];
    const unreachable = new Set<string>();
    const providers = ids.map(id => scripted(id, (setNumber) => unreachable.has(id) ? new ValidatorUnreachableError(id, 'ECONNREFUSED') : attestationBy(id, setNumber)));
    const byId = (id: string) => providers.find(p => p.validatorId === id)!;
    const warn = mock.method(logger, 'warn');
    const error = mock.method(logger, 'error');
    const info = mock.method(logger, 'info');
    const linesOf = (m: { mock: { calls: { arguments: unknown[] }[] } }) => m.mock.calls.map(c => String(c.arguments[0])).filter(l => l.startsWith('[Validator Manager]'));
    const resetLines = () => { warn.mock.resetCalls(); error.mock.resetCalls(); info.mock.resetCalls(); };
    let manager: ValidatorManager;

    beforeAll(() => {
        // Three validators, a minimum of two: the first outage is a warning, the second an error
        setupTests(SUITE, { minValidators: 2 });
        expect(Consensus().minValidators).toBe(2);
        manager = new ValidatorManager(providers);
        resetLines();
    });

    afterAll(async () => {
        await manager.destroy();
        warn.mock.restore();
        error.mock.restore();
        info.mock.restore();
        cleanupTestEnvironment(SUITE);
    });

    it('an unreachable validator is out at once, by the set attempt itself, at warn while the minimum stays available', async () => {
        const set = [tx(11)];
        const selected = expectedFor(set, ids);
        unreachable.add(selected);

        const { attestation } = await manager.attestSet(11, PARENT, set, NO_DETACHED, idsOf(set), 'creator');
        expect(attestation.validatorId).not.toBe(selected);
        expect(byId(selected).isActive).toBe(false);
        expect(manager.availability().states.find(s => s.validatorId === selected)?.state).toBe('unavailable');
        expect(linesOf(warn)).toEqual([`[Validator Manager] Validator ${selected} unavailable: validator ${selected} unreachable: ECONNREFUSED; 2 of 3 validator(s) available, minimum 2`]);
        expect(linesOf(error)).toEqual([]);
        // The validator that attested was heard from: a set counts as contact
        expect(byId(attestation.validatorId).lastContact).not.toBeNull();
    });

    it('a second outage, below the minimum, is an error; a probe returns both with the outage length at info', async () => {
        resetLines();
        const set = [tx(12)];
        const selected = expectedFor(set, ids.filter(id => byId(id).isActive));
        unreachable.add(selected);

        await manager.attestSet(12, PARENT, set, NO_DETACHED, idsOf(set), 'creator');
        expect(linesOf(warn)).toEqual([]);
        expect(linesOf(error)).toEqual([`[Validator Manager] Validator ${selected} unavailable: validator ${selected} unreachable: ECONNREFUSED; 1 of 3 validator(s) available, minimum 2`]);

        unreachable.clear();
        await manager.probeValidators();
        expect(providers.every(p => p.isActive)).toBe(true);
        const back = linesOf(info).filter(l => l.includes('available again after'));
        expect(back.length).toBe(2);
        expect(back.every(l => l.includes(' s: probe succeeded; ') && l.endsWith('of 3 validator(s) available'))).toBe(true);
    });

    it('no validator available is logged once at error when the last one goes, the refused sets are counted, and the return once at info', async () => {
        resetLines();
        for (const id of ids) {
            unreachable.add(id);
        }
        const set = [tx(13)];
        await expect(manager.attestSet(13, PARENT, set, NO_DETACHED, idsOf(set), 'creator')).rejects.toThrow('no validator available after 3 attempt(s)');
        expect(providers.every(p => !p.isActive)).toBe(true);
        expect(linesOf(error).filter(l => l.includes('No validator available'))).toEqual(['[Validator Manager] No validator available: 3 configured, 3 unavailable, 0 excluded of which 0 stalled; no block is produced and every set is refused with "retry" until one returns']);

        // A set while none is available: refused with the marker the engine logs at debug, no further line
        resetLines();
        const set2 = [tx(14)];
        let refused: { context: Record<string, unknown> } | null = null;
        await manager.attestSet(14, PARENT, set2, NO_DETACHED, idsOf(set2), 'creator').catch((e) => { refused = e; });
        expect(refused!.context.noCandidate).toBe(true);
        expect(linesOf(error)).toEqual([]);
        expect(linesOf(warn)).toEqual([]);

        unreachable.clear();
        await manager.probeValidators();
        const back = linesOf(info).filter(l => l.includes('without any'));
        expect(back.length).toBe(1);
        expect(back[0].includes('A validator is available again after') && back[0].endsWith('s without any: 1 set(s) refused meanwhile')).toBe(true);
    });
});
