// tests/unit/node/common/services/cluster.test.ts
// Verifies the cluster service: the status a machine starts with, and what joinCluster does. Every machine of the
// Accountable Node starts standby; joinCluster makes the one without a cluster section active and announces it
// through the status event; a machine with a cluster section stays standby and nothing is announced; a validator
// has no status. makeActive and makeStandby, the operator's commands, change the status of any machine of the
// Accountable Node and announce a change once; on a validator they are refused.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { GetNodeIdentity } from '../../../../../node/src/common/services/config';
import { initCluster, joinCluster, makeActive, makeStandby, onNodeStatusChange, getNodeStatus, requireActive, NodeStatus, NotActiveError } from '../../../../../node/src/common/services/cluster';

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

    it('starts standby, refuses what only the active machine does, and announces nothing before it joins', () => {
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toHaveLength(0);
        expect(() => requireActive()).toThrow();
    });

    it('joinCluster makes it active and announces that to every registered listener, once', async () => {
        const second: NodeStatus[] = [];
        onNodeStatusChange(status => { second.push(status); });
        await joinCluster();
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(announced).toEqual([NodeStatus.ACTIVE]);
        expect(second).toEqual([NodeStatus.ACTIVE]);
        expect(() => requireActive()).not.toThrow();
    });

    it('a second joinCluster on the active machine announces nothing', async () => {
        announced.length = 0;
        await joinCluster();
        expect(announced).toHaveLength(0);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
    });

    it('makeStandby and makeActive change the status and announce each change once', async () => {
        announced.length = 0;
        expect(await makeStandby()).toBe(NodeStatus.STANDBY);
        expect(await makeStandby()).toBe(NodeStatus.STANDBY);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toEqual([NodeStatus.STANDBY]);
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(announced).toEqual([NodeStatus.STANDBY, NodeStatus.ACTIVE]);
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

    it('makeActive makes a machine with a cluster section active, which joinCluster does not', async () => {
        announced.length = 0;
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(announced).toEqual([NodeStatus.ACTIVE]);
        expect(() => requireActive()).not.toThrow();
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

    it('makeActive and makeStandby are refused and announce nothing', async () => {
        announced.length = 0;
        for (const change of [makeActive, makeStandby]) {
            let code = '';
            try {
                await change();
            } catch (error) {
                code = (error as { code?: string }).code ?? '';
            }
            expect(code).toBe('ERR_FORBIDDEN');
        }
        expect(announced).toHaveLength(0);
        expect(getNodeStatus()).toBe(null);
    });
});
