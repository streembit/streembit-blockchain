// tests/unit/node/smart-contracts/external_payment.test.ts
// Verifies external_payment_v1: every transition and every refusal of the sale lifecycle, the Accountable Node's
// single signature on initialize, setPolicy and settle, the buyer's signed acceptance and the strict buyer address
// rule, the Accountable Node's settle as the only way an accepted sale closes, the observation recorded as the
// evidence, the lookup request cells and the slack on each deadline.
// The contract methods are called directly; the ops and balance changes they return are applied to an
// in-memory store the way the engine applies them.

import { describe, it, expect, beforeAll, afterAll } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
import * as Store from '../../../../node/src/storage/index';
import { initializeContractServiceHandlers } from '../../../../node/src/core/contract/ContractEngine';
import { dec } from '../../../../node/src/common/services/decimal';
import * as contract from '../../../../node/smart-contracts/sbritsell/external_payment_v1';
import { attestIdentity, revokeIdentity } from '../../../../node/smart-contracts/governance/governance_v1';
import { NSkey, TxType, AssetId, ContractFiles, SCHEME_ED25519_MLDSA65, CHAIN_ID } from 'streembit-bc-types';
import type { Transaction, BatchOp, BalanceChange, ContractMethodResult, SaleRecord, LookupRequest, ExternalPaymentLimits, ExternalPaymentObservation, ExternalPaymentOutput, TxSignParam, SignerPublicKey, TransactionSignature } from 'streembit-bc-types';
import { createKeyPair, createUserAddress, createContractAddress, encodeDeterministic, decodeDeterministic, decodeDeterministicJSON, buildContractCallTx, signTransaction, base58checkEncode, signSaleAcceptance, verifySaleAcceptance, resolveTransaction } from 'streembit-bc-sdk';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const LIMITS: ExternalPaymentLimits = {
    bitcoinNetwork: 'testnet',
    minPayWindowMs: 3 * HOUR,
    maxPayWindowMs: DAY,
    maxAcceptWindowMs: 7 * DAY,
    slackMs: 2 * HOUR,
    confirmations: 3
};

interface Key { pair: TxSignParam; publicKey: SignerPublicKey; address: string }

function key(): Key {
    const pair = createKeyPair(SCHEME_ED25519_MLDSA65);
    const publicKey: SignerPublicKey = { keysource: pair.keysource, publickey: pair.publickey, scheme: pair.scheme };
    return { pair, publicKey, address: createUserAddress(publicKey) };
}

const deployer = key();
const accountableNode = key();
const applicant = key();
const seller = key();
const otherSeller = key();
const buyer = key();
const CID = createContractAddress(ContractFiles.EXTERNAL_PAYMENT, deployer.publicKey);
const GOVERNANCE = createContractAddress(ContractFiles.GOVERNANCE, deployer.publicKey);
const RECORD_HASH = 'ab'.repeat(32);

/** A distinct well-formed testnet legacy address per index (testnet P2PKH version byte) */
function btcAddress(index: number): string {
    const payload = new Uint8Array(20);
    payload[0] = index & 0xff;
    payload[1] = (index >> 8) & 0xff;
    payload[19] = 0x42;
    return base58checkEncode(0x6f, payload);
}

let btcIndex = 0;
function freshBtcAddress(): string {
    btcIndex += 1;
    return btcAddress(btcIndex);
}

let txidCounter = 0;
function output(sats: number, confirmations = 3, blockHeight = 800_000): ExternalPaymentOutput {
    txidCounter += 1;
    return { txid: txidCounter.toString(16).padStart(64, '0'), vout: 0, sats, blockHeight, confirmations };
}

function observation(address: string, outputs: ExternalPaymentOutput[], confirmations = LIMITS.confirmations): ExternalPaymentObservation {
    const totalSats = outputs.filter(o => o.confirmations >= confirmations).reduce((sum, o) => sum + o.sats, 0);
    return { chain: 'bitcoin', address, tipHeight: 800_010, outputs, totalSats };
}

// ---------------------------------------------------------------------------
// Store helpers: the engine's job in a unit test
// ---------------------------------------------------------------------------

async function putJSON(keyName: string, value: unknown): Promise<void> {
    await Store.put(keyName, encodeDeterministic(JSON.stringify(value)));
}

async function putText(keyName: string, value: string): Promise<void> {
    await Store.put(keyName, encodeDeterministic(value));
}

async function readJSON<T>(keyName: string): Promise<T | null> {
    const raw = await Store.get(keyName);
    return raw ? decodeDeterministicJSON<T>(raw) : null;
}

async function readText(keyName: string): Promise<string | null> {
    const raw = await Store.get(keyName);
    return raw ? decodeDeterministic(raw) : null;
}

async function balance(address: string): Promise<string> {
    return (await readText(NSkey.accountBalance(address, AssetId.SBRIT))) ?? '0';
}

async function setBalance(address: string, amount: string): Promise<void> {
    await putText(NSkey.accountBalance(address, AssetId.SBRIT), amount);
}

/** Applies a successful result as the engine would: balance changes checked against the store, then the ops */
async function apply(result: ContractMethodResult): Promise<ContractMethodResult> {
    if (!result.success) {
        throw new Error(`Contract call failed: ${result.error}`);
    }
    const seen = new Set<string>();
    for (const change of result.balanceChanges as BalanceChange[]) {
        if (seen.has(change.address)) {
            throw new Error(`Duplicate balance change for ${change.address}`);
        }
        seen.add(change.address);
        const current = await balance(change.address);
        if (!dec(current).eq(change.oldBalance)) {
            throw new Error(`Balance mismatch for ${change.address}: store ${current}, change says ${change.oldBalance}`);
        }
        const keyName = NSkey.accountBalance(change.address, AssetId.SBRIT);
        if (Number(change.newBalance) === 0) {
            await Store.del(keyName);
        } else {
            await Store.put(keyName, encodeDeterministic(change.newBalance));
        }
    }
    if (result.ops.length > 0) {
        await Store.batch(result.ops as BatchOp[]);
    }
    return result;
}

async function refused(result: ContractMethodResult, fragment: string): Promise<void> {
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(fragment);
}

function cell(name: string): string {
    return NSkey.contractState(CID, name);
}

async function readSale(saleId: string): Promise<SaleRecord> {
    const sale = await readJSON<SaleRecord>(cell(`external-payments/sale/${saleId}`));
    if (!sale) {
        throw new Error(`Sale ${saleId} missing`);
    }
    return sale;
}

async function readLookup(id: string): Promise<LookupRequest | null> {
    return readJSON<LookupRequest>(NSkey.lookupRequest(CID, id));
}

// ---------------------------------------------------------------------------
// Transaction helpers
// ---------------------------------------------------------------------------

let sequence = 0;

/** A seller's call: the engine has already checked its signature, the contract reads from, timestamp, sequence */
function sellerTx(from: Key, timestamp: number): Transaction {
    sequence += 1;
    return { type: TxType.CONTRACT_CALL, chainId: CHAIN_ID.DEVNET_1, version: 1, from: from.address, to: CID, amount: '0', asset: AssetId.SBRIT, sequence, timestamp, salt: 'a1b2c3d4e5f60718a1b2c3d4e5f60718', signature: [] } as unknown as Transaction;
}

/** A call the contract verifies itself: signed with the given keys, from the first key's address, as a contract receives it: the resolved copy */
async function signedTx(signers: Key[], method: string, data: Record<string, unknown>, timestamp: number, to: string = CID): Promise<Transaction> {
    sequence += 1;
    const tx = buildContractCallTx({ from: signers[0].address, to, method, data, codeHash: 'ab'.repeat(32), sandboxHash: 'cd'.repeat(32), sequence, timestamp });
    const { transaction, detached } = await signTransaction(tx, signers.map(s => s.pair));
    return resolveTransaction(transaction, detached);
}

/** An Accountable Node attests a selling address through the governance contract */
async function attest(who: Key, kind: string, reference: string, signers: Key[] = [accountableNode]): Promise<ContractMethodResult> {
    const data = { address: who.address, kind, reference, recordHash: RECORD_HASH };
    return attestIdentity(await signedTx(signers, 'attestIdentity', data, T0, GOVERNANCE), data, GOVERNANCE);
}

async function revoke(who: Key, signers: Key[] = [accountableNode]): Promise<ContractMethodResult> {
    const data = { address: who.address };
    return revokeIdentity(await signedTx(signers, 'revokeIdentity', data, T0 + 5000, GOVERNANCE), data, GOVERNANCE);
}

/**
 * The buyer's acceptance as the wallets make it: the SDK's signSaleAcceptance builds the canonical string and signs
 * it, deriving the credited address from the key. The contract's accept takes the fields and the signature apart.
 */
async function acceptanceFor(saleId: string, who: Key, refund: string): Promise<{ acceptance: Record<string, string>; signature: TransactionSignature }> {
    const signed = await signSaleAcceptance({ cid: CID, saleId, btcRefundAddress: refund }, who.pair);
    expect(signed.buyerAddress).toBe(who.address);
    expect(verifySaleAcceptance(signed)).toBe(true);
    const { signature, buyerAddress, buyerPublicKey, btcRefundAddress } = signed;
    return { acceptance: { saleId, buyerAddress, buyerPublicKey, btcRefundAddress }, signature };
}

async function createOffer(from: Key, overrides: Record<string, unknown> = {}, timestamp = T0): Promise<{ saleId: string; address: string }> {
    const address = (overrides.btcAddress as string) ?? freshBtcAddress();
    const result = await apply(await contract.createOffer(sellerTx(from, timestamp), { amount: '100', expectedSats: 1_000_000, btcAddress: address, acceptWindowMs: DAY, payWindowMs: 3 * HOUR, contact: 'sales@example.com', usdPriceOfSbrit: '0.00001', ...overrides }, CID));
    return { saleId: result.result.saleId as string, address };
}

async function acceptedSale(from: Key = seller, timestamp = T0): Promise<{ saleId: string; address: string; refund: string }> {
    const { saleId, address } = await createOffer(from, {}, timestamp);
    const refund = freshBtcAddress();
    const signed = await acceptanceFor(saleId, buyer, refund);
    await apply(await contract.accept(sellerTx(from, timestamp + 1000), { saleId, ...signed }, CID));
    return { saleId, address, refund };
}

const AFTER_WINDOW = T0 + 1000 + 3 * HOUR + LIMITS.slackMs + 1;

/** initialize signed with the given keys, from the first key's address */
async function initializeAs(signers: Key[], limits: unknown): Promise<ContractMethodResult> {
    return contract.initialize(await signedTx(signers, 'initialize', { limits }, T0), { limits }, CID);
}

async function settleAs(who: Key, saleId: string, obs: ExternalPaymentObservation, timestamp: number): Promise<ContractMethodResult> {
    return contract.settle(await signedTx([who], 'settle', { saleId, observation: obs }, timestamp), { saleId, observation: obs }, CID);
}

// ---------------------------------------------------------------------------

describe('external_payment_v1', () => {
    beforeAll(async () => {
        setupTests('external-payment');
        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);
        initializeContractServiceHandlers();

        // The Accountable Node registry: one ACTIVE node on the list, registered from its identity address, and
        // an applicant whose record exists but who is not on the list
        await putJSON(NSkey.accountableNodeList(), ['node1']);
        await putJSON(NSkey.accountableNodeData('node1'), { nodeId: 'node1', status: 'active', publicKeys: [accountableNode.publicKey], deposit: { depositFrom: accountableNode.address } });
        await putJSON(NSkey.accountableNodeData('node2'), { nodeId: 'node2', status: 'application_pending', publicKeys: [applicant.publicKey], deposit: { depositFrom: applicant.address } });
        await setBalance(seller.address, '100000');
        await setBalance(otherSeller.address, '1000');
    });

    afterAll(() => {
        cleanupTestEnvironment('external-payment');
    });

    describe('initialize and setPolicy', () => {
        it('refuses a sale before the policy exists', async () => {
            await refused(await contract.createOffer(sellerTx(seller, T0), { amount: '100', expectedSats: 1, btcAddress: freshBtcAddress(), acceptWindowMs: DAY, payWindowMs: 3 * HOUR }, CID), 'not initialized');
        });

        it('refuses bad limits and a signer that is not the ACTIVE Accountable Node', async () => {
            await refused(await initializeAs([accountableNode], { ...LIMITS, confirmations: 0 }), 'confirmations');
            await refused(await initializeAs([accountableNode], { ...LIMITS, minPayWindowMs: 2 * DAY }), 'minPayWindowMs');
            await refused(await initializeAs([accountableNode], { ...LIMITS, bitcoinNetwork: 'litecoin' }), 'bitcoinNetwork');
            await refused(await initializeAs([accountableNode], { ...LIMITS, slackMs: HOUR - 1 }), 'slackMs must be at least');
            await refused(await initializeAs([seller], LIMITS), 'is not an Accountable Node');
            await refused(await initializeAs([applicant], LIMITS), 'is not an Accountable Node');
            await refused(await initializeAs([accountableNode, seller], LIMITS), 'exactly one signature');
        });

        it('writes the policy once', async () => {
            await apply(await initializeAs([accountableNode], LIMITS));
            expect(await readJSON<ExternalPaymentLimits>(cell('policy/limits'))).toEqual(LIMITS);
            expect(await readText(cell('policy/paused'))).toBe('0');
            expect(await readText(cell('external-payments/locked/SBRIT'))).toBe('0');
            await refused(await initializeAs([accountableNode], LIMITS), 'already initialized');
        });

        it('setPolicy needs the Accountable Node signature and changes only what it is given', async () => {
            await refused(await contract.setPolicy(await signedTx([seller], 'setPolicy', { paused: true }, T0), { paused: true }, CID), 'is not an Accountable Node');
            await refused(await contract.setPolicy(await signedTx([accountableNode, seller], 'setPolicy', { paused: true }, T0), { paused: true }, CID), 'exactly one signature');
            await apply(await contract.setPolicy(await signedTx([accountableNode], 'setPolicy', { paused: true }, T0), { paused: true }, CID));
            expect(await readText(cell('policy/paused'))).toBe('1');
            await refused(await contract.createOffer(sellerTx(seller, T0), { amount: '100', expectedSats: 1, btcAddress: freshBtcAddress(), acceptWindowMs: DAY, payWindowMs: 3 * HOUR }, CID), 'paused');
            await apply(await contract.setPolicy(await signedTx([accountableNode], 'setPolicy', { paused: false }, T0), { paused: false }, CID));
            expect(await readJSON<ExternalPaymentLimits>(cell('policy/limits'))).toEqual(LIMITS);
        });
    });

    describe('seller identity', () => {
        const offer = { amount: '10', expectedSats: 1000, acceptWindowMs: DAY, payWindowMs: 3 * HOUR };

        it('refuses a seller without an identity attestation', async () => {
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...offer, btcAddress: freshBtcAddress() }, CID), 'no active identity attestation');
        });

        it('an Accountable Node attests a selling address through the governance contract', async () => {
            await refused(await attest(seller, 'wallet', 'wallet1', [seller]), 'is not an Accountable Node');
            await refused(await attest(seller, 'wallet', 'wallet1', [applicant]), 'is not an Accountable Node');
            await refused(await attest(seller, 'wallet', 'wallet1', [accountableNode, seller]), 'exactly one signature');
            await refused(await attest(seller, 'validator', 'validator1'), 'kind must be one of');
            await refused(await attest(seller, 'person', 'wallet1'), 'kind must be one of');
            await refused(await attestIdentity(await signedTx([accountableNode], 'attestIdentity', {}, T0, GOVERNANCE), { address: seller.address, kind: 'wallet', reference: 'wallet1', recordHash: 'zz' }, GOVERNANCE), 'recordHash');
            await refused(await attestIdentity(await signedTx([accountableNode], 'attestIdentity', {}, T0, GOVERNANCE), { address: 'not-an-address', kind: 'wallet', reference: 'wallet1', recordHash: RECORD_HASH }, GOVERNANCE), 'not a valid SBRIT address');
            await apply(await attest(seller, 'wallet', 'wallet1'));
            await apply(await attest(otherSeller, 'accountable-node', 'node1'));
            expect(await readJSON(NSkey.identity(seller.address))).toEqual({
                address: seller.address, kind: 'wallet', reference: 'wallet1', recordHash: RECORD_HASH,
                attestedBy: [accountableNode.publicKey], attestedAt: T0, status: 'active', revokedAt: null
            });
            const { saleId } = await createOffer(seller, offer);
            expect((await readSale(saleId)).state).toBe('OPEN');
        });

        it('a revoked attestation stops new offers until the address is attested again', async () => {
            await refused(await revoke(buyer), 'No identity attestation');
            await apply(await revoke(otherSeller));
            const record = await readJSON<{ status: string; revokedAt: number }>(NSkey.identity(otherSeller.address));
            expect(record!.status).toBe('revoked');
            expect(record!.revokedAt).toBe(T0 + 5000);
            await refused(await revoke(otherSeller), 'already revoked');
            await refused(await contract.createOffer(sellerTx(otherSeller, T0), { ...offer, btcAddress: freshBtcAddress() }, CID), 'no active identity attestation');
            await apply(await attest(otherSeller, 'accountable-node', 'node1'));
            expect((await readJSON<{ status: string }>(NSkey.identity(otherSeller.address)))!.status).toBe('active');
            const { saleId } = await createOffer(otherSeller, offer);
            await apply(await contract.withdrawOffer(sellerTx(otherSeller, T0), { saleId }, CID));
        });

        it('the requirement cannot be switched off', async () => {
            await refused(await contract.setPolicy(await signedTx([accountableNode], 'setPolicy', { requireSellerIdentity: false }, T0), { requireSellerIdentity: false }, CID), 'changes nothing');
        });
    });

    describe('createOffer and withdrawOffer', () => {
        it('locks N, indexes the address and the open sale', async () => {
            const sellerBefore = await balance(seller.address);
            const contractBefore = await balance(CID);
            const lockedBefore = (await readText(cell('external-payments/locked/SBRIT'))) ?? '0';
            const { saleId, address } = await createOffer(seller);
            const sale = await readSale(saleId);
            expect(sale.state).toBe('OPEN');
            expect(sale.seller).toBe(seller.address);
            expect(sale.amount).toBe('100');
            expect(sale.usdPriceOfSbrit).toBe('0.00001');
            expect(sale.payment).toEqual({ chain: 'bitcoin', address, expectedSats: 1_000_000, confirmations: 3 });
            expect(sale.limits).toEqual(LIMITS);
            expect(await balance(seller.address)).toBe(dec(sellerBefore).minus('100').toString());
            expect(await balance(CID)).toBe(dec(contractBefore).plus('100').toString());
            expect(await readText(cell(`external-payments/btc/address/${address}`))).toBe(saleId);
            expect(await readText(cell(`external-payments/open/${seller.address}/${saleId}`))).toBe('1');
            expect(await readText(cell('external-payments/locked/SBRIT'))).toBe(dec(lockedBefore).plus('100').toString());
        });

        it('refuses a malformed or reused Bitcoin address, bad windows, bad amounts and a poor seller', async () => {
            const used = (await createOffer(seller)).address;
            const base = { amount: '10', expectedSats: 1000, btcAddress: freshBtcAddress(), acceptWindowMs: DAY, payWindowMs: 3 * HOUR, contact: 'sales@example.com', usdPriceOfSbrit: '0.00001' };
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }, CID), 'not a well-formed Bitcoin testnet address');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: 'not-an-address' }, CID), 'not a well-formed');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: used }, CID), 'already used by a sale');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, payWindowMs: HOUR }, CID), 'payWindowMs');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, payWindowMs: 2 * DAY }, CID), 'payWindowMs');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, acceptWindowMs: 8 * DAY }, CID), 'acceptWindowMs');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, amount: '0' }, CID), 'amount');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, amount: '1.123456789' }, CID), 'amount');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, expectedSats: 0 }, CID), 'expectedSats');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, expectedSats: 1.5 }, CID), 'expectedSats');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, amount: '500000' }, CID), 'Insufficient balance');
            const { usdPriceOfSbrit: _omitted, ...noUsdPrice } = base;
            await refused(await contract.createOffer(sellerTx(seller, T0), noUsdPrice, CID), 'usdPriceOfSbrit is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, usdPriceOfSbrit: '0' }, CID), 'usdPriceOfSbrit is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, usdPriceOfSbrit: '0.000000001' }, CID), 'usdPriceOfSbrit is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, usdPriceOfSbrit: 0.5 }, CID), 'usdPriceOfSbrit is required');
        });

        it('stores the public business contact as given and refuses an offer without one or with anything but short ASCII text', async () => {
            const withContact = await createOffer(seller, { contact: 'sales@example.com' });
            expect((await readSale(withContact.saleId)).contact).toBe('sales@example.com');
            const base = { amount: '10', expectedSats: 1000, acceptWindowMs: DAY, payWindowMs: 3 * HOUR };
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress() }, CID), 'contact is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress(), contact: 'x'.repeat(201) }, CID), 'contact is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress(), contact: '' }, CID), 'contact is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress(), contact: 'line one\nline two' }, CID), 'contact is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress(), contact: 'tab\there' }, CID), 'contact is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress(), contact: 'Streembit Ltd comércio' }, CID), 'contact is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress(), contact: 42 }, CID), 'contact is required');
            await refused(await contract.createOffer(sellerTx(seller, T0), { ...base, btcAddress: freshBtcAddress(), contact: { email: 'a@b' } }, CID), 'contact is required');
            // the contact survives acceptance and settlement unchanged
            const signed = await acceptanceFor(withContact.saleId, buyer, freshBtcAddress());
            await apply(await contract.accept(sellerTx(seller, T0 + 1000), { saleId: withContact.saleId, ...signed }, CID));
            await apply(await settleAs(accountableNode, withContact.saleId, observation(withContact.address, [output(1_000_000)]), T0 + HOUR));
            expect((await readSale(withContact.saleId)).contact).toBe('sales@example.com');
        });

        it('stores a segwit address in lower case, so one address in two spellings is one address', async () => {
            const upper = 'TB1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KXPJZSX';
            const { saleId } = await createOffer(seller, { btcAddress: upper });
            expect((await readSale(saleId)).payment.address).toBe(upper.toLowerCase());
            expect(await readText(cell(`external-payments/btc/address/${upper.toLowerCase()}`))).toBe(saleId);
            await refused(await contract.createOffer(sellerTx(seller, T0), { amount: '10', expectedSats: 1000, btcAddress: upper.toLowerCase(), acceptWindowMs: DAY, payWindowMs: 3 * HOUR, contact: 'sales@example.com', usdPriceOfSbrit: '0.00001' }, CID), 'already used by a sale');
            const signed = await acceptanceFor(saleId, buyer, upper);
            await apply(await contract.accept(sellerTx(seller, T0 + 1000), { saleId, ...signed }, CID));
            expect((await readSale(saleId)).buyer!.btcRefundAddress).toBe(upper.toLowerCase());
            await apply(await settleAs(accountableNode, saleId, observation(upper.toLowerCase(), [output(1_000_000)]), T0 + HOUR));
        });

        it('withdrawOffer returns N to the seller and only to the seller, only while OPEN', async () => {
            const { saleId } = await createOffer(seller);
            const before = await balance(seller.address);
            const locked = await readText(cell('external-payments/locked/SBRIT'));
            await refused(await contract.withdrawOffer(sellerTx(otherSeller, T0), { saleId }, CID), 'Only the seller');
            await apply(await contract.withdrawOffer(sellerTx(seller, T0 + 5000), { saleId }, CID));
            const sale = await readSale(saleId);
            expect(sale.state).toBe('WITHDRAWN');
            expect(sale.result).toBe('withdrawn');
            expect(sale.closedAt).toBe(T0 + 5000);
            expect(Number(await balance(seller.address))).toBe(Number(before) + 100);
            expect(Number(await readText(cell('external-payments/locked/SBRIT')))).toBe(Number(locked) - 100);
            expect(await readText(cell(`external-payments/open/${seller.address}/${saleId}`))).toBeNull();
            await refused(await contract.withdrawOffer(sellerTx(seller, T0), { saleId }, CID), 'only an OPEN offer');
            await refused(await contract.withdrawOffer(sellerTx(seller, T0), { saleId: 'nope' }, CID), 'not found');
        });
    });

    describe('accept', () => {
        it('records the buyer from a verified acceptance and writes the payment lookup request', async () => {
            const { saleId, address, refund } = await acceptedSale();
            const sale = await readSale(saleId);
            expect(sale.state).toBe('ACCEPTED');
            expect(sale.acceptedAt).toBe(T0 + 1000);
            expect(sale.buyer).toEqual({ address: buyer.address, publicKey: buyer.publicKey, btcRefundAddress: refund });
            const request = await readLookup(`${saleId}:payment`);
            expect(request).toEqual({
                id: `${saleId}:payment`,
                type: 'btc-address',
                origin: 'external_payment_v1',
                params: { address, expectedSats: 1_000_000, confirmations: 3, deadline: T0 + 1000 + 3 * HOUR + LIMITS.slackMs },
                callback: { method: 'settle', params: { saleId } }
            });
        });

        it('refuses a bad signature, a replayed acceptance, a self-trade, a bad refund address and a non-seller', async () => {
            const first = await createOffer(seller);
            const second = await createOffer(seller);
            const signed = await acceptanceFor(first.saleId, buyer, freshBtcAddress());
            await refused(await contract.accept(sellerTx(seller, T0), { saleId: second.saleId, ...signed }, CID), 'is for sale');
            await refused(await contract.accept(sellerTx(seller, T0), { saleId: first.saleId, acceptance: { ...signed.acceptance, saleId: second.saleId }, signature: signed.signature }, CID), 'is for sale');
            await refused(await contract.accept(sellerTx(seller, T0), { saleId: first.saleId, acceptance: signed.acceptance, signature: { ...signed.signature, signature: signed.signature.signature.map(entry => entry.slice(0, 20) + (entry[20] === 'A' ? 'B' : 'A') + entry.slice(21)) } }, CID), 'does not verify');
            await refused(await contract.accept(sellerTx(seller, T0), { saleId: first.saleId, acceptance: { ...signed.acceptance, buyerAddress: otherSeller.address }, signature: signed.signature }, CID), 'is not the address of the buyer public key');
            const self = await acceptanceFor(first.saleId, seller, freshBtcAddress());
            await refused(await contract.accept(sellerTx(seller, T0), { saleId: first.saleId, ...self }, CID), 'cannot be the seller');
            const badRefund = await acceptanceFor(first.saleId, buyer, 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
            await refused(await contract.accept(sellerTx(seller, T0), { saleId: first.saleId, ...badRefund }, CID), 'btcRefundAddress');
            await refused(await contract.accept(sellerTx(otherSeller, T0), { saleId: first.saleId, ...signed }, CID), 'Only the seller');
            await apply(await contract.accept(sellerTx(seller, T0), { saleId: first.saleId, ...signed }, CID));
            await refused(await contract.accept(sellerTx(seller, T0), { saleId: first.saleId, ...signed }, CID), 'only an OPEN offer');
        });

        it('refuses an acceptance after the acceptance window plus slack', async () => {
            const { saleId } = await createOffer(seller, { acceptWindowMs: HOUR });
            const signed = await acceptanceFor(saleId, buyer, freshBtcAddress());
            await refused(await contract.accept(sellerTx(seller, T0 + HOUR + LIMITS.slackMs + 1), { saleId, ...signed }, CID), 'acceptance window');
            await apply(await contract.accept(sellerTx(seller, T0 + HOUR + LIMITS.slackMs), { saleId, ...signed }, CID));
        });
    });

    describe('settle', () => {
        it('refuses a signer that is not the ACTIVE Accountable Node and a mismatched observation', async () => {
            const { saleId, address } = await acceptedSale();
            const obs = observation(address, [output(1_000_000)]);
            await refused(await settleAs(seller, saleId, obs, T0 + 2000), 'is not an Accountable Node');
            await refused(await settleAs(applicant, saleId, obs, T0 + 2000), 'is not an Accountable Node');
            await refused(await settleAs(accountableNode, saleId, { ...obs, totalSats: 1 }, T0 + 2000), 'does not equal the confirmed outputs');
            await refused(await settleAs(accountableNode, saleId, observation(freshBtcAddress(), [output(1_000_000)]), T0 + 2000), 'payment address is');
            await refused(await settleAs(accountableNode, saleId, { ...obs, outputs: [{ ...obs.outputs[0], txid: 'zz' }] }, T0 + 2000), 'outputs entries');
            await refused(await settleAs(accountableNode, 'nope', obs, T0 + 2000), 'not found');
        });

        it('releases on a full payment at any time, from any number of outputs, and records everything', async () => {
            const { saleId, address } = await acceptedSale();
            const buyerBefore = Number(await balance(buyer.address));
            const outputs = [output(600_000), output(400_000), output(5_000, 1)];
            const obs = observation(address, outputs);
            expect(obs.totalSats).toBe(1_000_000);
            const result = await apply(await settleAs(accountableNode, saleId, obs, T0 + 30 * 60_000));
            expect(result.result.outcome).toBe('released');
            const sale = await readSale(saleId);
            expect(sale.state).toBe('RELEASED');
            expect(sale.result).toBe('released');
            expect(sale.received).toEqual({ observation: obs, settledBy: accountableNode.address });
            expect(sale.closedAt).toBe(T0 + 30 * 60_000);
            expect(Number(await balance(buyer.address))).toBe(buyerBefore + 100);
            expect(await readLookup(`${saleId}:payment`)).toBeNull();
            await refused(await settleAs(accountableNode, saleId, obs, T0 + HOUR), 'nothing to settle');
        });

        it('refuses a short or empty report while the payment window is open', async () => {
            const { saleId, address } = await acceptedSale();
            await refused(await settleAs(accountableNode, saleId, observation(address, []), T0 + 2 * HOUR), 'still open');
            await refused(await settleAs(accountableNode, saleId, observation(address, [output(500_000)]), AFTER_WINDOW - 2), 'still open');
        });

        it('cancels after the window when nothing arrived and returns N to the seller', async () => {
            const { saleId, address } = await acceptedSale();
            const sellerBefore = Number(await balance(seller.address));
            const result = await apply(await settleAs(accountableNode, saleId, observation(address, []), AFTER_WINDOW));
            expect(result.result.outcome).toBe('cancelled');
            const sale = await readSale(saleId);
            expect(sale.state).toBe('CANCELLED');
            expect(sale.result).toBe('cancelled');
            expect(Number(await balance(seller.address))).toBe(sellerBefore + 100);
            expect(await readLookup(`${saleId}:payment`)).toBeNull();
        });

        it('cancels a short payment after the window and records the observation as the evidence', async () => {
            const { saleId, address, refund } = await acceptedSale();
            const sellerBefore = Number(await balance(seller.address));
            const buyerBefore = await balance(buyer.address);
            const paid = output(500_000);
            const obs = observation(address, [paid]);
            const result = await apply(await settleAs(accountableNode, saleId, obs, AFTER_WINDOW));
            expect(result.result).toEqual({ saleId, outcome: 'cancelled', receivedSats: 500_000 });
            const sale = await readSale(saleId);
            expect(sale.state).toBe('CANCELLED');
            expect(sale.result).toBe('cancelled');
            expect(sale.received).toEqual({ observation: obs, settledBy: accountableNode.address });
            expect(sale.buyer!.btcRefundAddress).toBe(refund);
            expect(Number(await balance(seller.address))).toBe(sellerBefore + 100);
            expect(await balance(buyer.address)).toBe(buyerBefore);
            expect(await readLookup(`${saleId}:payment`)).toBeNull();
            await refused(await settleAs(accountableNode, saleId, obs, AFTER_WINDOW + 1), 'nothing to settle');
        });

        it('cancels a full payment still short of the confirmations at the deadline and keeps the unconfirmed outputs as the evidence', async () => {
            const { saleId, address } = await acceptedSale();
            const pending = output(1_000_000, 2);
            const obs = observation(address, [pending]);
            expect(obs.totalSats).toBe(0);
            await apply(await settleAs(accountableNode, saleId, obs, AFTER_WINDOW));
            const sale = await readSale(saleId);
            expect(sale.state).toBe('CANCELLED');
            expect(sale.received!.observation.outputs).toEqual([pending]);
        });

        it('settle is the only way an accepted sale closes: no seller confirmation, no governance recovery', async () => {
            expect((contract as Record<string, unknown>).confirm).toBeUndefined();
            expect((contract as Record<string, unknown>).recover).toBeUndefined();
        });
    });
});
