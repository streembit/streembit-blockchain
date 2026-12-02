/**
 * Cluster service: the status of this machine in the Accountable Node's cluster, held in memory.
 *
 * MOCK: the status is set once at start and nothing changes it yet. The operator command and the lease will
 * change it; getNodeStatus stays as it is for its callers.
 */

import { IsCreatorIdentity, ClusterMachines } from './config';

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
