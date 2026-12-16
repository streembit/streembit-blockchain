/**
 * Node events: the events of this node that stay inside it.
 *
 * A module that has something to announce, or something to ask, emits an event here; a module that reacts
 * subscribes here. Neither imports the other: both import this file, which imports no module of the node. The
 * events of the smart contracts and the shared protocol events are not here; they are in streembit-bc-events.
 *
 * The shape is that of the shared event bus: NODE_EVENTS names the events, NodeEvents gives each its listener's
 * signature, and nodeEvents is the one emitter, typed by that map.
 *
 * An event that asks for something carries a callback as its last argument. The module that answers calls it
 * exactly once, on success and on failure. emit returns false when nobody listens, so the module that asks can
 * tell at once that no answer will come.
 */

import { EventEmitter } from 'node:events';
import type { NodeStatus } from './cluster';
import type { InboundBlockEnvelope } from '../../consensus/engine/Engine';
import type { BlockNotApplied, SetRequestPayload, SetReplyPayload, ValidatorAvailability } from '../types/nodeTypes';
import type { TransactionSubmission } from 'streembit-bc-types';

export const NODE_EVENTS = {
    /**
     * This machine of the Accountable Node became active or standby. Emitted by the cluster service, the only
     * module that changes the status. The application start listens and starts or stops the services that only
     * the active machine runs.
     */
    STATUS_CHANGED: 'node:status-changed',

    /**
     * This machine is about to become active and must first be at the height of the other machines of its
     * cluster. Emitted by the cluster service, which sets the status only after a successful answer. The block
     * transport answers through the callback.
     */
    CATCHUP_REQUEST: 'node:catchup-request',

    /**
     * This machine is about to stop being the active one by its own choice: the operator's set-standby, or the
     * stop of the process. Emitted by the cluster service, which keeps the machine active, and holds the lease,
     * until the answer. The engine service answers through the callback once the set in work is finished and no
     * further set is started, so the last block is written and sent as the active machine's.
     */
    LEAVE_ACTIVE_REQUEST: 'node:leave-active-request',

    /**
     * A block arrived from a peer: pushed to the publish route, or pulled by the block transport's catch-up.
     * Emitted by the network side, which does nothing with the block but hand it over. The engine service
     * answers through the callback once the block is written, or with the error that says why it was not; the
     * network side answers its peer from that.
     */
    BLOCK_RECEIVED: 'node:block-received',

    /**
     * A block arrived that is more than one ahead of this node's chain, so blocks are missing in between.
     * Emitted by the engine that received the block. The block transport listens and starts a catch-up round at once.
     */
    BLOCK_GAP: 'node:block-gap',

    /**
     * A validator has the next block of the Accountable Node and could not apply it, for whatever reason: the
     * replay, the state hash, a signature, the parent or the format. Emitted by the validator engine at every
     * failed try. The validator node listens: it attests no set until that block is written, and reports the
     * failure in its tip reply and on its status route.
     */
    BLOCK_NOT_APPLIED: 'node:block-not-applied',

    /**
     * A set arrived from the Accountable Node on the set route of a validator. Emitted by the route, which does
     * nothing with the set but hand it over. The validator node checks the set and answers through the callback
     * with the reply the route sends back: the attestation, or the reason there is none.
     */
    SET_RECEIVED: 'node:set-received',

    /**
     * A route asks which block of the Accountable Node this validator could not apply, for the tip reply and
     * the status route. The validator node answers through the callback: the block, or null while it applies blocks.
     */
    NOT_APPLIED_REQUEST: 'node:not-applied-request',

    /**
     * The status route asks for the availability of the validators. The validator service, which runs on the
     * active machine of the Accountable Node, answers through the callback.
     */
    VALIDATOR_AVAILABILITY_REQUEST: 'node:validator-availability-request',

    /**
     * A peer refused a block this node sent it. Emitted by the peer mesh, for a peer that is not a machine of
     * this node's cluster, with the error code of the refusal when the peer sent one. The validator service
     * listens: a validator whose chain the block did not apply on is taken out of set selection.
     */
    BLOCK_REFUSED_BY_PEER: 'node:block-refused-by-peer',

    /**
     * A signed transaction is handed to the pool: the transaction in its compact form with the public keys and
     * signatures of its signers beside it. Emitted by submitToPool, for a transaction of the public route and for
     * one this node built. The pool listens and admits it. The answer comes on the transaction response event:
     * the engine answers with the txid, the pool's own refusal with the request id.
     */
    TRANSACTION_SUBMIT: 'node:transaction-submit'
} as const;

/** The answer to a catch-up request: an error when the machine could not catch up, otherwise the height it is at */
export type CatchUpDone = (error: Error | null, height?: number) => void;

/** The answer to a leave-active request: called when the set in work is finished and no further set is started */
export type LeaveActiveDone = () => void;

/** The answer to a received block: null when the block is written (or was already there), otherwise the error */
export type BlockReceivedDone = (error: Error | null) => void;

/** The answer to a received set: the reply the set route sends back */
export type SetReceivedDone = (reply: SetReplyPayload) => void;

/** The answer to the question which block could not be applied: the block, or null while the validator applies blocks */
export type NotAppliedDone = (failure: BlockNotApplied | null) => void;

/** The answer to the question how available the validators are */
export type ValidatorAvailabilityDone = (availability: ValidatorAvailability) => void;

/** The listener of each node event */
export interface NodeEvents {
    [NODE_EVENTS.STATUS_CHANGED]: (status: NodeStatus) => void;
    [NODE_EVENTS.CATCHUP_REQUEST]: (done: CatchUpDone) => void;
    [NODE_EVENTS.LEAVE_ACTIVE_REQUEST]: (done: LeaveActiveDone) => void;
    [NODE_EVENTS.BLOCK_RECEIVED]: (envelope: InboundBlockEnvelope, done: BlockReceivedDone) => void;
    [NODE_EVENTS.BLOCK_GAP]: () => void;
    [NODE_EVENTS.BLOCK_NOT_APPLIED]: (failure: BlockNotApplied) => void;
    [NODE_EVENTS.SET_RECEIVED]: (request: SetRequestPayload, done: SetReceivedDone) => void;
    [NODE_EVENTS.NOT_APPLIED_REQUEST]: (done: NotAppliedDone) => void;
    [NODE_EVENTS.VALIDATOR_AVAILABILITY_REQUEST]: (done: ValidatorAvailabilityDone) => void;
    [NODE_EVENTS.BLOCK_REFUSED_BY_PEER]: (peerId: string, height: number, reason: string, code: string | undefined) => void;
    [NODE_EVENTS.TRANSACTION_SUBMIT]: (requestId: string, submission: TransactionSubmission, txId: string) => void;
}

class NodeEventEmitter extends EventEmitter {
    override emit<K extends keyof NodeEvents>(event: K, ...args: Parameters<NodeEvents[K]>): boolean {
        return super.emit(event, ...args);
    }

    override on<K extends keyof NodeEvents>(event: K, listener: NodeEvents[K]): this {
        return super.on(event, listener);
    }

    override once<K extends keyof NodeEvents>(event: K, listener: NodeEvents[K]): this {
        return super.once(event, listener);
    }

    override off<K extends keyof NodeEvents>(event: K, listener: NodeEvents[K]): this {
        return super.off(event, listener);
    }
}

const nodeEvents = new NodeEventEmitter();

export default nodeEvents;
