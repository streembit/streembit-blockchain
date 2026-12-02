/**
 * The HTTP server of a machine of the Accountable Node: the common routes and those only the Accountable Node serves.
 */

import type { FastifyInstance } from 'fastify';

import { NodeServer } from './NodeServer';
import { registerBlockRoutes } from '../routes/p2p';
import { registerMultisigRoutes } from '../routes/multisig';
import { registerReadRoutes, registerWriteRoutes, registerActiveRoute } from '../routes/public';

export class AccountableNodeServer extends NodeServer {

    /**
     * - Blocks and state diffs by range: validators and standby machines catch up from the Accountable Node, the
     *   mirror reads blocks and state diffs from it
     * - The account, transaction and contract reads of the public API
     * - Transaction submission and the faucet
     * - The multisig routes: signature collection for the bootstrap and for multisig contract calls
     * - The active route: which machine of the Accountable Node is the active one, for the proxy in front of them
     *
     * The routes that accept a transaction or a multisig record are answered by the active machine only; on a
     * machine that is not active they refuse with HTTP 503.
     */
    protected registerRoutes(fastify: FastifyInstance): void {
        registerBlockRoutes(fastify);
        registerReadRoutes(fastify);
        registerWriteRoutes(fastify);
        registerMultisigRoutes(fastify);
        registerActiveRoute(fastify);
    }
}
