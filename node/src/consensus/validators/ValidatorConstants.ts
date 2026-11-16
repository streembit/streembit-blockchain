/**
 * Validator Communication Constants
 * Shared between ValidatorNode (set responder) and ValidatorManager (requester)
 *
 * Availability is binary: a network validator is available or not.
 * - Under load the sets are the liveness signal: a set attempt that cannot reach the validator (connection
 *   refused or reset, no answer by the set deadline) takes it out of set selection at once; any other failed
 *   attempt (an HTTP error, a refused reply, a bad attestation) starts one immediate probe, and the probe decides
 * - An available validator is probed via its /p2p/latest endpoint only when nothing was heard from it for
 *   PROBE_INTERVAL_MS, so a validator that attests sets is never probed on top of them
 * - A validator that is out (unavailable, excluded or halted) is probed every PROBE_RETRY_MS, so it returns, or
 *   is readmitted, within that time of answering again
 * The set deadline comes from the config's sets section (SetDeadlineMs: setTimeoutMs plus setTxBudgetMs per transaction), so a reload can change it.
 */

// The manager's tick: every tick, the validators that are due are probed
export const PROBE_TICK_MS = 1_000;

// An available validator is probed when nothing was heard from it (a probe answer or an attested set) for this long
export const PROBE_INTERVAL_MS = 5_000;

// A validator that is out is probed this often until it answers
export const PROBE_RETRY_MS = 2_000;

// Timeout for a liveness probe request
export const PROBE_TIMEOUT_MS = 3_000;

// Candidates tried for one set before the set fails; capped at the number of available candidates
export const SET_MAX_ATTEMPTS = 3;

// While no validator is available, one summary line with the refused set count per this interval
export const NO_VALIDATOR_REPORT_MS = 30_000;
