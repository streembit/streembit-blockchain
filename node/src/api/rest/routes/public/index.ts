import type { FastifyInstance } from 'fastify';

import { handleStatus, handleActive, handleSubmitTransaction, handleFaucet } from './handlers';
import type { SubmitContext, FaucetContext } from './handlers';
import { activeOnly } from '../active-only';

export const PUBLIC_ROUTES = {
    status: '/api/v1/status',
    active: '/api/v1/active',
    submit: '/api/v1/transactions',
    faucet: '/api/v1/faucet'
} as const;

// Public API routes: no peer authentication. The servers by role (api/rest/external) register the routes a role
// serves. The node serves no chain reads: accounts, transactions, contracts and the address history are read from
// the read mirror, which builds them from the blocks and the state diffs.

/** GET /api/v1/status - served by every node, for the operator and the monitors */
export function registerStatusRoute(fastify: FastifyInstance): void {
    fastify.get(PUBLIC_ROUTES.status, handleStatus);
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
