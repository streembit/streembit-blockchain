/**
 * Cluster service: the status of this machine in the Accountable Node's cluster, held in memory.
 *
 * MOCK: the status is set once at start and nothing changes it yet. The operator command and the lease will
 * change it; getNodeStatus stays as it is for its callers.
 */

import { IsCreatorIdentity, ClusterMachines } from './config';
import { AppError, ErrorCode } from '../errors';

/** The status of a machine of the Accountable Node: the active machine produces the blocks, a standby machine receives them */
export enum NodeStatus {
    ACTIVE = 'active',
    STANDBY = 'standby'
}

let initialized = false;
// null on a validator: it is not a machine of an Accountable Node's cluster and has no status
let status: NodeStatus | null = null;

/**
 * Set the status the machine starts with: a machine of the Accountable Node with a cluster section starts
 * standby, one without a cluster section is active. A validator has no status.
 */
export async function initCluster(): Promise<void> {
    status = IsCreatorIdentity() ? (ClusterMachines().length > 0 ? NodeStatus.STANDBY : NodeStatus.ACTIVE) : null;
    initialized = true;
}

/**
 * The status of this machine at this moment; null on a validator. A caller that needs the active machine
 * compares with NodeStatus.ACTIVE, never with "not STANDBY", which is also true on a validator.
 */
export function getNodeStatus(): NodeStatus | null {
    if (!initialized) {
        throw new Error('Cluster service not initialized');
    }
    return status;
}

/**
 * Thrown by requireActive: this machine is not the active one at this moment. It carries no context, and its text
 * is for the client: whether a machine is active or standby is internal, the client is told to send the request
 * again. Code inside the node recognises the refusal by this type.
 */
export class NotActiveError extends AppError {
    constructor() {
        super(ErrorCode.ERR_NOT_INITIALIZED, 'The node is not accepting requests at the moment; send the request again');
        this.name = 'NotActiveError';
    }
}

/**
 * Throws unless this machine is the active one at this moment. The one rule for everything that only the active
 * machine does: a write route refuses its request with it (HTTP 503), the creator engine drops the set in work.
 */
export function requireActive(): void {
    if (getNodeStatus() !== NodeStatus.ACTIVE) {
        throw new NotActiveError();
    }
}
