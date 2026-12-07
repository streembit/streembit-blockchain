/**
 * External Payment Smart Contract v1
 *
 * SBRIT sold by one wallet holder to another against a payment on an external chain, Bitcoin in this version.
 * The seller locks SBRIT in an offer, the buyer pays BTC to the seller's address, the Accountable Node observes
 * the payment and settles the sale, the contract releases the SBRIT to the buyer.
 *
 * Design: docs/contracts/external-payment-design.md. The code is the source of truth once it exists.
 *
 * Pattern aligned with validator_v1.ts:
 * - Event-driven sandbox architecture, named async exports as entrypoints
 * - Returns { ops, balanceChanges, result }; the engine applies them inside the block view
 *
 * Authorities, one per transition:
 * - Seller, with an active identity attestation: createOffer, withdrawOffer, accept (submits the buyer's signed acceptance)
 * - The ACTIVE Accountable Node, one signature (verifyANSignature): initialize, setPolicy, settle
 * The buyer holds no SBRIT and never sends a transaction.
 *
 * One completion rule: settle with the full expected amount at the required confirmations releases the SBRIT to
 * the buyer. Anything less after the payment window cancels the sale and returns the SBRIT to the seller; the
 * refund of what was paid, less the seller's expenses, is a matter between the parties outside the chain, with
 * the observation recorded in the sale as the evidence.
 */

import { storage, account, math, encoding, crypto, address as addressService, verifyANSignature } from '../sandbox';
import type {
    Transaction,
    BatchOp,
    ContractCallTransaction,
    ContractMethodResult,
    BalanceChange,
    SaleRecord,
    SaleAcceptance,
    IdentityRecord,
    ExternalPaymentLimits,
    ExternalPaymentObservation,
    ExternalPaymentOutput,
    LookupRequest,
    TransactionSignature,
    SignerPublicKey
} from 'streembit-bc-types';
import { NSkey, AssetId } from 'streembit-bc-types';

// ============================================================================
// CELLS
// ============================================================================

const POLICY = {
    limits: 'policy/limits',
    paused: 'policy/paused'
};

const CELL = {
    sale: (saleId: string) => `external-payments/sale/${saleId}`,
    btcAddress: (btcAddress: string) => `external-payments/btc/address/${btcAddress}`,
    open: (seller: string, saleId: string) => `external-payments/open/${seller}/${saleId}`,
    locked: 'external-payments/locked/SBRIT'
};

const ACCEPTANCE_PREFIX = 'SBRIT-EXTERNAL-PAYMENT-ACCEPT';
const LOOKUP_ORIGIN = 'external_payment_v1';
const MAX_SATS = 2_100_000_000_000_000;           // 21 million BTC
const MIN_SLACK_MS = 3_600_000;                   // the node admits a contract call whose timestamp is up to 1 h off its clock
const BITCOIN_NETWORKS = ['mainnet', 'testnet', 'regtest'];
const BITCOIN_HRP: Record<string, string> = { mainnet: 'bc', testnet: 'tb', regtest: 'bcrt' };

/**
 * One spelling per address: a segwit address is case-insensitive (bech32), so it is stored and indexed in lower
 * case, or TB1... and tb1... would be two cells and two sales on one address. A legacy Base58Check address is
 * case-sensitive and stays as given.
 */
function canonicalBitcoinAddress(address: string, network: string): string {
    const hrp = BITCOIN_HRP[network];
    return hrp && address.toLowerCase().startsWith(`${hrp}1`) ? address.toLowerCase() : address;
}

// ============================================================================
// HELPERS: state access
// ============================================================================

function nowFromTx(tx: Transaction): number {
    return typeof tx?.timestamp === 'number' ? tx.timestamp : 0;
}

async function readJSON<T>(key: string): Promise<T | null> {
    const data = await storage.get(key);
    if (!data) {
        return null;
    }
    return JSON.parse(data.toString()) as T;
}

async function readText(key: string): Promise<string | null> {
    const data = await storage.get(key);
    return data ? data.toString() : null;
}

async function putJSON(ops: BatchOp[], key: string, value: unknown): Promise<void> {
    const json = await encoding.toJSON(value);
    ops.push({ type: 'put', key, value: await encoding.encodeDeterministic(json) });
}

async function putText(ops: BatchOp[], key: string, value: string): Promise<void> {
    ops.push({ type: 'put', key, value: await encoding.encodeDeterministic(value) });
}

function del(ops: BatchOp[], key: string): void {
    ops.push({ type: 'del', key });
}

async function getLimits(cid: string): Promise<ExternalPaymentLimits> {
    const limits = await readJSON<ExternalPaymentLimits>(NSkey.contractState(cid, POLICY.limits));
    if (!limits) {
        throw new Error('External payment contract not initialized');
    }
    return limits;
}

async function getSale(cid: string, saleId: unknown): Promise<SaleRecord> {
    if (typeof saleId !== 'string' || saleId.length === 0) {
        throw new Error('saleId is required');
    }
    const sale = await readJSON<SaleRecord>(NSkey.contractState(cid, CELL.sale(saleId)));
    if (!sale) {
        throw new Error(`Sale ${saleId} not found`);
    }
    return sale;
}

async function adjustLocked(ops: BatchOp[], cid: string, delta: string, sign: 'add' | 'subtract'): Promise<void> {
    const current = (await readText(NSkey.contractState(cid, CELL.locked))) ?? '0';
    const next = sign === 'add' ? await math.add(current, delta) : await math.subtract(current, delta);
    if ((await math.compare(next, '0')) < 0) {
        throw new Error(`Locked total would go negative: ${current} - ${delta}`);
    }
    await putText(ops, NSkey.contractState(cid, CELL.locked), next);
}

// ============================================================================
// HELPERS: authorization
// ============================================================================

function requireSeller(tx: Transaction, sale: SaleRecord): void {
    if (tx.from !== sale.seller) {
        throw new Error(`Only the seller ${sale.seller} may act on sale ${sale.saleId}`);
    }
}

/** The seller's address must carry an active identity attestation by the Foundation */
async function requireSellerIdentity(seller: string): Promise<void> {
    const identity = await readJSON<IdentityRecord>(NSkey.identity(seller));
    if (!identity || identity.status !== 'active') {
        throw new Error(`Seller ${seller} has no active identity attestation; only identified holders may sell`);
    }
}

// ============================================================================
// HELPERS: validation
// ============================================================================

function isHex(value: unknown, length?: number): boolean {
    return typeof value === 'string' && /^[0-9a-fA-F]+$/.test(value) && (length === undefined || value.length === length);
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isSats(value: unknown): value is number {
    return isNonNegativeInteger(value) && value <= MAX_SATS;
}

/**
 * The seller's public business contact, required: 1 to 200 ASCII printable characters (0x20 to 0x7E), no line
 * break, no control character, no other script, so an email address or a URL and nothing that can hide a
 * look-alike. The contract does not check the format of an address or a URL; it is the seller's statement. A
 * chain cannot forget, so the wallet warns that this is for a public business contact only.
 */
function validateContact(value: unknown): string {
    if (typeof value !== 'string' || !/^[\x20-\x7E]{1,200}$/.test(value)) {
        throw new Error('contact is required: 1 to 200 ASCII printable characters, no line break or control character');
    }
    return value;
}

/** A positive decimal string with at most 8 decimals: an SBRIT amount, or the seller's stated USD price of one SBRIT */
function isAmount(value: unknown): value is string {
    return typeof value === 'string' && /^(0|[1-9]\d*)(\.\d{1,8})?$/.test(value) && value !== '0' && !/^0\.0+$/.test(value);
}

function validateLimits(limits: unknown): ExternalPaymentLimits {
    if (!limits || typeof limits !== 'object') {
        throw new Error('limits is required');
    }
    const l = limits as ExternalPaymentLimits;
    if (!BITCOIN_NETWORKS.includes(l.bitcoinNetwork)) {
        throw new Error(`bitcoinNetwork must be one of ${BITCOIN_NETWORKS.join(', ')}`);
    }
    for (const field of ['minPayWindowMs', 'maxPayWindowMs', 'maxAcceptWindowMs', 'slackMs', 'confirmations'] as const) {
        if (!isPositiveInteger(l[field])) {
            throw new Error(`limits.${field} must be a positive integer`);
        }
    }
    if (l.minPayWindowMs > l.maxPayWindowMs) {
        throw new Error('limits.minPayWindowMs must not exceed limits.maxPayWindowMs');
    }
    if (l.slackMs < MIN_SLACK_MS) {
        throw new Error(`limits.slackMs must be at least ${MIN_SLACK_MS}, the node's timestamp tolerance`);
    }
    return {
        bitcoinNetwork: l.bitcoinNetwork,
        minPayWindowMs: l.minPayWindowMs,
        maxPayWindowMs: l.maxPayWindowMs,
        maxAcceptWindowMs: l.maxAcceptWindowMs,
        slackMs: l.slackMs,
        confirmations: l.confirmations
    };
}

function validateObservation(observation: unknown, confirmations: number): ExternalPaymentObservation {
    if (!observation || typeof observation !== 'object') {
        throw new Error('observation is required');
    }
    const o = observation as ExternalPaymentObservation;
    if (o.chain !== 'bitcoin') {
        throw new Error(`Unsupported chain: ${String(o.chain)}`);
    }
    if (typeof o.address !== 'string' || o.address.length === 0) {
        throw new Error('observation.address is required');
    }
    if (!isNonNegativeInteger(o.tipHeight)) {
        throw new Error('observation.tipHeight must be a non-negative integer');
    }
    if (!Array.isArray(o.outputs)) {
        throw new Error('observation.outputs must be an array');
    }
    const seen = new Set<string>();
    let total = 0;
    for (const out of o.outputs) {
        if (!out || !isHex(out.txid, 64) || !isNonNegativeInteger(out.vout) || !isSats(out.sats) || out.sats === 0 || !isNonNegativeInteger(out.blockHeight) || !isNonNegativeInteger(out.confirmations)) {
            throw new Error('observation.outputs entries need txid (64 hex), vout, sats, blockHeight and confirmations');
        }
        const key = `${out.txid.toLowerCase()}:${out.vout}`;
        if (seen.has(key)) {
            throw new Error(`Duplicate output ${key} in observation`);
        }
        seen.add(key);
        if (out.confirmations >= confirmations) {
            total += out.sats;
        }
    }
    if (!isSats(o.totalSats) || o.totalSats !== total) {
        throw new Error(`observation.totalSats ${String(o.totalSats)} does not equal the confirmed outputs ${total}`);
    }
    return {
        chain: 'bitcoin',
        address: o.address,
        tipHeight: o.tipHeight,
        outputs: o.outputs.map((out: ExternalPaymentOutput) => ({ txid: out.txid.toLowerCase(), vout: out.vout, sats: out.sats, blockHeight: out.blockHeight, confirmations: out.confirmations })),
        totalSats: o.totalSats
    };
}

// ============================================================================
// HELPERS: value
// ============================================================================

async function credit(address: string, amount: string): Promise<BalanceChange> {
    const oldBalance = await account.getBalance(address, AssetId.SBRIT);
    return { address, asset: AssetId.SBRIT, oldBalance, change: 'credit', amount, newBalance: await math.add(oldBalance, amount) };
}

async function debit(address: string, amount: string): Promise<BalanceChange> {
    const oldBalance = await account.getBalance(address, AssetId.SBRIT);
    if ((await math.compare(oldBalance, amount)) < 0) {
        throw new Error(`Insufficient balance: ${address} holds ${oldBalance} SBRIT, ${amount} needed`);
    }
    return { address, asset: AssetId.SBRIT, oldBalance, change: 'debit', amount, newBalance: await math.subtract(oldBalance, amount) };
}

function utf8ToHex(text: string): string {
    return Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function acceptancePreimage(chainId: number, cid: string, acceptance: SaleAcceptance): string {
    return `${ACCEPTANCE_PREFIX}|${chainId}|${cid}|${acceptance.saleId}|${acceptance.buyerAddress}|${acceptance.buyerPublicKey}|${acceptance.btcRefundAddress}`;
}

// ============================================================================
// HELPERS: lookups and records
// ============================================================================

function paymentLookupId(saleId: string): string {
    return `${saleId}:payment`;
}

async function writePaymentLookup(ops: BatchOp[], cid: string, sale: SaleRecord): Promise<void> {
    const request: LookupRequest = {
        id: paymentLookupId(sale.saleId),
        type: 'btc-address',
        origin: LOOKUP_ORIGIN,
        params: { address: sale.payment.address, expectedSats: sale.payment.expectedSats, confirmations: sale.payment.confirmations, deadline: (sale.acceptedAt ?? 0) + sale.payWindowMs + sale.limits.slackMs },
        callback: { method: 'settle', params: { saleId: sale.saleId } }
    };
    await putJSON(ops, NSkey.lookupRequest(cid, request.id), request);
}

/** Closes the sale record: result, time, open index, locked total */
async function closeSale(ops: BatchOp[], cid: string, sale: SaleRecord, state: SaleRecord['state'], result: SaleRecord['result'], now: number): Promise<void> {
    sale.state = state;
    sale.result = result;
    sale.closedAt = now;
    del(ops, NSkey.contractState(cid, CELL.open(sale.seller, sale.saleId)));
    await adjustLocked(ops, cid, sale.amount, 'subtract');
}

async function writeSale(ops: BatchOp[], cid: string, sale: SaleRecord): Promise<void> {
    await putJSON(ops, NSkey.contractState(cid, CELL.sale(sale.saleId)), sale);
}

function ok(ops: BatchOp[], balanceChanges: BalanceChange[], result: unknown): ContractMethodResult {
    return { success: true, ops, balanceChanges, result };
}

function fail(err: unknown): ContractMethodResult {
    return { success: false, ops: [], balanceChanges: [], result: {}, error: (err as Error).message };
}

// ============================================================================
// GOVERNANCE METHODS
// ============================================================================

/**
 * Initialize the policy (one-time only), signed by the ACTIVE Accountable Node.
 * params: { limits: ExternalPaymentLimits }
 */
export async function initialize(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        await verifyANSignature(tx);
        if (await storage.get(NSkey.contractState(cid, POLICY.limits))) {
            throw new Error('External payment contract already initialized - use setPolicy to modify the policy');
        }
        if (!params || typeof params !== 'object') {
            throw new Error('Missing initialization parameters');
        }
        const limits = validateLimits(params.limits);

        const ops: BatchOp[] = [];
        await putJSON(ops, NSkey.contractState(cid, POLICY.limits), limits);
        await putText(ops, NSkey.contractState(cid, POLICY.paused), '0');
        await putText(ops, NSkey.contractState(cid, CELL.locked), '0');
        return ok(ops, [], {});
    } catch (err) {
        return fail(err);
    }
}

/**
 * Change the policy. Signed by the ACTIVE Accountable Node. Open sales keep the limits they were created under.
 * params: { limits?: ExternalPaymentLimits, paused?: boolean }
 */
export async function setPolicy(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        await verifyANSignature(tx);
        await getLimits(cid);
        if (!params || typeof params !== 'object') {
            throw new Error('Missing policy parameters');
        }
        const ops: BatchOp[] = [];
        let changed = 0;
        if (params.limits !== undefined) {
            await putJSON(ops, NSkey.contractState(cid, POLICY.limits), validateLimits(params.limits));
            changed += 1;
        }
        if (params.paused !== undefined) {
            if (typeof params.paused !== 'boolean') {
                throw new Error('paused must be a boolean');
            }
            await putText(ops, NSkey.contractState(cid, POLICY.paused), params.paused ? '1' : '0');
            changed += 1;
        }
        if (changed === 0) {
            throw new Error('setPolicy changes nothing: give limits or paused');
        }
        return ok(ops, [], { changed });
    } catch (err) {
        return fail(err);
    }
}

// ============================================================================
// SELLER METHODS
// ============================================================================

/**
 * Lock N SBRIT in an offer.
 * params: { amount: string, expectedSats: number, btcAddress: string, acceptWindowMs: number, payWindowMs: number, contact: string, usdPriceOfSbrit: string }
 * usdPriceOfSbrit is the seller's stated USD price of one SBRIT at the time of the offer; information only, the
 * contract checks its format and nothing else.
 */
export async function createOffer(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        const call = tx as ContractCallTransaction;
        const limits = await getLimits(cid);
        if ((await readText(NSkey.contractState(cid, POLICY.paused))) === '1') {
            throw new Error('New offers are paused');
        }
        await requireSellerIdentity(tx.from);
        if (!params || typeof params !== 'object') {
            throw new Error('Missing offer parameters');
        }
        const { amount, expectedSats, acceptWindowMs, payWindowMs, usdPriceOfSbrit } = params;
        const btcAddress = typeof params.btcAddress === 'string' ? canonicalBitcoinAddress(params.btcAddress, limits.bitcoinNetwork) : params.btcAddress;
        const contact = validateContact(params.contact);
        if (!isAmount(amount)) {
            throw new Error('amount must be a positive SBRIT amount with at most 8 decimals');
        }
        if (!isAmount(usdPriceOfSbrit)) {
            throw new Error('usdPriceOfSbrit is required: a positive USD decimal string with at most 8 decimals');
        }
        if (!isSats(expectedSats) || expectedSats === 0) {
            throw new Error('expectedSats must be a positive integer number of satoshi');
        }
        if (!isPositiveInteger(acceptWindowMs) || acceptWindowMs > limits.maxAcceptWindowMs) {
            throw new Error(`acceptWindowMs must be an integer between 1 and ${limits.maxAcceptWindowMs}`);
        }
        if (!isPositiveInteger(payWindowMs) || payWindowMs < limits.minPayWindowMs || payWindowMs > limits.maxPayWindowMs) {
            throw new Error(`payWindowMs must be an integer between ${limits.minPayWindowMs} and ${limits.maxPayWindowMs}`);
        }
        if (typeof btcAddress !== 'string' || !(await addressService.isBitcoinAddress(btcAddress, limits.bitcoinNetwork))) {
            throw new Error(`btcAddress is not a well-formed Bitcoin ${limits.bitcoinNetwork} address: ${String(btcAddress)}`);
        }
        if (await readText(NSkey.contractState(cid, CELL.btcAddress(btcAddress)))) {
            throw new Error(`Bitcoin address ${btcAddress} was already used by a sale; every sale needs a fresh address`);
        }

        const now = nowFromTx(tx);
        const saleId = await crypto.hash(`${call.chainId}:${cid}:${tx.from}:${call.sequence}`);
        if (await storage.get(NSkey.contractState(cid, CELL.sale(saleId)))) {
            throw new Error(`Sale ${saleId} already exists`);
        }
        const balanceChanges = [await debit(tx.from, amount), await credit(cid, amount)];
        const sale: SaleRecord = {
            saleId,
            state: 'OPEN',
            seller: tx.from,
            amount,
            usdPriceOfSbrit,
            payment: { chain: 'bitcoin', address: btcAddress, expectedSats, confirmations: limits.confirmations },
            acceptWindowMs,
            payWindowMs,
            limits,
            createdAt: now,
            acceptedAt: null,
            contact,
            buyer: null,
            received: null,
            result: null,
            closedAt: null
        };
        const ops: BatchOp[] = [];
        await writeSale(ops, cid, sale);
        await putText(ops, NSkey.contractState(cid, CELL.btcAddress(btcAddress)), saleId);
        await putText(ops, NSkey.contractState(cid, CELL.open(tx.from, saleId)), '1');
        await adjustLocked(ops, cid, amount, 'add');
        return ok(ops, balanceChanges, { saleId });
    } catch (err) {
        return fail(err);
    }
}

/** Take back an offer nobody has accepted. params: { saleId } */
export async function withdrawOffer(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        const sale = await getSale(cid, params?.saleId);
        requireSeller(tx, sale);
        if (sale.state !== 'OPEN') {
            throw new Error(`Sale ${sale.saleId} is ${sale.state}, only an OPEN offer can be withdrawn`);
        }
        const balanceChanges = [await debit(cid, sale.amount), await credit(sale.seller, sale.amount)];
        const ops: BatchOp[] = [];
        await closeSale(ops, cid, sale, 'WITHDRAWN', 'withdrawn', nowFromTx(tx));
        await writeSale(ops, cid, sale);
        return ok(ops, balanceChanges, { saleId: sale.saleId });
    } catch (err) {
        return fail(err);
    }
}

/**
 * The seller submits the buyer's signed acceptance. Nothing moves. The SBRIT will go to the address of the
 * buyer's key and nowhere else.
 * params: { saleId, acceptance: { saleId, buyerAddress, buyerPublicKey, btcRefundAddress }, signature: the buyer's signature envelope }
 * buyerPublicKey is the buyer's public key string; it must be the string of the key the envelope carries.
 */
export async function accept(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        const call = tx as ContractCallTransaction;
        const sale = await getSale(cid, params?.saleId);
        requireSeller(tx, sale);
        if (sale.state !== 'OPEN') {
            throw new Error(`Sale ${sale.saleId} is ${sale.state}, only an OPEN offer can be accepted`);
        }
        const now = nowFromTx(tx);
        if (now > sale.createdAt + sale.acceptWindowMs + sale.limits.slackMs) {
            throw new Error(`The acceptance window of sale ${sale.saleId} has passed`);
        }
        const acceptance = params.acceptance as SaleAcceptance;
        if (!acceptance || typeof acceptance !== 'object') {
            throw new Error('acceptance is required');
        }
        if (acceptance.saleId !== sale.saleId) {
            throw new Error(`The acceptance is for sale ${String(acceptance.saleId)}, not ${sale.saleId}`);
        }
        // The buyer's key is the one the envelope carries; the statement names it by its key string
        const envelope = params.signature as TransactionSignature;
        if (!envelope || typeof envelope !== 'object' || !Array.isArray(envelope.publickey) || !Array.isArray(envelope.signature)) {
            throw new Error('signature must be the signature envelope of the buyer');
        }
        const buyerKey: SignerPublicKey = { keysource: envelope.keysource, publickey: envelope.publickey, scheme: envelope.scheme };
        if (!(await crypto.isPublicKey(buyerKey)) || (await crypto.publicKeyString(buyerKey)) !== acceptance.buyerPublicKey) {
            throw new Error('acceptance.buyerPublicKey must be the public key string of the key that signed the acceptance');
        }
        if (typeof acceptance.buyerAddress !== 'string' || !(await addressService.ownsAddress(acceptance.buyerAddress, buyerKey))) {
            throw new Error(`acceptance.buyerAddress ${String(acceptance.buyerAddress)} is not the address of the buyer public key`);
        }
        if (acceptance.buyerAddress === sale.seller) {
            throw new Error('The buyer cannot be the seller');
        }
        if (typeof acceptance.btcRefundAddress !== 'string' || !(await addressService.isBitcoinAddress(acceptance.btcRefundAddress, sale.limits.bitcoinNetwork))) {
            throw new Error(`acceptance.btcRefundAddress is not a well-formed Bitcoin ${sale.limits.bitcoinNetwork} address`);
        }
        const preimage = utf8ToHex(acceptancePreimage(call.chainId, cid, acceptance));
        if (!(await crypto.verify(preimage, envelope.signature, buyerKey))) {
            throw new Error('The acceptance signature does not verify with the buyer public key');
        }

        sale.state = 'ACCEPTED';
        sale.acceptedAt = now;
        // The signature was verified over the string the buyer signed; the record keeps the one canonical spelling
        sale.buyer = { address: acceptance.buyerAddress, publicKey: buyerKey, btcRefundAddress: canonicalBitcoinAddress(acceptance.btcRefundAddress, sale.limits.bitcoinNetwork) };
        const ops: BatchOp[] = [];
        await writeSale(ops, cid, sale);
        await writePaymentLookup(ops, cid, sale);
        return ok(ops, [], { saleId: sale.saleId, acceptedAt: now });
    } catch (err) {
        return fail(err);
    }
}

// ============================================================================
// ACCOUNTABLE NODE METHOD
// ============================================================================

/**
 * The Accountable Node's observation of the payment address; the only way an accepted sale closes.
 * Full amount at the required confirmations, at any time: N to the buyer, RELEASED. Below the full amount, only
 * after the payment window plus slack: N back to the seller, CANCELLED. Either way the whole observation is
 * recorded in the sale; for a cancelled sale it is the evidence for an off-chain refund.
 * params: { saleId, observation: { chain, address, tipHeight, outputs, totalSats } }
 */
export async function settle(tx: Transaction, params: any, cid: string): Promise<ContractMethodResult> {
    try {
        await verifyANSignature(tx);
        const settledBy = tx.from;
        const sale = await getSale(cid, params?.saleId);
        if (sale.state !== 'ACCEPTED' || !sale.buyer || sale.acceptedAt === null) {
            throw new Error(`Sale ${sale.saleId} is ${sale.state}, nothing to settle`);
        }
        const observation = validateObservation(params.observation, sale.payment.confirmations);
        if (observation.address !== sale.payment.address) {
            throw new Error(`Observation is of ${observation.address}, the sale's payment address is ${sale.payment.address}`);
        }
        const now = nowFromTx(tx);
        const ops: BatchOp[] = [];
        sale.received = { observation, settledBy };
        del(ops, NSkey.lookupRequest(cid, paymentLookupId(sale.saleId)));

        if (observation.totalSats >= sale.payment.expectedSats) {
            const balanceChanges = [await debit(cid, sale.amount), await credit(sale.buyer.address, sale.amount)];
            await closeSale(ops, cid, sale, 'RELEASED', 'released', now);
            await writeSale(ops, cid, sale);
            return ok(ops, balanceChanges, { saleId: sale.saleId, outcome: 'released' });
        }
        if (now < sale.acceptedAt + sale.payWindowMs + sale.limits.slackMs) {
            throw new Error(`The payment window of sale ${sale.saleId} is still open; only a full payment settles before it closes`);
        }
        const balanceChanges = [await debit(cid, sale.amount), await credit(sale.seller, sale.amount)];
        await closeSale(ops, cid, sale, 'CANCELLED', 'cancelled', now);
        await writeSale(ops, cid, sale);
        return ok(ops, balanceChanges, { saleId: sale.saleId, outcome: 'cancelled', receivedSats: observation.totalSats });
    } catch (err) {
        return fail(err);
    }
}
