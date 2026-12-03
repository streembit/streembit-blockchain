// tests/unit/node/common/services/nodeevents.test.ts
// Verifies the node events, the emitter of the events that stay inside the node: a listener receives what is
// emitted, every listener of an event is called, emit reports whether anyone listens (the module that asks with a
// callback relies on it), a callback passed with an event comes back to the module that emitted it, once fires
// one time, and off removes a listener.

import { describe, it, expect } from '../../../../helper';
import nodeEvents, { NODE_EVENTS, type CatchUpDone } from '../../../../../node/src/common/services/nodeevents';
import { NodeStatus } from '../../../../../node/src/common/services/cluster';

describe('Node events', () => {
    it('emit reports false while nobody listens, and true once a listener is there', () => {
        expect(nodeEvents.emit(NODE_EVENTS.STATUS_CHANGED, NodeStatus.ACTIVE)).toBe(false);
        const listener = (): void => undefined;
        nodeEvents.on(NODE_EVENTS.STATUS_CHANGED, listener);
        expect(nodeEvents.emit(NODE_EVENTS.STATUS_CHANGED, NodeStatus.ACTIVE)).toBe(true);
        nodeEvents.off(NODE_EVENTS.STATUS_CHANGED, listener);
        expect(nodeEvents.emit(NODE_EVENTS.STATUS_CHANGED, NodeStatus.ACTIVE)).toBe(false);
    });

    it('every listener of an event receives what is emitted, in the order they subscribed', () => {
        const received: string[] = [];
        const first = (status: NodeStatus): void => { received.push(`first:${status}`); };
        const second = (status: NodeStatus): void => { received.push(`second:${status}`); };
        nodeEvents.on(NODE_EVENTS.STATUS_CHANGED, first);
        nodeEvents.on(NODE_EVENTS.STATUS_CHANGED, second);
        nodeEvents.emit(NODE_EVENTS.STATUS_CHANGED, NodeStatus.STANDBY);
        expect(received).toEqual(['first:standby', 'second:standby']);
        nodeEvents.off(NODE_EVENTS.STATUS_CHANGED, first);
        nodeEvents.off(NODE_EVENTS.STATUS_CHANGED, second);
    });

    it('a listener of one event is not called for another', () => {
        let statusCalls = 0;
        const listener = (): void => { statusCalls += 1; };
        nodeEvents.on(NODE_EVENTS.STATUS_CHANGED, listener);
        expect(nodeEvents.emit(NODE_EVENTS.CATCHUP_REQUEST, () => undefined)).toBe(false);
        expect(statusCalls).toBe(0);
        nodeEvents.off(NODE_EVENTS.STATUS_CHANGED, listener);
    });

    it('a callback passed with an event comes back to the module that emitted it', () => {
        const answer = (done: CatchUpDone): void => { done(null, 42); };
        nodeEvents.on(NODE_EVENTS.CATCHUP_REQUEST, answer);
        let answered: { error: Error | null; height?: number } | null = null;
        nodeEvents.emit(NODE_EVENTS.CATCHUP_REQUEST, (error, height) => { answered = { error, height }; });
        expect(answered).toEqual({ error: null, height: 42 });
        nodeEvents.off(NODE_EVENTS.CATCHUP_REQUEST, answer);
    });

    it('once fires one time', () => {
        let calls = 0;
        nodeEvents.once(NODE_EVENTS.STATUS_CHANGED, () => { calls += 1; });
        nodeEvents.emit(NODE_EVENTS.STATUS_CHANGED, NodeStatus.ACTIVE);
        nodeEvents.emit(NODE_EVENTS.STATUS_CHANGED, NodeStatus.ACTIVE);
        expect(calls).toBe(1);
    });
});
