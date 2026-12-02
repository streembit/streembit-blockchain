// tests/unit/node/common/services/cluster.test.ts
// Verifies the cluster service: the status a machine starts with, and what joinCluster announces through the status
// event. A machine of the Accountable Node without a cluster section is the active one and joinCluster announces
// it; a machine with a cluster section stays standby and nothing is announced; a validator has no status.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { GetNodeIdentity } from '../../../../../node/src/common/services/config';
import { initCluster, joinCluster, onNodeStatusChange, getNodeStatus, requireActive, NodeStatus, NotActiveError } from '../../../../../node/src/common/services/cluster';

// One listener for the whole file: the service keeps every registered listener
const announced: NodeStatus[] = [];
onNodeStatusChange(status => { announced.push(status); });

// A validator's config must name an Accountable Node peer
const CREATOR_PEER = { nodeId: 'creator-node', name: 'Creator Node', roles: ['creator', 'public'], baseUrl: 'http://127.0.0.1:19960', publicKey: '02aa' };

describe('Cluster service on a machine of the Accountable Node without a cluster section', () => {
    beforeAll(async () => {
        setupTests('cluster-single');
        await initCluster();
    });

    afterAll(() => cleanupTestEnvironment('cluster-single'));

    it('starts active and announces nothing before the node joins the cluster', () => {
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(announced).toHaveLength(0);
        expect(() => requireActive()).not.toThrow();
    });

    it('joinCluster announces active to a registered listener, once', async () => {
        await joinCluster();
        expect(announced).toEqual([NodeStatus.ACTIVE]);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
    });

    it('every registered listener is called', async () => {
        const second: NodeStatus[] = [];
        onNodeStatusChange(status => { second.push(status); });
        announced.length = 0;
        await joinCluster();
        expect(announced).toEqual([NodeStatus.ACTIVE]);
        expect(second).toEqual([NodeStatus.ACTIVE]);
    });
});

describe('Cluster service on a machine of the Accountable Node with a cluster section', () => {
    beforeAll(async () => {
        // The cluster's machines authenticate under the node's own id, so the node is in its own peers list
        setupTests('cluster-standby');
        const identity = GetNodeIdentity();
        initTestConfig('cluster-standby', {
            peers: [{ nodeId: identity.nodeId, name: 'this Accountable Node', roles: ['creator'], baseUrl: 'http://127.0.0.1:19961', publicKey: identity.publicKey }],
            cluster: [{ url: 'http://127.0.0.1:19961', self: true }, { url: 'http://127.0.0.1:1' }]
        });
        await initCluster();
    });

    afterAll(() => cleanupTestEnvironment('cluster-standby'));

    it('starts standby, and joinCluster announces nothing', async () => {
        announced.length = 0;
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        await joinCluster();
        expect(announced).toHaveLength(0);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
    });

    it('requireActive throws the refusal for the client, without details', () => {
        let thrown: unknown = null;
        try {
            requireActive();
        } catch (error) {
            thrown = error;
        }
        expect(thrown instanceof NotActiveError).toBe(true);
        expect((thrown as NotActiveError).code).toBe('ERR_NOT_INITIALIZED');
        expect((thrown as NotActiveError).context).toEqual({});
    });
});

describe('Cluster service on a validator', () => {
    beforeAll(async () => {
        setupTests('cluster-validator', { role: 'validator', peers: [CREATOR_PEER] });
        await initCluster();
    });

    afterAll(() => cleanupTestEnvironment('cluster-validator'));

    it('has no status, and joinCluster announces nothing', async () => {
        announced.length = 0;
        expect(getNodeStatus()).toBe(null);
        await joinCluster();
        expect(announced).toHaveLength(0);
        expect(getNodeStatus()).toBe(null);
    });
});
