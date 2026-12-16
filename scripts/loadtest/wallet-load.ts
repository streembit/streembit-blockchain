// Local devnet load test with wallet traffic.
//
// Drives the creator's public API the way a wallet does: transfers are built and signed with
// streembit-bc-sdk, submitted with submitTransaction, balances and sequences are read with fetchAccount and
// fetchStatus. Nothing here reaches into the node.
//
// Usage (from the repository root, after npm run bootstrap):
//   npx tsx scripts/loadtest/wallet-load.ts --phase 1 [--wallets 10] [--interval 2000] [--duration 300]
//                                           [--recipients 2] [--pool 5] [--api http://127.0.0.1:8080]
//                                           [--no-nodes] [--out logs/loadtest]
//
// Phases:
//   1  steady load: wallets send one transfer every --interval ms for --duration seconds
//   2  the protocol target with a fault: as phase 1 with interval 1000, and validator2 is stopped at
//      minute 2 for 60 s, then started again
//   3  the ceiling: 60 s each at 20, 40, 80, 100, 150 and 200 transfers per second, one wallet per transfer per second,
//      stopping at the first step whose 95th-percentile latency exceeds 1 s or that loses a transfer
//
// The three nodes are started here as child processes (node --import tsx index.ts --config ...) with
// LOG_DIR per node, so each child PID is the node itself and phase 2 can kill validator2.
// --no-nodes uses nodes that are already running.
//
// Differences from the brief, agreed before writing:
//   - agreement is height and tip hash from every node's status route; the last included transaction is also
//     looked up in its block on the Accountable Node (GET /api/v1/transactions/:txid, a route only it serves)
//   - the pool size is not observable; the evidence is that every transfer resolved and the creator log
//     has no "[EngineActiveCreator] set" line after the last response (a debug line; absent at info level)
//   - sampled_height per transfer is the creator height sampled once per second for the whole phase, approximate;
//     block is the transaction's own block, resolved after the phase through GET /api/v1/transactions/:txid
//     (twenty requests at a time); the sampler is the only extra request the script puts on the creator during the load
//   - balance conservation is sender deltas + recipient deltas + included fees = 0; the validator fee
//     addresses also receive mint payouts, so their deltas are reported next to the fee totals
//   - the nodes are spawned directly, not through the npm dev scripts, which start the console

import 'dotenv/config';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import Decimal from 'decimal.js';
import { AssetId } from 'streembit-bc-types';
import type { TxSignParam, SignatureScheme, NetworkName } from 'streembit-bc-types';
import { configureNetwork, buildTransferTx, signTransaction, computeTxId, createKeyPair, keyPairOf, decodeSecret, createUserAddress } from 'streembit-bc-sdk';
import { configureApi, fetchStatus, fetchAccount, submitTransaction, ApiError } from 'streembit-bc-sdk/api';

// ---------------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------------

interface Options {
    phase: 1 | 2 | 3;
    wallets: number;
    interval: number;
    duration: number;
    recipients: number;
    pool: number;
    api: string;
    nodes: boolean;
    out: string;
}

function parseOptions(argv: string[]): Options {
    const o: Options = { phase: 1, wallets: 10, interval: 2000, duration: 300, recipients: 2, pool: 5, api: 'http://127.0.0.1:8080', nodes: true, out: 'logs/loadtest' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const v = argv[i + 1];
        switch (a) {
            case '--phase': o.phase = Number(v) as 1 | 2 | 3; i++; break;
            case '--wallets': o.wallets = Number(v); i++; break;
            case '--interval': o.interval = Number(v); i++; break;
            case '--duration': o.duration = Number(v); i++; break;
            case '--recipients': o.recipients = Number(v); i++; break;
            case '--pool': o.pool = Number(v); i++; break;
            case '--api': o.api = v; i++; break;
            case '--out': o.out = v; i++; break;
            case '--no-nodes': o.nodes = false; break;
            default: throw new Error(`Unknown option ${a}`);
        }
    }
    if (![1, 2, 3].includes(o.phase)) throw new Error('--phase must be 1, 2 or 3');
    if (o.recipients > o.pool) throw new Error('--recipients must not exceed --pool');
    return o;
}

// ---------------------------------------------------------------------------------------------------
// Constants: the devnet as node/config/devnet-*.json defines it
// ---------------------------------------------------------------------------------------------------

// The network the wallets build and sign for: the devnet, on its first chain
const NETWORK: NetworkName = 'devnet';
const ASSET = AssetId.SBRIT;
const AMOUNT = '0.001';
const FEE = '0.01';                       // SBRIT_FEE_AMOUNT in streembit-bc-types
const INCLUSION_WAIT_MS = 30_000;        // a pending transfer is lost after this
const POLL_MS = 250;
const LATENCY_TARGET_MS = 1000;
const FUND_MARGIN = '1.5';               // funding = planned transfers x (amount + fee) x margin
const PHASE3_RATES = [20, 40, 80, 100, 150, 200];
const PHASE3_STEP_S = 60;
const FAULT_AT_S = 120;
const FAULT_FOR_S = 60;

interface NodeDef { name: string; config: string; api: string; logDir: string }
const NODES: NodeDef[] = [
    { name: 'creator', config: 'node/config/devnet-node1.json', api: 'http://127.0.0.1:8080', logDir: 'logs/creator' },
    { name: 'validator1', config: 'node/config/devnet-validator1.json', api: 'http://127.0.0.1:8084', logDir: 'logs/validator1' },
    { name: 'validator2', config: 'node/config/devnet-validator2.json', api: 'http://127.0.0.1:8081', logDir: 'logs/validator2' },
];

// No list of tolerated warnings: every warn or error line the creator logs inside the measured window fails
// the run. Phase 2 asserts its fault sequence line by line with exact counts (faultExpectations); only the
// lines that assertion accounts for are not counted as unexpected.

// ---------------------------------------------------------------------------------------------------
// Node processes
// ---------------------------------------------------------------------------------------------------

const children = new Map<string, ChildProcess>();

function startNode(def: NodeDef): ChildProcess {
    mkdirSync(def.logDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, LOG_DIR: def.logDir };
    const child = spawn(process.execPath, ['--import', 'tsx', 'index.ts', '--config', def.config], { env, stdio: 'ignore', windowsHide: true });
    children.set(def.name, child);
    child.on('exit', (code, signal) => log(`node ${def.name} exited code=${code} signal=${signal}`));
    return child;
}

async function stopNode(name: string): Promise<void> {
    const child = children.get(name);
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    await exited;
    children.delete(name);
}

async function stopAllNodes(): Promise<void> {
    for (const name of [...children.keys()]) await stopNode(name);
}

async function waitForRoute(api: string, timeoutMs: number): Promise<number> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        try {
            const r = await fetch(`${api}/api/v1/status`, { signal: AbortSignal.timeout(2000) });
            if (r.ok) {
                const j = await r.json() as { height: number };
                return j.height;
            }
        } catch { /* not up yet */ }
        await sleep(500);
    }
    throw new Error(`${api} did not answer within ${timeoutMs} ms`);
}

/** The creator's height through the SDK client; a validator's through the same route on its own port. */
async function heightOf(api: string): Promise<number> {
    if (api === NODES[0].api) return (await fetchStatus()).height;
    return (await statusOf(api)).height;
}

/** Height and tip hash of a node from its public status route */
async function statusOf(api: string): Promise<{ height: number; tip: string }> {
    const r = await fetch(`${api}/api/v1/status`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) throw new Error(`${api} status ${r.status}`);
    const s = await r.json() as { height: number; tip?: string };
    return { height: s.height, tip: typeof s.tip === 'string' ? s.tip : '' };
}

/** The creator's height sampled once per second; every row records the last sample. */
let sampledHeight = 0;
function startHeightSampler(): () => void {
    const tick = async () => { try { sampledHeight = (await fetchStatus()).height; } catch { /* keep the last sample */ } };
    void tick();
    const timer = setInterval(() => { void tick(); }, 1000);
    return () => clearInterval(timer);
}

async function validatorsAvailable(api: string): Promise<boolean> {
    const r = await fetch(`${api}/api/v1/status`, { signal: AbortSignal.timeout(2000) });
    const j = await r.json() as { validators?: { unavailable: string[] } };
    return j.validators !== undefined && j.validators.unavailable.length === 0;
}

// ---------------------------------------------------------------------------------------------------
// Log files
// ---------------------------------------------------------------------------------------------------

interface LogLine { time: number; level: number; msg: string; raw: string }

function newestLogFile(dir: string): string | null {
    let best: { file: string; mtime: number } | null = null;
    for (const f of readdirSync(dir)) {
        if (!f.endsWith('.log')) continue;
        const p = join(dir, f);
        const m = statSync(p).mtimeMs;
        if (!best || m > best.mtime) best = { file: p, mtime: m };
    }
    return best ? best.file : null;
}

function readLog(dir: string, fromMs: number, toMs: number): LogLine[] {
    const file = newestLogFile(dir);
    if (!file) return [];
    const out: LogLine[] = [];
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
        if (!raw.startsWith('{')) continue;
        let j: { time?: string | number; level?: number; msg?: string };
        try { j = JSON.parse(raw); } catch { continue; }
        const t = typeof j.time === 'number' ? j.time : Date.parse(String(j.time ?? ''));
        if (Number.isNaN(t) || t < fromMs || t > toMs) continue;
        out.push({ time: t, level: j.level ?? 0, msg: j.msg ?? '', raw });
    }
    return out;
}

/**
 * The block height the Accountable Node holds a transaction at, through its public route
 * GET /api/v1/transactions/:txid; 0 when it does not have it. A validator does not serve the route.
 */
async function blockOfTransaction(api: string, txid: string): Promise<number> {
    const r = await fetch(`${api}/api/v1/transactions/${txid}`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return 0;
    const record = await r.json() as { txid: string; blockCount: number };
    return record.txid === txid ? record.blockCount : 0;
}

/** The block of every included transaction, resolved after the phase, twenty lookups at a time */
async function resolveBlocks(api: string, rows: Row[]): Promise<void> {
    const pending = rows.filter(r => r.result === 'included');
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < pending.length) {
            const row = pending[next++];
            try { row.block = await blockOfTransaction(api, row.txid); } catch { row.block = 0; }
        }
    };
    await Promise.all(Array.from({ length: 20 }, () => worker()));
}

// ---------------------------------------------------------------------------------------------------
// Wallets
// ---------------------------------------------------------------------------------------------------

interface Wallet {
    id: number;
    signer: TxSignParam;
    address: string;
    recipients: string[];
    next: number;             // which recipient is next
    sequence: number;         // last sequence the chain accepted
    startSequence: number;
    startBalance: string;
    included: number;
}

interface Row {
    phase: string;
    wallet: number;
    sequence: number;
    recipient: string;
    submitTime: number;
    result: 'included' | 'rejected' | 'lost';
    reason: string;
    latencyMs: number;
    // The creator height sampled once a second at the submit, approximate; block is the transaction's block, resolved after the run
    sampledHeight: number;
    block: number;
    txid: string;
}

/** The key pair of a devnet secret string in .env, and its address */
function envKey(name: string): { signer: TxSignParam; address: string } {
    const text = process.env[name];
    if (!text) throw new Error(`${name} is not set in .env`);
    const secret = decodeSecret(text);
    const signer = keyPairOf(secret.keysecret, secret.scheme);
    return { signer, address: createUserAddress(signer) };
}

function makeWallets(count: number, recipientsPer: number, pool: string[], scheme: SignatureScheme): Wallet[] {
    const wallets: Wallet[] = [];
    for (let i = 0; i < count; i++) {
        const signer = createKeyPair(scheme);
        const recipients: string[] = [];
        for (let k = 0; k < recipientsPer; k++) recipients.push(pool[(i + k) % pool.length]);
        wallets.push({ id: i, signer, address: createUserAddress(signer), recipients, next: 0, sequence: 0, startSequence: 0, startBalance: '0', included: 0 });
    }
    return wallets;
}

async function waitForSequence(address: string, sequence: number, timeoutMs: number): Promise<boolean> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        const a = await fetchAccount(address);
        if (a.sequence >= sequence) return true;
        await sleep(POLL_MS);
    }
    return false;
}

/** One transfer: build, sign, submit, resolve. Returns the row; updates the wallet's sequence on inclusion. */
async function transfer(w: Wallet, phase: string): Promise<Row> {
    const sequence = w.sequence + 1;
    const to = w.recipients[w.next % w.recipients.length];
    w.next++;
    const submission = await signTransaction(buildTransferTx({ from: w.address, to, amount: AMOUNT, asset: ASSET, sequence, timestamp: Date.now() }), [w.signer]);
    const txid = computeTxId(submission.transaction);
    const submitTime = Date.now();
    const row: Row = { phase, wallet: w.id, sequence, recipient: to, submitTime, result: 'lost', reason: '', latencyMs: 0, sampledHeight: 0, block: 0, txid };
    try {
        const r = await submitTransaction(submission);
        if (r.status === 'included') {
            row.result = 'included';
        } else {
            const ok = await waitForSequence(w.address, sequence, INCLUSION_WAIT_MS);
            row.result = ok ? 'included' : 'lost';
            row.reason = ok ? 'pending then included' : 'pending, sequence did not advance in 30 s';
        }
        row.latencyMs = Date.now() - submitTime;
    } catch (e) {
        row.latencyMs = Date.now() - submitTime;
        if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
            row.result = 'rejected';
            row.reason = `${e.code}: ${e.message}`;
        } else if (e instanceof ApiError && e.status >= 500) {
            // a 5xx answer: the transfer was not taken; count it as rejected with the node's reason
            row.result = 'rejected';
            row.reason = `${e.code || 'HTTP ' + e.status}: ${e.message}`;
        } else {
            // no answer from the node: find out whether it was included
            const ok = await waitForSequence(w.address, sequence, INCLUSION_WAIT_MS).catch(() => false);
            row.result = ok ? 'included' : 'lost';
            row.reason = ok ? `no answer (${(e as Error).message}) then included` : `no answer: ${(e as Error).message}`;
            row.latencyMs = Date.now() - submitTime;
        }
    }
    if (row.result === 'included') {
        w.sequence = sequence;
        w.included++;
        row.sampledHeight = sampledHeight;
    } else {
        // read the sequence again so the next transfer carries what the chain expects
        try { w.sequence = (await fetchAccount(w.address)).sequence; } catch { /* keep the local value */ }
    }
    return row;
}

/** One wallet's loop: a transfer every intervalMs (start to start), the next only after the previous resolved. */
async function walletLoop(w: Wallet, phase: string, intervalMs: number, endAt: number, rows: Row[]): Promise<void> {
    while (Date.now() < endAt && !stopping) {
        const t0 = Date.now();
        rows.push(await transfer(w, phase));
        const wait = intervalMs - (Date.now() - t0);
        if (wait > 0) await sleep(wait);
    }
}

// ---------------------------------------------------------------------------------------------------
// Funding
// ---------------------------------------------------------------------------------------------------

/** SBRIT a wallet needs for its planned transfers in the phase, with the margin, rounded up to 0.01. */
function fundingFor(plannedTransfers: number): string {
    return new Decimal(AMOUNT).plus(FEE).mul(plannedTransfers).mul(FUND_MARGIN).toDecimalPlaces(2, Decimal.ROUND_UP).toString();
}

/** Transfers a wallet is planned to send: phase 1 and 2 from the duration and interval, phase 3 one per second in every step whose rate exceeds its index. */
function plannedTransfers(o: Options, walletIndex: number): number {
    if (o.phase === 3) return PHASE3_RATES.filter(rate => walletIndex < rate).length * PHASE3_STEP_S;
    const interval = o.phase === 2 ? Math.min(o.interval, 1000) : o.interval;
    return Math.ceil(o.duration * 1000 / interval);
}

/** Funds every wallet from the accountable node identity address, one transfer after the other. amounts[i] is wallet i's funding. */
async function fundWallets(wallets: Wallet[], amounts: string[]): Promise<string> {
    const funder = envKey('PRIVKEY_NODE_001');
    const need = amounts.reduce((sum, a) => sum.plus(a).plus(FEE), new Decimal(0));
    // Payouts to the identity address start once the locked deposit reached the devnet target, at mint slot 3.
    // The per-transfer rule (deposit at least twice the amount) holds from then on for these amounts.
    const t0 = Date.now();
    let balance = new Decimal(0);
    while (Date.now() - t0 < 12 * 60_000) {
        balance = new Decimal((await fetchAccount(funder.address)).balance);
        if (balance.gte(need)) break;
        log(`funding source ${funder.address} has ${balance} SBRIT, needs ${need}; waiting for mint payouts`);
        await sleep(15_000);
    }
    if (balance.lt(need)) throw new Error(`funding source ${funder.address} has ${balance} SBRIT, needs ${need}`);
    let sequence = (await fetchAccount(funder.address)).sequence;
    for (const w of wallets) {
        sequence++;
        const submission = await signTransaction(buildTransferTx({ from: funder.address, to: w.address, amount: amounts[w.id], asset: ASSET, sequence, timestamp: Date.now() }), [funder.signer]);
        const r = await submitTransaction(submission);
        if (r.status === 'pending' && !(await waitForSequence(funder.address, sequence, INCLUSION_WAIT_MS))) {
            throw new Error(`funding transfer to wallet ${w.id} not included in 30 s`);
        }
    }
    for (const w of wallets) {
        const a = await fetchAccount(w.address);
        w.sequence = a.sequence;
        w.startSequence = a.sequence;
        w.startBalance = a.balance;
        if (new Decimal(a.balance).lt(amounts[w.id])) throw new Error(`wallet ${w.id} funded with ${a.balance}, expected ${amounts[w.id]}`);
    }
    return funder.address;
}

// ---------------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------------

interface Check { name: string; pass: boolean; evidence: string }

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.max(0, idx)];
}

interface Latency { count: number; median: number; p95: number; p99: number; max: number }

function latencyOf(rows: Row[]): Latency {
    const s = rows.filter(r => r.result === 'included').map(r => r.latencyMs).sort((a, b) => a - b);
    return { count: s.length, median: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99), max: s.length ? s[s.length - 1] : 0 };
}

async function waitForAgreement(apis: string[], timeoutMs: number): Promise<number[]> {
    const t0 = Date.now();
    let heights: number[] = [];
    while (Date.now() - t0 < timeoutMs) {
        heights = [];
        for (const api of apis) heights.push(await heightOf(api).catch(() => -1));
        if (heights.every(h => h === heights[0] && h >= 0)) return heights;
        await sleep(500);
    }
    return heights;
}

interface PhaseResult {
    label: string;
    rows: Row[];
    checks: Check[];
    latency: Latency;
    heights: number[];
    // Tip hash of every node from its status route
    tips: string[];
    // The block the last included transaction is in, as the Accountable Node reports it (0 when it does not have it)
    lastIncludedBlock: number;
    highestRateNote?: string;
}

interface Fault { downFrom: number; downTo: number; restartHeights: { within30s: boolean; detail: string } }

/**
 * The exact lines the creator must log for the phase 2 fault, each with its count and its time window:
 * one "not taking blocks" and one "unavailable" at the kill, at most one summary per minute down, exactly one
 * set that failed on validator2 at the kill (the set in flight moves to validator1), one "taking blocks again"
 * and one "available" after the restart. Returns the checks and the warning lines these expectations account for.
 */
function faultExpectations(lines: LogLine[], fault: Fault): { checks: Check[]; accounted: Set<LogLine> } {
    const between = (from: number, to: number) => (l: LogLine) => l.time >= from && l.time <= to;
    const has = (text: string) => (l: LogLine) => l.msg.includes(text);
    const killWindow = between(fault.downFrom - 1000, fault.downFrom + 5000);
    const downWindow = between(fault.downFrom - 1000, fault.downTo + 5000);
    const afterRestart = between(fault.downTo, fault.downTo + 60_000);

    const notTaking = lines.filter(has('Peer validator2 is not taking blocks')).filter(killWindow);
    const summaries = lines.filter(has('Peer validator2 still not taking blocks')).filter(downWindow);
    // The set attempt in flight at the kill cannot reach validator2 and takes it out at once; the probe every 2 s returns it after the restart
    const unavailable = lines.filter(has('Validator validator2 unavailable: validator validator2 unreachable')).filter(killWindow);
    const setFailed = lines.filter(l => l.msg.startsWith('[Set] set ') && l.msg.includes('validator2 failed')).filter(killWindow);
    const again = lines.filter(has('Peer validator2 is taking blocks again')).filter(afterRestart);
    const available = lines.filter(has('Validator validator2 available again after')).filter(afterRestart);
    const maxSummaries = Math.ceil((fault.downTo - fault.downFrom) / 60_000);

    const checks: Check[] = [
        { name: 'validator2 outage logged once at the kill, summary per minute, recovery once', pass: notTaking.length === 1 && summaries.length <= maxSummaries && again.length === 1, evidence: `${notTaking.length} not taking, ${summaries.length} summaries (max ${maxSummaries}), ${again.length} taking again` },
        { name: 'validator2 marked unavailable once by the set attempt at the kill and available again once after the restart', pass: unavailable.length === 1 && available.length === 1, evidence: `${unavailable.length} unavailable, ${available.length} available again` },
        { name: 'exactly the set in flight at the kill failed on validator2 and moved on', pass: setFailed.length === 1, evidence: setFailed.length ? setFailed.map(l => l.msg).join('; ') : 'no set failed on validator2 at the kill' }
    ];
    return { checks, accounted: new Set<LogLine>([...notTaking, ...summaries, ...unavailable, ...setFailed]) };
}

async function runChecks(label: string, rows: Row[], wallets: Wallet[], pool: string[], validatorAddrs: string[], validatorStart: string[], poolStart: string[], windowFrom: number, windowTo: number, fault?: Fault): Promise<PhaseResult> {
    const checks: Check[] = [];
    const sent = rows.length;
    const included = rows.filter(r => r.result === 'included').length;
    const rejected = rows.filter(r => r.result === 'rejected').length;
    const lost = rows.filter(r => r.result === 'lost').length;

    // Nothing lost
    const lostRows = rows.filter(r => r.result === 'lost');
    checks.push({ name: 'nothing lost', pass: lost === 0, evidence: lost === 0 ? `${sent} sent, ${included} included, ${rejected} rejected` : lostRows.slice(0, 5).map(r => `wallet ${r.wallet} seq ${r.sequence}: ${r.reason}`).join('; ') });

    // Drain: the nodes agree. Height and tip hash from the status route of every node, read in one pass once
    // the heights match: equal tips at the same height prove the same chain. The last included transaction
    // of this run must also be in a block on the Accountable Node, through its public transaction route.
    const apis = NODES.map(n => n.api);
    const heights = await waitForAgreement(apis, 30_000);
    const statuses = await Promise.all(apis.map(api => statusOf(api).catch(() => ({ height: -1, tip: '' }))));
    const tips = statuses.map(s => s.tip);
    const lastIncluded = rows.filter(r => r.result === 'included').reduce<Row | null>((m, r) => (!m || r.submitTime + r.latencyMs > m.submitTime + m.latencyMs ? r : m), null);
    const lastBlock = lastIncluded ? await blockOfTransaction(NODES[0].api, lastIncluded.txid).catch(() => 0) : 0;
    const sameChain = statuses.every(s => s.height === statuses[0].height && s.height > 0 && s.tip !== '' && s.tip === statuses[0].tip);
    const agree = heights.every(h => h === heights[0] && h > 0) && sameChain && lastBlock > 0;
    checks.push({ name: 'nodes agree', pass: agree, evidence: `${NODES.map((n, i) => `${n.name} height ${statuses[i].height} tip ${tips[i].slice(0, 16) || 'none'}`).join('; ')}; last included ${lastIncluded ? lastIncluded.txid.slice(0, 16) : 'none'} in block ${lastBlock || 'missing'} on ${NODES[0].name}` });

    // Sequences and sender balances
    const seqFail: string[] = [];
    const balFail: string[] = [];
    let senderDelta = new Decimal(0);
    for (const w of wallets) {
        const a = await fetchAccount(w.address);
        const inc = rows.filter(r => r.wallet === w.id && r.result === 'included').length;
        if (a.sequence !== w.startSequence + inc) seqFail.push(`wallet ${w.id}: sequence ${a.sequence}, expected ${w.startSequence} + ${inc}`);
        const expected = new Decimal(w.startBalance).minus(new Decimal(AMOUNT).plus(FEE).mul(inc));
        if (!expected.eq(a.balance)) balFail.push(`wallet ${w.id}: balance ${a.balance}, expected ${expected}`);
        senderDelta = senderDelta.plus(new Decimal(a.balance).minus(w.startBalance));
        w.startSequence = a.sequence;       // the next phase or step starts from here
        w.startBalance = a.balance;
    }
    checks.push({ name: 'sequences', pass: seqFail.length === 0, evidence: seqFail.length ? seqFail.slice(0, 5).join('; ') : `${wallets.length} wallets, each final sequence = start + included` });
    checks.push({ name: 'sender balances', pass: balFail.length === 0, evidence: balFail.length ? balFail.slice(0, 5).join('; ') : `each balance = start - included x (${AMOUNT} + ${FEE})` });

    // Recipient balances
    const recvFail: string[] = [];
    let recipientDelta = new Decimal(0);
    for (let i = 0; i < pool.length; i++) {
        const a = await fetchAccount(pool[i]);
        const got = new Decimal(AMOUNT).mul(rows.filter(r => r.recipient === pool[i] && r.result === 'included').length);
        const expected = new Decimal(poolStart[i]).plus(got);
        if (!expected.eq(a.balance)) recvFail.push(`recipient ${pool[i]}: balance ${a.balance}, expected ${expected}`);
        recipientDelta = recipientDelta.plus(new Decimal(a.balance).minus(poolStart[i]));
        poolStart[i] = a.balance;
    }
    checks.push({ name: 'recipient balances', pass: recvFail.length === 0, evidence: recvFail.length ? recvFail.join('; ') : `${pool.length} recipients, each balance = start + received` });

    // Conservation: sender deltas + recipient deltas + fees = 0; validator deltas reported with the mint noted
    const fees = new Decimal(FEE).mul(included);
    const sum = senderDelta.plus(recipientDelta).plus(fees);
    const vDeltas: string[] = [];
    for (let i = 0; i < validatorAddrs.length; i++) {
        const a = await fetchAccount(validatorAddrs[i]);
        vDeltas.push(`${validatorAddrs[i].slice(0, 8)} +${new Decimal(a.balance).minus(validatorStart[i])}`);
        validatorStart[i] = a.balance;
    }
    checks.push({ name: 'conservation', pass: sum.isZero(), evidence: `senders ${senderDelta} + recipients ${recipientDelta} + fees ${fees} = ${sum}; validator deltas (fees plus mint payouts): ${vDeltas.join(', ')}` });

    // Latency
    const latency = latencyOf(rows);
    checks.push({ name: `latency p95 <= ${LATENCY_TARGET_MS} ms`, pass: latency.p95 <= LATENCY_TARGET_MS, evidence: `median ${latency.median} p95 ${latency.p95} p99 ${latency.p99} max ${latency.max} ms over ${latency.count} included` });

    // Creator clean
    const creator = NODES[0];
    const lines = readLog(creator.logDir, windowFrom, windowTo + 5000);
    const setFailed = lines.filter(l => l.msg.includes('[TransactionBatcher] Set') && l.msg.includes('failed'));
    checks.push({ name: 'no batcher failure', pass: setFailed.length === 0, evidence: setFailed.length ? setFailed.slice(0, 3).map(l => l.msg).join('; ') : 'no [TransactionBatcher] Set ... failed line' });
    const lastResponse = rows.reduce((m, r) => Math.max(m, r.submitTime + r.latencyMs), 0);
    const setLines = lines.filter(l => l.msg.startsWith('[EngineActiveCreator] set '));
    const setsAfter = setLines.filter(l => l.time > lastResponse + 3000);
    checks.push({ name: 'pool drained', pass: setsAfter.length === 0 && lost === 0, evidence: setsAfter.length ? `${setsAfter.length} sets pulled after the last response` : setLines.length ? 'every transfer resolved; no set pulled after the last response' : 'every transfer resolved; set lines are not logged at this log level' });

    // Every warning or error is unexpected, except the lines the phase 2 fault assertion accounts for
    const faultResult = fault ? faultExpectations(lines, fault) : { checks: [] as Check[], accounted: new Set<LogLine>() };
    const unexpected = lines.filter(l => l.level >= 40 && !faultResult.accounted.has(l));
    checks.push({ name: 'no warnings or errors', pass: unexpected.length === 0, evidence: unexpected.length ? unexpected.slice(0, 5).map(l => l.msg).join('; ') : fault ? `none beyond the ${faultResult.accounted.size} lines of the expected fault sequence` : 'none' });

    // Phase 2 fault checks
    if (fault) {
        checks.push(...faultResult.checks);
        const down = latencyOf(rows.filter(r => r.submitTime >= fault.downFrom && r.submitTime < fault.downTo));
        const up = latencyOf(rows.filter(r => r.submitTime < fault.downFrom || r.submitTime >= fault.downTo));
        const noRise = down.p95 <= LATENCY_TARGET_MS && down.median <= up.median * 1.5 + 5;
        checks.push({ name: 'no rise in latency while validator2 is down', pass: noRise, evidence: `down: median ${down.median} p95 ${down.p95} max ${down.max} ms (${down.count}); up: median ${up.median} p95 ${up.p95} max ${up.max} ms (${up.count})` });
        checks.push({ name: 'validator2 caught up within 30 s of restart', pass: fault.restartHeights.within30s, evidence: fault.restartHeights.detail });
    }

    return { label, rows, checks, latency, heights, tips, lastIncludedBlock: lastBlock };
}

// ---------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------

let stopping = false;
const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19);

function log(msg: string): void {
    console.log(`${new Date().toISOString()} ${msg}`);
}

function writeCsv(out: string, label: string, rows: Row[]): string {
    const file = join(out, `phase${label}-${stamp}.csv`);
    const head = 'phase,wallet,sequence,recipient,submit_time,result,reason,latency_ms,sampled_height,block,txid\n';
    const body = rows.map(r => [r.phase, r.wallet, r.sequence, r.recipient, new Date(r.submitTime).toISOString(), r.result, JSON.stringify(r.reason), r.latencyMs, r.sampledHeight, r.block, r.txid].join(',')).join('\n');
    writeFileSync(file, head + body + '\n');
    return file;
}

function summaryTable(res: PhaseResult): string {
    const sent = res.rows.length;
    const included = res.rows.filter(r => r.result === 'included').length;
    const rejected = res.rows.filter(r => r.result === 'rejected').length;
    const lost = res.rows.filter(r => r.result === 'lost').length;
    const first = res.rows.reduce((m, r) => Math.min(m, r.submitTime), Number.MAX_SAFE_INTEGER);
    const last = res.rows.reduce((m, r) => Math.max(m, r.submitTime + r.latencyMs), 0);
    const seconds = sent ? Math.max(1, (last - first) / 1000) : 1;
    const lines: string[] = [];
    lines.push(`### Phase ${res.label}`);
    lines.push('');
    lines.push('| Item | Value |');
    lines.push('|---|---|');
    lines.push(`| transfers sent / included / rejected / lost | ${sent} / ${included} / ${rejected} / ${lost} |`);
    lines.push(`| achieved rate | ${(included / seconds).toFixed(1)} included per s over ${seconds.toFixed(0)} s |`);
    lines.push(`| latency median / p95 / p99 / max | ${res.latency.median} / ${res.latency.p95} / ${res.latency.p99} / ${res.latency.max} ms |`);
    lines.push(`| final heights | ${NODES.map((n, i) => `${n.name} ${res.heights[i]}`).join(', ')} |`);
    lines.push(`| tip hashes | ${NODES.map((n, i) => `${n.name} ${res.tips[i].slice(0, 16) || 'none'}`).join(', ')} |`);
    lines.push(`| last included transaction | in block ${res.lastIncludedBlock || 'missing'} on the Accountable Node |`);
    if (res.highestRateNote) lines.push(`| ceiling | ${res.highestRateNote} |`);
    lines.push('');
    lines.push('| Check | Result | Evidence |');
    lines.push('|---|---|---|');
    for (const c of res.checks) lines.push(`| ${c.name} | ${c.pass ? 'pass' : 'FAIL'} | ${c.evidence.replace(/\|/g, '/')} |`);
    const rejections = new Map<string, number>();
    for (const r of res.rows) if (r.result === 'rejected') rejections.set(r.reason, (rejections.get(r.reason) ?? 0) + 1);
    if (rejections.size) {
        lines.push('');
        lines.push('Rejections:');
        for (const [reason, n] of rejections) lines.push(`- ${n} x ${reason}`);
    }
    lines.push('');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------
// Creator CPU sampling (phase 3 evidence)
// ---------------------------------------------------------------------------------------------------

interface CpuSample { at: number; cpuPercent: number }

function sampleCpu(pid: number, samples: CpuSample[], everyMs: number): () => void {
    let last: { t: number; cpuMs: number } | null = null;
    const timer = setInterval(() => {
        const ps = spawn('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).TotalProcessorTime.TotalMilliseconds`], { windowsHide: true });
        let out = '';
        ps.stdout.on('data', d => { out += d; });
        ps.on('close', () => {
            const cpuMs = Number(out.trim());
            const t = Date.now();
            if (!Number.isNaN(cpuMs) && last) samples.push({ at: t, cpuPercent: Math.round(100 * (cpuMs - last.cpuMs) / (t - last.t)) });
            if (!Number.isNaN(cpuMs)) last = { t, cpuMs };
        });
    }, everyMs);
    return () => clearInterval(timer);
}

/** Median time the creator spends from pulling a set to marking the block published, from its log. */
function blockTimes(windowFrom: number, windowTo: number): { median: number; p95: number; count: number } {
    const lines = readLog(NODES[0].logDir, windowFrom, windowTo);
    const durations: number[] = [];
    let pulledAt: number | null = null;
    for (const l of lines) {
        if (typeof l.msg === 'string' && l.msg.startsWith('[EngineActiveCreator] set ')) pulledAt = l.time;
        else if (l.msg === '[Synchronizer] Block marked as published' && pulledAt !== null) { durations.push(l.time - pulledAt); pulledAt = null; }
    }
    durations.sort((a, b) => a - b);
    return { median: percentile(durations, 50), p95: percentile(durations, 95), count: durations.length };
}

// ---------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
    const o = parseOptions(process.argv.slice(2));
    mkdirSync(o.out, { recursive: true });
    configureNetwork(NETWORK);
    configureApi(o.api);
    NODES[0].api = o.api;
    const reportFile = join(o.out, `phase${o.phase}-${stamp}-summary.md`);
    const report: string[] = [`# Load test phase ${o.phase}, ${startedAt.toISOString()}`, '', `Options: ${JSON.stringify(o)}`, ''];

    process.on('SIGINT', () => { stopping = true; log('stopping'); });

    if (o.nodes) {
        for (const n of NODES) {
            startNode(n);
            const h = await waitForRoute(n.api, 90_000);
            log(`${n.name} up at height ${h}`);
        }
        const t0 = Date.now();
        while (!(await validatorsAvailable(NODES[0].api)) && Date.now() - t0 < 60_000) await sleep(1000);
    } else {
        for (const n of NODES) log(`${n.name} at height ${await waitForRoute(n.api, 10_000)}`);
    }
    if (!(await validatorsAvailable(NODES[0].api))) throw new Error('the creator reports a validator unavailable');

    // Validator fee addresses, from the devnet keys in .env (the fee goes to the attester named in each block header)
    const validatorAddrs = ['PRIVKEY_VALIDATOR_0001', 'PRIVKEY_VALIDATOR_0002'].map(k => envKey(k).address);

    // Wallets and recipients
    const walletCount = o.phase === 3 ? Math.max(o.wallets, PHASE3_RATES[PHASE3_RATES.length - 1]) : o.wallets;
    const pool: string[] = [];
    // The test wallets use the signature scheme of the node's own key
    const scheme = envKey('PRIVKEY_NODE_001').signer.scheme;
    for (let i = 0; i < o.pool; i++) pool.push(createUserAddress(createKeyPair(scheme)));
    const wallets = makeWallets(walletCount, o.recipients, pool, scheme);
    const amounts = wallets.map(w => fundingFor(plannedTransfers(o, w.id)));
    const total = amounts.reduce((sum, a) => sum.plus(a), new Decimal(0));
    const distinct = [...new Set(amounts)].join(', ');
    log(`funding ${wallets.length} wallets, ${total} SBRIT in total (${distinct} per wallet by planned transfers)`);
    const funder = await fundWallets(wallets, amounts);
    report.push(`Funding source: ${funder} (accountable node identity address), ${total} SBRIT over ${wallets.length} wallets (${distinct} per wallet: planned transfers x ${AMOUNT} + ${FEE}, x ${FUND_MARGIN})`, '');
    const validatorStart = [] as string[];
    for (const a of validatorAddrs) validatorStart.push((await fetchAccount(a)).balance);
    const poolStart = pool.map(() => '0');
    log(`funded; validators ${validatorAddrs.join(', ')}; recipients ${pool.join(', ')}`);

    const results: PhaseResult[] = [];

    if (o.phase === 1 || o.phase === 2) {
        const interval = o.phase === 2 ? Math.min(o.interval, 1000) : o.interval;
        const rows: Row[] = [];
        const from = Date.now();
        const endAt = from + o.duration * 1000;
        log(`phase ${o.phase}: ${o.wallets} wallets, one transfer every ${interval} ms each, ${o.duration} s`);
        const stopSampler = startHeightSampler();
        const loops = wallets.slice(0, o.wallets).map(w => walletLoop(w, String(o.phase), interval, endAt, rows));
        let fault: Fault | undefined;
        if (o.phase === 2) {
            fault = { downFrom: 0, downTo: 0, restartHeights: { within30s: false, detail: '' } };
            await sleep(FAULT_AT_S * 1000);
            if (!o.nodes) throw new Error('phase 2 needs --nodes (the script must own validator2 to stop it)');
            log('stopping validator2');
            fault.downFrom = Date.now();
            await stopNode('validator2');
            await sleep(FAULT_FOR_S * 1000);
            log('starting validator2');
            startNode(NODES[2]);
            fault.downTo = Date.now();
            const t0 = Date.now();
            let detail = '';
            let within = false;
            while (Date.now() - t0 < 30_000) {
                const h2 = await heightOf(NODES[2].api).catch(() => -1);
                const h0 = await heightOf(NODES[0].api).catch(() => -1);
                if (h2 >= 0 && h2 === h0) { within = true; detail = `validator2 at ${h2} = creator ${h0} after ${Date.now() - t0} ms`; break; }
                detail = `validator2 ${h2}, creator ${h0} after ${Date.now() - t0} ms`;
                await sleep(500);
            }
            fault.restartHeights = { within30s: within, detail };
            log(detail);
        }
        await Promise.all(loops);
        stopSampler();
        const to = Date.now();
        log(`phase ${o.phase} traffic done: ${rows.length} transfers; running checks`);
        const res = await runChecks(String(o.phase), rows, wallets.slice(0, o.wallets), pool, validatorAddrs, validatorStart, poolStart, from, to, fault);
        results.push(res);
        await resolveBlocks(o.api, rows);
        log(`csv ${writeCsv(o.out, String(o.phase), rows)}`);
    }

    if (o.phase === 3) {
        const creatorPid = children.get('creator')?.pid;
        let highest = 0;
        let limit = '';
        for (const rate of PHASE3_RATES) {
            if (stopping) break;
            const rows: Row[] = [];
            const cpu: CpuSample[] = [];
            const stopCpu = creatorPid ? sampleCpu(creatorPid, cpu, 5000) : () => undefined;
            const from = Date.now();
            const endAt = from + PHASE3_STEP_S * 1000;
            log(`phase 3 step ${rate} tx/s: ${rate} wallets, one transfer per second each, ${PHASE3_STEP_S} s`);
            const stopSampler = startHeightSampler();
            await Promise.all(wallets.slice(0, rate).map(w => walletLoop(w, `3-${rate}`, 1000, endAt, rows)));
            const to = Date.now();
            stopSampler();
            stopCpu();
            const res = await runChecks(`3-${rate}`, rows, wallets.slice(0, rate), pool, validatorAddrs, validatorStart, poolStart, from, to);
            const bt = blockTimes(from, to);
            const cpuMax = cpu.reduce((m, s) => Math.max(m, s.cpuPercent), 0);
            const cpuAvg = cpu.length ? Math.round(cpu.reduce((s, c) => s + c.cpuPercent, 0) / cpu.length) : 0;
            const included = rows.filter(r => r.result === 'included').length;
            const achieved = included / PHASE3_STEP_S;
            const lost = rows.filter(r => r.result === 'lost').length;
            const passed = res.latency.p95 <= LATENCY_TARGET_MS && lost === 0;
            const blockTime = bt.count > 0 ? `creator block time median ${bt.median} ms p95 ${bt.p95} ms over ${bt.count} blocks` : 'creator block time n/a (set and publish lines are debug level)';
            res.highestRateNote = `offered ${rate} tx/s, achieved ${achieved.toFixed(1)} tx/s; ${blockTime}; creator CPU avg ${cpuAvg}% max ${cpuMax}% of one core`;
            results.push(res);
            await resolveBlocks(o.api, rows);
            log(`csv ${writeCsv(o.out, `3-${rate}`, rows)}`);
            if (passed) {
                highest = rate;
            } else {
                // The measurements at the failing step, stated without a conclusion the data does not carry:
                // the creator's CPU per included transaction, and its block time when the log level allows it
                const cpuPerTx = achieved > 0 ? Math.round(10 * cpuAvg / achieved) : 0;
                limit = `at ${achieved.toFixed(1)} tx/s the creator used ${cpuAvg}% of one core on average (max ${cpuMax}%), about ${cpuPerTx} ms of creator CPU per transaction`
                    + (bt.count > 0 ? `, with a block time of ${bt.median} ms median (${bt.p95} ms p95) at one transaction per block` : '');
                break;
            }
        }
        report.push(`Highest rate that met both conditions: ${highest} tx/s. ${limit ? 'At the failing step: ' + limit + '.' : 'No step failed.'}`, '');
    }

    for (const r of results) report.push(summaryTable(r));
    writeFileSync(reportFile, report.join('\n'));
    console.log(report.join('\n'));
    log(`summary ${reportFile}`);
}

main()
    .catch((e) => { console.error(`load test failed: ${(e as Error).stack ?? e}`); process.exitCode = 1; })
    .finally(async () => { await stopAllNodes(); });
