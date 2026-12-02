/**
 * The HTTP server of a validator: the common routes and the one only a validator serves.
 */

import type { FastifyInstance } from 'fastify';

import { NodeServer } from './NodeServer';
import { registerSetRoute } from '../routes/p2p';

export class ValidatorServer extends NodeServer {

    /** The set check: the Accountable Node sends a validator the sets to attest */
    protected registerRoutes(fastify: FastifyInstance): void {
        registerSetRoute(fastify);
    }
}
