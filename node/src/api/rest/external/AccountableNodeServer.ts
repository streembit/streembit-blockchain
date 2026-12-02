/**
 * The HTTP server of a machine of the Accountable Node: the common routes and those only the Accountable Node serves.
 */

import type { FastifyInstance } from 'fastify';

import { NodeServer } from './NodeServer';
import { registerBlockRoutes } from '../routes/p2p';
import { registerMultisigRoutes } from '../routes/multisig';
import { registerReadRoutes, registerWriteRoutes } from '../routes/public';

export class AccountableNodeServer extends NodeServer {

    /**
     * - Blocks and state diffs by range: validators and standby machines catch up from the Accountable Node, the
     *   mirror reads blocks and state diffs from it
     * - The account, transaction and contract reads of the public API
     * - Transaction submission and the faucet
     * - The multisig routes: signature collection for the bootstrap and for multisig contract calls
     */
    protected registerRoutes(fastify: FastifyInstance): void {
        registerBlockRoutes(fastify);
        registerReadRoutes(fastify);
        registerWriteRoutes(fastify);
        registerMultisigRoutes(fastify);
    }
}
