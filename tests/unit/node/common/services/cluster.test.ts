// tests/unit/node/common/services/cluster.test.ts
// Verifies the cluster service: the status a machine starts with, and what joinCluster does. Every machine of the
// Accountable Node starts standby; joinCluster makes the one without a cluster section active and announces it
// through the status event; a machine with a cluster section stays standby and nothing is announced; a validator
// has no status. makeActive and makeStandby, the operator's commands, change the status of any machine of the
// Accountable Node and announce a change once; on a validator they are refused. Before a machine becomes active
// by makeActive the service asks for a catch-up through an event with a callback: with no module subscribed it is
// refused at once, a failed answer leaves the machine standby, and only a successful answer sets the status. A
// listener of the test stands in for the block transport, which answers the request in the node.
// An active machine leaves that role in order: makeStandby and leaveCluster ask with the leave-active request and
// the machine stays active until the answer; with nobody listening it is standby at once.
// With an etcd section the lease decides: joinCluster starts the campaign and the machine stays standby until it
// holds the lease, makeActive is refused, and leaveCluster ends the campaign. The etcd members of the test are
// addresses nothing listens on; a machine that wins and loses the lease is verified on the devnet, with etcd running.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, initTestConfig, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { createKeyPair, encodePublicKey } from 'streembit-bc-sdk';
import { SCHEME_ED25519_MLDSA65 } from 'streembit-bc-types';
import { GetNodeIdentity } from '../../../../../node/src/common/services/config';
import { initCluster, joinCluster, leaveCluster, makeActive, makeStandby, getNodeStatus, requireActive, NodeStatus, NotActiveError } from '../../../../../node/src/common/services/cluster';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';

// One listener for the whole file: the service keeps every registered listener
const announced: NodeStatus[] = [];
nodeEvents.on(NODE_EVENTS.STATUS_CHANGED, status => { announced.push(status); });

// The stand-in for the block transport: subscribed by the test that needs it first, then answering every request
// with the current answer
let catchUpRequests = 0;
let catchUpFailure: string | null = null;
function subscribeCatchUp(): void {
    nodeEvents.on(NODE_EVENTS.CATCHUP_REQUEST, (done) => {
        catchUpRequests += 1;
        if (catchUpFailure) {
            done(new Error(catchUpFailure));
        } else {
            done(null, 7);
        }
    });
}

async function codeAndMessage(fn: () => Promise<unknown>): Promise<{ code: string; message: string }> {
    try {
        await fn();
    } catch (error) {
        return { code: (error as { code?: string }).code ?? '', message: error instanceof Error ? error.message : String(error) };
    }
    return { code: '', message: '' };
}

// A validator's config must name an Accountable Node peer
const CREATOR_PEER = { nodeId: 'creator-node', name: 'Creator Node', roles: ['creator', 'public'], baseUrl: 'http://127.0.0.1:19960', publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };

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
        nodeEvents.on(NODE_EVENTS.STATUS_CHANGED, status => { second.push(status); });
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

    it('makeStandby changes the status and announces the change once', async () => {
        announced.length = 0;
        expect(await makeStandby()).toBe(NodeStatus.STANDBY);
        expect(await makeStandby()).toBe(NodeStatus.STANDBY);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toEqual([NodeStatus.STANDBY]);
    });

    it('makeActive is refused at once while no module is subscribed to the catch-up request', async () => {
        announced.length = 0;
        const refused = await codeAndMessage(makeActive);
        expect(refused.code).toBe('ERR_NOT_INITIALIZED');
        expect(refused.message).toContain('No module answers the catch-up request');
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toHaveLength(0);
    });

    it('a failed catch-up leaves the machine standby, announces nothing, and the error says why', async () => {
        subscribeCatchUp();
        catchUpFailure = 'at height 3, below height 5 reported by http://127.0.0.1:1';
        const refused = await codeAndMessage(makeActive);
        expect(catchUpRequests).toBe(1);
        expect(refused.code).toBe('ERR_SYNC_FAILED');
        expect(refused.message).toContain('stays standby: at height 3, below height 5');
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toHaveLength(0);
    });

    it('a successful catch-up makes the machine active and announces it once; an active machine asks for no catch-up', async () => {
        catchUpFailure = null;
        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        expect(catchUpRequests).toBe(2);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(announced).toEqual([NodeStatus.ACTIVE]);

        expect(await makeActive()).toBe(NodeStatus.ACTIVE);
        expect(catchUpRequests).toBe(2);
        expect(announced).toEqual([NodeStatus.ACTIVE]);
    });
});

describe('Cluster service on a machine of the Accountable Node with a cluster section', () => {
    beforeAll(async () => {
        // The cluster's machines authenticate under the node's own id, so the node is in its own peers list
        setupTests('cluster-standby');
        const identity = GetNodeIdentity();
        initTestConfig('cluster-standby', {
            peers: [{ nodeId: identity.nodeId, name: 'this Accountable Node', roles: ['creator'], baseUrl: 'http://127.0.0.1:19961', publicKey: encodePublicKey(identity.publicKey) }],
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

describe('Cluster service on a machine of the Accountable Node with an etcd section', () => {
    beforeAll(async () => {
        setupTests('cluster-etcd');
        const identity = GetNodeIdentity();
        initTestConfig('cluster-etcd', {
            peers: [{ nodeId: identity.nodeId, name: 'this Accountable Node', roles: ['creator'], baseUrl: 'http://127.0.0.1:19962', publicKey: encodePublicKey(identity.publicKey) }],
            cluster: [{ url: 'http://127.0.0.1:19962', self: true }, { url: 'http://127.0.0.1:1' }],
            // No etcd member listens there: the campaign cannot be won
            etcd: { hosts: ['http://127.0.0.1:1'], leaseSeconds: 3 }
        });
        await initCluster();
    });

    afterAll(async () => {
        await leaveCluster();
        cleanupTestEnvironment('cluster-etcd');
    });

    it('joinCluster starts the campaign and the machine stays standby while it does not hold the lease', async () => {
        announced.length = 0;
        await joinCluster();
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toHaveLength(0);
        expect(() => requireActive()).toThrow();
    });

    it('makeActive is refused: the lease decides; no catch-up is asked for and nothing is announced', async () => {
        const requestsBefore = catchUpRequests;
        const refused = await codeAndMessage(() => makeActive());
        expect(refused.code).toBe('ERR_FORBIDDEN');
        expect(refused.message).toContain('The etcd lease decides which machine is active');
        expect(catchUpRequests).toBe(requestsBefore);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toHaveLength(0);
    });

    it('makeStandby on a standby machine changes nothing, and leaveCluster ends the campaign', async () => {
        expect(await makeStandby()).toBe(NodeStatus.STANDBY);
        expect(announced).toHaveLength(0);
        await leaveCluster();
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
    });
});

describe('Cluster service: an active machine leaves that role in order', () => {
    // The stand-in for the engine service: it holds the answer until the test gives it
    let held: (() => void) | null = null;
    const hold = (done: () => void): void => { held = done; };

    beforeAll(async () => {
        setupTests('cluster-leave');
        await initCluster();
        await joinCluster();
    });

    afterAll(() => {
        nodeEvents.off(NODE_EVENTS.LEAVE_ACTIVE_REQUEST, hold);
        cleanupTestEnvironment('cluster-leave');
    });

    it('makeStandby keeps the machine active until the request is answered, then it is standby', async () => {
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        nodeEvents.on(NODE_EVENTS.LEAVE_ACTIVE_REQUEST, hold);
        announced.length = 0;

        let returned: NodeStatus | null = null;
        const leaving = makeStandby().then(status => { returned = status; });
        await Promise.resolve();
        expect(held).not.toBe(null);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(() => requireActive()).not.toThrow();
        expect(returned).toBe(null);
        expect(announced).toHaveLength(0);

        held!();
        await leaving;
        expect(returned).toBe(NodeStatus.STANDBY);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toEqual([NodeStatus.STANDBY]);
    });

    it('a standby machine asks nothing', async () => {
        held = null;
        expect(await makeStandby()).toBe(NodeStatus.STANDBY);
        expect(held).toBe(null);
    });

    it('leaveCluster asks the same request and the machine is standby after the answer', async () => {
        await joinCluster();
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        held = null;
        const leaving = leaveCluster();
        await Promise.resolve();
        expect(held).not.toBe(null);
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        held!();
        await leaving;
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
    });

    it('with nobody listening the machine is standby at once', async () => {
        nodeEvents.off(NODE_EVENTS.LEAVE_ACTIVE_REQUEST, hold);
        await joinCluster();
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(await makeStandby()).toBe(NodeStatus.STANDBY);
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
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

    it('makeActive and makeStandby are refused, ask for no catch-up and announce nothing', async () => {
        announced.length = 0;
        const requestsBefore = catchUpRequests;
        for (const change of [makeActive, makeStandby]) {
            let code = '';
            try {
                await change();
            } catch (error) {
                code = (error as { code?: string }).code ?? '';
            }
            expect(code).toBe('ERR_FORBIDDEN');
        }
        expect(catchUpRequests).toBe(requestsBefore);
        expect(announced).toHaveLength(0);
        expect(getNodeStatus()).toBe(null);
    });
});
