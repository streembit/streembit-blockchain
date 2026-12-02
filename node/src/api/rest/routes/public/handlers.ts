/**
 * Public API route handlers
 *
 * Served on the external server without peer authentication: the routes a wallet (browser, desktop or
 * CLI) needs to read the chain and to submit a transaction it signed itself. The signature is the
 * authorisation of the one write route; the reads are public chain data. Errors are AppErrors, mapped to
 * HTTP statuses by the server's error handler. Handlers return their payload so that the response-signing
 * hook signs the body that is actually transmitted.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

import { AssetId, NSkey, SBRIT_FEE_AMOUNT, TxType } from 'streembit-bc-types';
import type { BlockIndex, ContractCallTransaction, ContractMetadata, Transaction } from 'streembit-bc-types';
import { computeTxId, createUserAddress, decodeDeterministic, isContractAddress, isUserAddress, validateAddress } from 'streembit-bc-sdk';
import { ChainId, Version, Network } from '../../../../common/services/config';
import { getNodeStatus, NodeStatus } from '../../../../common/services/cluster';
import { getCurrentNodeIdentity } from '../../../../common/services/registry';
import { dec } from '../../../../common/services/decimal';
import { AppError, ErrorCode } from '../../../../common/errors';
import { get, getBlock, getBlockIndex, getTipHash } from '../../../../storage';
import { getBalance, getSequence, hasBalance, verifyNewSequence } from '../../../../core/account/Account';
import { txFromJSON, createTransaction, SubmitSignedTx } from '../../../../core/transaction/Transaction';
import { verifySignatures } from '../../../../common/services/verifypool';
import { validateTransactionAddressOwnership } from '../../../../core/transaction/common/addressValidator';
import { getValidatorAvailability } from '../../../../consensus/validators/ValidatorService';
import { engineHalt } from '../../../../consensus/engine/EngineService';
import type { ValidatorAvailability } from '../../../../consensus/validators/ValidatorProviders';
import { creatorContact } from '../../../../net/http/HttpBlockTransport';
import type { CreatorContact } from '../../../../net/http/HttpBlockTransport';
import { lookupStatus } from '../../../../accountable_node/LookupClient';
import type { LookupStatus } from '../../../../accountable_node/LookupClient';

export interface AddressParams { address: string; }
export interface TxidParams { txid: string; }
export interface CidParams { cid: string; }

export interface AddressContext { Params: AddressParams; }
export interface TxidContext { Params: TxidParams; }
export interface CidContext { Params: CidParams; }
export interface SubmitContext { Body: unknown; }
export interface FaucetContext { Body: unknown; }

export interface StatusResponse {
    chainId: number;
    version: number;
    network: string;
    height: number;
    // Hash of the tip block, '' on an empty chain; two nodes on the same chain report the same tip at the same height
    tip: string;
    // Number of network validators, the configured minimum, the ids of the unavailable, excluded and halted ones and
    // every validator's state with its timing; present on the Accountable Node only
    validators?: ValidatorAvailability;
    // The Accountable Node's reachability from this node, last answer and since when it is reported unreachable;
    // present on a node with an Accountable Node peer (a validator)
    creator?: CreatorContact;
    // Present while this node is halted after rejecting the creator's block twice: operator action required
    halted?: { height: number; reason: string };
    // The lookup client's state: worker reachability, open requests, last result and callback; present on an
    // Accountable Node whose config has a lookup section
    lookup?: LookupStatus;
}

export interface ActiveResponse {
    active: boolean;
}

export interface AccountResponse {
    address: string;
    balance: string;
    sequence: number;
}

export interface TransactionRecord {
    txid: string;
    type: string;
    from: string;
    to: string;
    amount: string;
    asset: string;
    timestamp: number;
    blockCount: number;
    method?: string;
}

export interface ContractResponse {
    cid: string;
    codeHash: string;
    sandboxHash: string;
    location: string;
}

export interface SubmitResponse {
    txid: string;
    status: 'included' | 'pending';
}

export interface FaucetResponse {
    txid: string;
    status: 'included' | 'pending';
    amount: string;
}

const TXID_PATTERN = /^[0-9a-f]{64}$/;

// Test SBRIT paid by one faucet grant: 50 transaction fees
export const FAUCET_AMOUNT = '0.5';
// The networks whose Accountable Node serves the faucet; on any other network every call is rejected
const FAUCET_NETWORKS: readonly string[] = ['devnet', 'testnet'];
// Grants run one at a time: each is a transfer from the node's own address and takes that address's next sequence
let faucetQueue: Promise<unknown> = Promise.resolve();

/**
 * GET /api/v1/status - chain id, protocol version, network name, height and tip hash; on the Accountable Node
 * also the validator count and the unavailable validator ids, which an uptime monitor can check with a keyword match.
 * The tip hash lets a monitor or a test see a node, or the read mirror, sitting on a different chain at the same height.
 */
export async function handleStatus(_request: FastifyRequest, _reply: FastifyReply): Promise<StatusResponse> {
    return nodeStatusPayload();
}

/** The status of this node as the status route answers it; the operator's status command adds the machine's own part to it */
export async function nodeStatusPayload(): Promise<StatusResponse> {
    // One block's pair: the tip hash first, its height from the tip's own index, so a block committed between
    // two reads can never pair the height of one block with the hash of the next. An empty chain reports height 0
    // and GENESIS_PARENT_HASH
    const tip = await getTipHash();
    const tipIndex = await getBlockIndex(tip) as BlockIndex | null;
    const payload: StatusResponse = { chainId: ChainId(), version: Version(), network: Network(), height: tipIndex ? tipIndex.blockCount : 0, tip };
    const validators = getValidatorAvailability();
    if (validators) {
        payload.validators = validators;
    }
    const creator = creatorContact();
    if (creator) {
        payload.creator = creator;
    }
    const halt = engineHalt();
    if (halt) {
        payload.halted = { height: halt.height, reason: halt.reason };
    }
    const lookup = lookupStatus();
    if (lookup) {
        payload.lookup = lookup;
    }
    return payload;
}

/**
 * GET /api/v1/active - 200 while this machine of the Accountable Node is the active one, 503 otherwise. Answered
 * from the status the cluster service holds in memory: the proxy in front of the machines asks every second.
 */
export async function handleActive(_request: FastifyRequest, reply: FastifyReply): Promise<ActiveResponse> {
    const active = getNodeStatus() === NodeStatus.ACTIVE;
    if (!active) {
        reply.status(503);
    }
    return { active };
}

/**
 * GET /api/v1/accounts/:address - SBRIT balance and current sequence. A valid address always answers:
 * balance 0 and sequence 0 for an address the chain has not seen, the stored values otherwise, so an
 * account that spent its whole balance still reports its sequence.
 */
export async function handleAccount(request: FastifyRequest<AddressContext>, _reply: FastifyReply): Promise<AccountResponse> {
    const address = requireAddress(request.params.address);
    const payload: AccountResponse = { address, balance: await getBalance(address, AssetId.SBRIT), sequence: await getSequence(address) };
    return payload;
}

/**
 * GET /api/v1/transactions/:txid - one transaction with the block that holds it; 404 while it is not in a block.
 * There is no address history route on the node: the read mirror serves it from the state diffs.
 */
export async function handleTransaction(request: FastifyRequest<TxidContext>, _reply: FastifyReply): Promise<TransactionRecord> {
    const txid = String(request.params.txid ?? '').toLowerCase();
    if (!TXID_PATTERN.test(txid)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid transaction id: ${request.params.txid}`, { field: 'txid' });
    }
    const indexValue = await get(NSkey.txIndex(txid));
    if (!indexValue) {
        throw new AppError(ErrorCode.ERR_KEY_NOT_FOUND, `Transaction ${txid} not found`, { txid });
    }
    const record = await transactionRecordByBlockHash(decodeDeterministic(indexValue), txid);
    if (!record) {
        throw new AppError(ErrorCode.ERR_KEY_NOT_FOUND, `Transaction ${txid} not found`, { txid });
    }
    return record;
}

/**
 * GET /api/v1/contracts/:cid - the metadata a contract call must carry: code hash, sandbox hash and location
 * of the active version, as the contract engine selects it.
 */
export async function handleContract(request: FastifyRequest<CidContext>, _reply: FastifyReply): Promise<ContractResponse> {
    const cid = String(request.params.cid ?? '');
    if (!validateAddress(cid) || !isContractAddress(cid)) {
        throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid contract address: ${cid}`, { field: 'cid' });
    }
    const metaBytes = await get(NSkey.accountMeta(cid));
    if (!metaBytes) {
        throw new AppError(ErrorCode.ERR_CONTRACT_NOT_FOUND, `Contract ${cid} not found`, { cid });
    }
    const metadata = JSON.parse(decodeDeterministic(metaBytes)) as ContractMetadata;
    if (metadata.type !== 'contract') {
        throw new AppError(ErrorCode.ERR_CONTRACT_NOT_FOUND, `Address ${cid} is not a contract`, { cid });
    }
    const active = Array.isArray(metadata.versions) ? metadata.versions.find((v) => v.active === true) : undefined;
    if (!active) {
        throw new AppError(ErrorCode.ERR_CONTRACT_NOT_FOUND, `Contract ${cid} has no active version`, { cid });
    }
    const payload: ContractResponse = { cid, codeHash: active.codeHash, sandboxHash: active.sandboxHash, location: metadata.location };
    return payload;
}

/**
 * POST /api/v1/transactions - a fully signed TRANSFER or CONTRACT_CALL. The cheap checks (shape, signature,
 * ownership, chain, sequence, balance) run before the attestation so that junk never reaches a validator.
 * 200 when the engine included it, 202 when it is still processing when the wait ends, 400 when rejected.
 */
export async function handleSubmitTransaction(request: FastifyRequest<SubmitContext>, reply: FastifyReply): Promise<SubmitResponse> {
    const tx = parseSubmittedTransaction(request.body);

    // The signature check on a worker thread; the pass later trusts it (signaturesVerified)
    const [signatures] = await verifySignatures([tx]);
    if (!signatures.valid) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, signatures.error ?? 'Signature validation failed', { field: 'signature' });
    }
    validateTransactionAddressOwnership(tx);

    if (tx.chainId !== ChainId() || tx.version !== Version()) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Transaction is for chain ${tx.chainId} version ${tx.version}, this node runs chain ${ChainId()} version ${Version()}`, { field: 'chainId' });
    }

    if (!(await verifyNewSequence(tx.from, tx.sequence))) {
        const expected = (await getSequence(tx.from)) + 1;
        throw new AppError(ErrorCode.ERR_INVALID_SEQUENCE, `Transaction carries sequence ${tx.sequence}, the chain expects ${expected}`, { field: 'sequence', expected });
    }

    const feeAmount = tx.fee && tx.fee.asset === tx.asset ? tx.fee.amount : '0';
    const required = dec(tx.amount).plus(feeAmount).toString();
    if (!(await hasBalance(tx.from, tx.asset, required))) {
        throw new AppError(ErrorCode.ERR_INSUFFICIENT_BALANCE, `Balance of ${tx.from} is below the amount plus fee of ${required} ${tx.asset}`, { field: 'amount', required });
    }

    const result = await SubmitSignedTx(tx);
    if (result.status === 'rejected') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, (result.errors ?? []).join('; ') || 'Transaction rejected', { txid: result.txid });
    }
    if (result.status === 'pending') {
        reply.status(202);
    }
    const payload: SubmitResponse = { txid: result.txid, status: result.status };
    return payload;
}

/**
 * POST /api/v1/faucet - body { address }: the Accountable Node of a test network sends FAUCET_AMOUNT test SBRIT
 * from its own address to a user address that holds less than that, so that a new participant can pay the fee
 * of its first transactions. Served on devnet and testnet only: on any other network every call is rejected
 * with 403 before the body is read. The request is not signed; the limit is the receiving address's balance.
 * 200 when the engine included the transfer, 202 when it is still processing when the wait ends.
 */
export async function handleFaucet(request: FastifyRequest<FaucetContext>, reply: FastifyReply): Promise<FaucetResponse> {
    if (!FAUCET_NETWORKS.includes(Network())) {
        throw new AppError(ErrorCode.ERR_FORBIDDEN, `The faucet is not available on ${Network()}`, { network: Network() });
    }
    const body = request.body;
    const address = String(body && typeof body === 'object' && !Array.isArray(body) ? (body as { address?: unknown }).address ?? '' : '');
    if (!validateAddress(address) || !isUserAddress(address)) {
        throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid address: ${address}`, { field: 'address' });
    }

    const grant = faucetQueue.then(() => grantFaucet(address));
    faucetQueue = grant.catch(() => undefined);
    const result = await grant;
    if (result.status === 'pending') {
        reply.status(202);
    }
    return result;
}

/** One faucet grant: the balance checks and the transfer from the node's own address, signed with the node key */
async function grantFaucet(address: string): Promise<FaucetResponse> {
    if (await hasBalance(address, AssetId.SBRIT, FAUCET_AMOUNT)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Address ${address} already holds ${FAUCET_AMOUNT} ${AssetId.SBRIT} or more`, { field: 'address', limit: FAUCET_AMOUNT });
    }

    const identity = await getCurrentNodeIdentity();
    if (!identity.publicKey || !identity.privateKey) {
        throw new AppError(ErrorCode.ERR_NOT_INITIALIZED, 'The node identity has no key for the faucet transfer', { field: 'identity' });
    }
    const from = createUserAddress(identity.publicKey);
    const required = dec(FAUCET_AMOUNT).plus(SBRIT_FEE_AMOUNT).toString();
    if (!(await hasBalance(from, AssetId.SBRIT, required))) {
        throw new AppError(ErrorCode.ERR_INSUFFICIENT_BALANCE, `The faucet holds less than ${required} ${AssetId.SBRIT}; try again later`, { field: 'faucet', required });
    }

    const tx = await createTransaction({ type: TxType.TRANSFER, from, to: address, asset: AssetId.SBRIT, amount: FAUCET_AMOUNT, publickey: identity.publicKey, privatekey: identity.privateKey });
    const result = await SubmitSignedTx(tx);
    if (result.status === 'rejected') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, (result.errors ?? []).join('; ') || 'Faucet transfer rejected', { txid: result.txid });
    }
    return { txid: result.txid, status: result.status, amount: FAUCET_AMOUNT };
}

function requireAddress(value: unknown): string {
    const address = String(value ?? '');
    if (!validateAddress(address)) {
        throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, `Invalid address: ${address}`, { field: 'address' });
    }
    return address;
}

/** The transaction txid of the block as the API reports it, null when the block does not hold it */
async function transactionRecordByBlockHash(blockHash: string, txid: string): Promise<TransactionRecord | null> {
    const block = await getBlock(blockHash);
    if (!block) {
        return null;
    }
    const index = await getBlockIndex(blockHash) as BlockIndex | null;
    const blockCount = index ? index.blockCount : 0;
    for (const tx of block.transactions) {
        const id = computeTxId(tx);
        if (id !== txid) {
            continue;
        }
        const record: TransactionRecord = { txid: id, type: tx.type, from: tx.from, to: tx.to, amount: tx.amount, asset: tx.asset, timestamp: tx.timestamp, blockCount };
        if (tx.type === TxType.CONTRACT_CALL || tx.type === TxType.BOOTSTRAP_CALL) {
            record.method = (tx as ContractCallTransaction).method;
        }
        return record;
    }
    return null;
}

function parseSubmittedTransaction(body: unknown): Transaction {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Request body must be a transaction object', { field: 'body' });
    }
    const type = (body as { type?: unknown }).type;
    if (type !== TxType.TRANSFER && type !== TxType.CONTRACT_CALL && type !== TxType.BOOTSTRAP_CALL) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Transaction type ${String(type)} cannot be submitted here; only TRANSFER, CONTRACT_CALL and BOOTSTRAP_CALL are accepted`, { field: 'type' });
    }
    const tx = txFromJSON(body);
    if (!tx.from || !tx.to || typeof tx.sequence !== 'number' || !tx.timestamp || !tx.salt || !Array.isArray(tx.signature) || tx.signature.length === 0) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Transaction is missing from, to, sequence, timestamp, salt or signature', { field: 'body' });
    }
    if (!validateAddress(tx.from) || !validateAddress(tx.to)) {
        throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, 'Transaction from or to is not a valid address', { field: 'address' });
    }
    if (tx.asset !== AssetId.SBRIT) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid asset: ${String(tx.asset)}`, { field: 'asset' });
    }
    return tx;
}
