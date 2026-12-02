/**
 * External REST Server
 *
 * The one HTTP listener of a node, on the configured host and public port. Which routes it serves follows the
 * node's role: an Accountable Node machine gets the AccountableNodeServer, a validator the ValidatorServer; both
 * build on NodeServer. The node-to-node routes require peer signature authentication.
 */

import type { FastifyInstance } from 'fastify';

import { IsCreatorIdentity, RestConfig } from '../../../common/services/config';
import { logger } from '../../../common/util/logger';
import { AccountableNodeServer } from './AccountableNodeServer';
import { ValidatorServer } from './ValidatorServer';

let serverInstance: FastifyInstance | null = null;

/**
 * Build the server of this node's role with its routes, without listening.
 * startExternalServer() builds and listens; tests build and listen on an ephemeral port.
 */
export function buildExternalServer(): FastifyInstance {
    const server = IsCreatorIdentity() ? new AccountableNodeServer() : new ValidatorServer();
    return server.build();
}

export async function startExternalServer(): Promise<void> {
    if (serverInstance) {
        return;
    }

    const fastify = buildExternalServer();

    const restConfig = RestConfig();
    await fastify.listen({ port: restConfig.publicPort, host: restConfig.host });
    serverInstance = fastify;
    logger.info('[ExternalServer] P2P server listening', { bindAddress: restConfig.host, port: restConfig.publicPort });
}

export async function stopExternalServer(): Promise<void> {
    if (!serverInstance) {
        return;
    }
    await serverInstance.close();
    serverInstance = null;
    logger.info('[ExternalServer] P2P server stopped');
}
