/*
    File to implement node specific local types that do not fit for sreembit-bc-types, but are used in multiple places in the node code. 
*/

import type { RequestFailure } from 'streembit-bc-events';
import type { DetachedSignatures, SetAttestation, Transaction } from 'streembit-bc-types';

/**
 * The set request the Accountable Node sends to a validator: the transactions in their compact form, and beside
 * them, in one collection, the public keys and signatures of their signers.
 */
export interface SetRequestPayload {
    setNumber: number;
    parentHash: string;
    transactions: Transaction[];
    detached: DetachedSignatures;
    creatorId: string;
    validatorId: string;
}

/**
 * The validator's reply to a set: the attestation in its compact form with, beside it, the public key and the
 * signatures of the validator, or the reason there is none. reasons: the validator's reason per transaction it
 * found invalid, by txid; unsigned, for the creator's mismatch alarm only.
 */
export type SetReplyPayload =
    | { success: true; attestation: SetAttestation; detached: DetachedSignatures; reasons?: Record<string, string> }
    | RequestFailure;

/** The next block of the Accountable Node that a validator could not apply: its height, its hash and why */
export interface BlockNotApplied {
    height: number;
    hash: string;
    reason: string;
}

export interface SetCounters {
    // Sets that received an attestation
    attested: number;
    // Sets that failed after every attempt
    failed: number;
}


/** A validator that cannot apply the creator's next block, as its /p2p/latest reply reports it: that block's height, hash and the reason */
export interface ValidatorNotApplying extends BlockNotApplied {
    validatorId: string;
}

/** A network validator's state: in set selection, or out because it did not answer, its verdicts disagreed, or it reported a block it cannot apply */
export type ValidatorState = 'available' | 'unavailable' | 'excluded' | 'unable-to-apply-block';

/** One network validator as the status route reports it: its state, since when (ms epoch), the height its last probe reported, and its last answer */
export interface ValidatorStatus {
    validatorId: string;
    state: ValidatorState;
    since: number;
    height: number | null;
    lastContact: number | null;
}


/**
 * Availability of the network validators, reported by the public status route: how many are known, the
 * configured minimum, the ids of those currently unavailable, the ids excluded from set selection after a
 * disagreement, those unable to apply a block with the block and the reason their probe reply carries, every validator's
 * state with its timing, and the set counters, so one monitor on the creator sees which validator is out,
 * since when, and why
 */
export interface ValidatorAvailability {
    total: number;
    // consensus.minValidators: below it a validator outage is logged at error; it never stops block production
    minimum: number;
    unavailable: string[];
    disagreed: string[];
    notApplied: ValidatorNotApplying[];
    states: ValidatorStatus[];
    sets: SetCounters;
}