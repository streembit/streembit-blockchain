/**
 * Public API route handlers
 *
 * Served on the external server without peer authentication: the status and active routes, the faucet and the
 * route a wallet (desktop or CLI) needs to submit a transaction it signed itself. The signature is the
 * authorisation of the submit route. The node serves no chain reads: they go to the read mirror. Errors are AppErrors, mapped to
 * HTTP statuses by the server's error handler. Handlers return their payload so that the response-signing
 * hook signs the body that is actually transmitted.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

import { AssetId, SBRIT_FEE_AMOUNT, TxType } from 'streembit-bc-types';
import type { BlockIndex, Transaction, TransactionSubmission } from 'streembit-bc-types';
import { createUserAddress, isUserAddress, validateAddress } from 'streembit-bc-sdk';
import { ChainId, Version, Network } from '../../../../common/services/config';
import { getNodeStatus, NodeStatus } from '../../../../common/services/cluster';
import { getCurrentNodeKey } from '../../../../common/services/registry';
import { dec } from '../../../../common/services/decimal';
import { AppError, ErrorCode } from '../../../../common/errors';
import { getBlockIndex, getTipHash } from '../../../../storage';
import { getSequence, hasBalance, verifyNewSequence } from '../../../../core/account/Account';
import { txFromJSON, createTransaction, submitToPool, resolveTransactions } from '../../../../core/transaction/Transaction';
import { verifySignatures } from '../../../../common/services/verifypool';
import { validateTransactionAddressOwnership } from '../../../../core/transaction/common/addressValidator';
import { askBlockNotApplied, askValidatorAvailability } from '../node-state';
import type { BlockNotApplied, ValidatorAvailability } from '../../../../common/types/nodeTypes';
import { creatorContact } from '../../../../net/http/HttpBlockTransport';
import type { CreatorContact } from '../../../../net/http/HttpBlockTransport';
import { lookupStatus } from '../../../../accountable_node/LookupClient';
import type { LookupStatus } from '../../../../accountable_node/LookupClient';

export interface SubmitContext { Body: unknown; }
export interface FaucetContext { Body: unknown; }

export interface StatusResponse {
    chainId: number;
    version: number;
    network: string;
    height: number;
    // Hash of the tip block, '' on an empty chain; two nodes on the same chain report the same tip at the same height
    tip: string;
    // Number of network validators, the configured minimum, the ids of the unavailable and excluded ones, those unable to apply a block, and
    // every validator's state with its timing; present on the Accountable Node only
    validators?: ValidatorAvailability;
    // The Accountable Node's reachability from this node, last answer and since when it is reported unreachable;
    // present on a node with an Accountable Node peer (a validator)
    creator?: CreatorContact;
    // Present on a validator while it cannot apply the Accountable Node's next block: that block's height, hash
    // and the reason; the validator attests no set until the block is applied
    notApplied?: BlockNotApplied;
    // The lookup client's state: worker reachability, open requests, last result and callback; present on an
    // Accountable Node whose config has a lookup section
    lookup?: LookupStatus;
}

export interface ActiveResponse {
    active: boolean;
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
    const validators = await askValidatorAvailability();
    if (validators) {
        payload.validators = validators;
    }
    const creator = creatorContact();
    if (creator) {
        payload.creator = creator;
    }
    const failure = await askBlockNotApplied();
    if (failure) {
        payload.notApplied = failure;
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
 * POST /api/v1/transactions - a fully signed TRANSFER or CONTRACT_CALL. The cheap checks (shape, signature,
 * ownership, chain, sequence, balance) run before the attestation so that junk never reaches a validator.
 * 200 when the engine included it, 202 when it is still processing when the wait ends, 400 when rejected.
 */
export async function handleSubmitTransaction(request: FastifyRequest<SubmitContext>, reply: FastifyReply): Promise<SubmitResponse> {
    const submission = parseSubmittedTransaction(request.body);

    // The transaction with the public keys and signatures its compact envelopes stand for; the material beside it
    // must be exactly that, so nothing a sender adds enters the pool with the transaction
    let tx: Transaction;
    try {
        [tx] = resolveTransactions([submission.transaction], submission.detached);
    } catch (error) {
        throw new AppError(ErrorCode.ERR_INVALID_SIGNATURE, error instanceof Error ? error.message : String(error), { field: 'signature' });
    }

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

    const result = await submitToPool(submission);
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

    // getCurrentNodeKey refuses an identity without a secret
    const nodeKey = await getCurrentNodeKey();
    const from = createUserAddress(nodeKey);
    const required = dec(FAUCET_AMOUNT).plus(SBRIT_FEE_AMOUNT).toString();
    if (!(await hasBalance(from, AssetId.SBRIT, required))) {
        throw new AppError(ErrorCode.ERR_INSUFFICIENT_BALANCE, `The faucet holds less than ${required} ${AssetId.SBRIT}; try again later`, { field: 'faucet', required });
    }

    const submission = await createTransaction({ type: TxType.TRANSFER, from, to: address, asset: AssetId.SBRIT, amount: FAUCET_AMOUNT, signer: nodeKey });
    const result = await submitToPool(submission);
    if (result.status === 'rejected') {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, (result.errors ?? []).join('; ') || 'Faucet transfer rejected', { txid: result.txid });
    }
    return { txid: result.txid, status: result.status, amount: FAUCET_AMOUNT };
}

/** The submitted body: the transaction in its compact form and, beside it, the public keys and signatures of its signers */
function parseSubmittedTransaction(body: unknown): TransactionSubmission {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Request body must be an object with the transaction and its detached part', { field: 'body' });
    }
    const { transaction, detached } = body as { transaction?: unknown; detached?: unknown };
    if (!transaction || typeof transaction !== 'object' || Array.isArray(transaction)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Request body must carry the transaction object', { field: 'transaction' });
    }
    if (!detached || typeof detached !== 'object' || Array.isArray(detached)) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Request body must carry the detached part: the public keys and signatures of the signers', { field: 'detached' });
    }
    const type = (transaction as { type?: unknown }).type;
    if (type !== TxType.TRANSFER && type !== TxType.CONTRACT_CALL && type !== TxType.BOOTSTRAP_CALL) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Transaction type ${String(type)} cannot be submitted here; only TRANSFER, CONTRACT_CALL and BOOTSTRAP_CALL are accepted`, { field: 'type' });
    }
    const tx = txFromJSON(transaction);
    if (!tx.from || !tx.to || typeof tx.sequence !== 'number' || !tx.timestamp || !tx.salt || !Array.isArray(tx.signature) || tx.signature.length === 0) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, 'Transaction is missing from, to, sequence, timestamp, salt or signature', { field: 'body' });
    }
    if (!validateAddress(tx.from) || !validateAddress(tx.to)) {
        throw new AppError(ErrorCode.ERR_INVALID_ADDRESS, 'Transaction from or to is not a valid address', { field: 'address' });
    }
    if (tx.asset !== AssetId.SBRIT) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Invalid asset: ${String(tx.asset)}`, { field: 'asset' });
    }
    return { transaction: tx, detached: detached as TransactionSubmission['detached'] };
}
