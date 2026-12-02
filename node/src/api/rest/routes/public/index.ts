import type { FastifyInstance } from 'fastify';

import { handleStatus, handleActive, handleAccount, handleTransaction, handleContract, handleSubmitTransaction, handleFaucet } from './handlers';
import type { AddressContext, TxidContext, CidContext, SubmitContext, FaucetContext } from './handlers';
import { activeOnly } from '../active-only';

export const PUBLIC_ROUTES = {
    status: '/api/v1/status',
    active: '/api/v1/active',
    account: '/api/v1/accounts/:address',
    transaction: '/api/v1/transactions/:txid',
    contract: '/api/v1/contracts/:cid',
    submit: '/api/v1/transactions',
    faucet: '/api/v1/faucet'
} as const;

// Public API routes: no peer authentication. The servers by role (api/rest/external) register the routes a role
// serves. The address history is not served here: the read mirror builds it from the state diffs.

/** GET /api/v1/status - served by every node, for the operator and the monitors */
export function registerStatusRoute(fastify: FastifyInstance): void {
    fastify.get(PUBLIC_ROUTES.status, handleStatus);
}

/** The account, transaction and contract reads; served by the Accountable Node */
export function registerReadRoutes(fastify: FastifyInstance): void {
    fastify.get<AddressContext>(PUBLIC_ROUTES.account, handleAccount);
    fastify.get<TxidContext>(PUBLIC_ROUTES.transaction, handleTransaction);
    fastify.get<CidContext>(PUBLIC_ROUTES.contract, handleContract);
}

/**
 * Signed-transaction submission and the faucet; served by the Accountable Node, and accepted only by its active
 * machine (activeOnly). The transaction signature is the authorisation of the submit route. The faucet pays test
 * SBRIT on devnet and testnet only; its handler rejects every call on any other network.
 */
export function registerWriteRoutes(fastify: FastifyInstance): void {
    fastify.post<SubmitContext>(PUBLIC_ROUTES.submit, { preHandler: activeOnly }, handleSubmitTransaction);
    fastify.post<FaucetContext>(PUBLIC_ROUTES.faucet, { preHandler: activeOnly }, handleFaucet);
}

/**
 * GET /api/v1/active - whether this machine of the Accountable Node is the active one; served by the Accountable
 * Node, for the proxy in front of its machines, which sends client requests to the machine that answers 200.
 */
export function registerActiveRoute(fastify: FastifyInstance): void {
    fastify.get(PUBLIC_ROUTES.active, handleActive);
}
