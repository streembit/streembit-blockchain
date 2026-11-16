import type { FastifyInstance } from 'fastify';

import { handleStatus, handleAccount, handleTransaction, handleContract, handleSubmitTransaction } from './handlers';
import type { AddressContext, TxidContext, CidContext, SubmitContext } from './handlers';

export const PUBLIC_ROUTES = {
    status: '/api/v1/status',
    account: '/api/v1/accounts/:address',
    transaction: '/api/v1/transactions/:txid',
    contract: '/api/v1/contracts/:cid',
    submit: '/api/v1/transactions'
} as const;

/**
 * Public API routes: chain reads and signed-transaction submission for the wallets.
 * No peer authentication; the transaction signature is the authorisation of the write route.
 * The address history is not served here: the read mirror builds it from the state diffs.
 */
export function registerPublicRoutes(fastify: FastifyInstance): void {
    fastify.get(PUBLIC_ROUTES.status, handleStatus);
    fastify.get<AddressContext>(PUBLIC_ROUTES.account, handleAccount);
    fastify.get<TxidContext>(PUBLIC_ROUTES.transaction, handleTransaction);
    fastify.get<CidContext>(PUBLIC_ROUTES.contract, handleContract);
    fastify.post<SubmitContext>(PUBLIC_ROUTES.submit, handleSubmitTransaction);
}
