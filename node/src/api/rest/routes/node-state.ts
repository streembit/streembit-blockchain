import nodeEvents, { NODE_EVENTS } from '../../../common/services/nodeevents';
import type { BlockNotApplied, ValidatorAvailability } from '../../../common/types/nodeTypes';

/**
 * What the routes report about this node's validator work. A route does not know which module holds it: it asks
 * with a node event and the module that holds it answers through the callback. When nobody listens the node has
 * no such module running (a validator has no validator service, the Accountable Node has no validator node), and
 * the answer is null.
 */

/** The next block of the Accountable Node this validator could not apply; null while it applies blocks, and on a node that is not a validator */
export function askBlockNotApplied(): Promise<BlockNotApplied | null> {
    return new Promise<BlockNotApplied | null>((resolve) => {
        if (!nodeEvents.emit(NODE_EVENTS.NOT_APPLIED_REQUEST, resolve)) {
            resolve(null);
        }
    });
}

/** The availability of the validators; null on a node where the validator service does not run */
export function askValidatorAvailability(): Promise<ValidatorAvailability | null> {
    return new Promise<ValidatorAvailability | null>((resolve) => {
        if (!nodeEvents.emit(NODE_EVENTS.VALIDATOR_AVAILABILITY_REQUEST, resolve)) {
            resolve(null);
        }
    });
}
