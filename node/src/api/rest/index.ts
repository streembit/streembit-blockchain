/**
 * REST API Entry Point
 *
 * Exports functions to start/stop the REST server:
 * - External server: P2P communication between accountable nodes (0.0.0.0:publicPort)
 */

export { startExternalServer, stopExternalServer } from './external';
