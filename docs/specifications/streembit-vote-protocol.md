# Streembit Vote Protocol
Working Draft — Version 0.1

## 1. Purpose, Scope and Participants

### 1.1 Purpose

The Streembit Vote Protocol is a general protocol for creating ballots, establishing voting entitlement, recording votes and producing verifiable results.

It covers community, educational, gaming, corporate and political voting: a street deciding on a playground upgrade, a school class choosing a trip destination, a gaming community voting on game features, shareholders voting on governance matters, an association or party electing officers or adopting positions. National elections are a later application (Section 1.8).

These cases differ in who is eligible, how eligibility is established and how much a vote may reveal. They share the same core: a ballot, an electorate, at most one counted submission per entitlement, a deterministic count and an immutable result. The protocol therefore defines one ballot model whose policy selects the eligibility, privacy and counting rules appropriate to each case.

### 1.2 Scope

The protocol covers ballot policy, the eligible electorate and its weights, vote submission, counting, result publication and the preserved history of each ballot.

A ballot comprises its policy, its electorate, the votes accepted and its result. Each ballot MUST bind the result to the exact policy and electorate under which it was conducted.

The protocol distinguishes:

- What the organizer defined (the policy).
- What the eligibility authority confirmed (the electorate and its weights).
- What each voter submitted.
- What the blockchain counted and recorded.

The protocol records decisions; it does not execute them. Whether a result is binding, and how it is acted upon, is determined outside the protocol by the organization that conducted the ballot.

Ballotee and other applications provide the user interface: ballot design, voter invitation, vote preparation and result presentation. The protocol defines what such applications submit and what the blockchain guarantees about it.

### 1.3 Participants

**Organizers** define the ballot and its rules by publishing its policy.

**Eligibility authorities**, named in the policy, confirm who may vote and with what weight. A teacher confirms the pupils of a class, an association its members, a company its holders of record. The eligibility authority may be the organizer or a separate party. The eligibility authority is accountable for the electorate; the protocol records what it confirmed and does not verify real-world entitlement itself.

**Voters** are the members of a ballot's electorate. Each entitlement binds one voting key to one voter and, where the policy provides, to a voting weight. Voters submit their choices with the confirmed key.

**Accountable Nodes** provide confidentiality services for sealed ballots: holding the ballot's private decryption key confidential while voting is in progress and publishing it after the ballot closes. In this version that is their only role; identity assurance of voters is applied by the eligibility authority, and Accountable Node identity attestation of voters is not part of this protocol.

**Verifiers** are anyone. They check the recorded policy, electorate, votes and result against the protocol's rules and recompute the count.

**Consensus participants** retain their ordinary system duties. The protocol assigns them no voting-specific role.

### 1.4 Ballot Policy

A ballot's policy defines: the question and its options; the voting method (single choice in this version; multiple and ranked choice are later methods); the decision type (choosing among options or approving a proposal); eligibility requirements and the named eligibility authority; whether and how entitlements are weighted; opening and closing times; quorum; approval thresholds; tie treatment; whether abstention is recorded; whether a voter may replace a submitted vote before close; the privacy profile (Section 1.6); the treatment of a ballot that cannot be counted (Section 1.7); and the cancellation rule.

Every rule that affects voting or counting MUST be fixed before voting opens. A ballot whose rules must change MUST be cancelled, where cancellation is still permitted under its cancellation rule, and a new ballot created. A closed ballot retains its recorded history; changed rules always require a new ballot.

**Cancellation.** The policy MUST fix who may cancel the ballot, under what conditions and until when. Cancellation MUST NOT be possible after the ballot closes, and a policy MAY exclude it once voting has opened. A cancellation is recorded with the ballot, naming the cancelling party and the stated reason; the votes already accepted remain in the ballot's history.

The electorate MUST be complete and confirmed before voting opens. A vote from a key not in the electorate MUST be rejected.

### 1.5 Foundational Requirements

- Only confirmed members of the electorate may vote.
- Each entitlement contributes at most one counted submission, weighted no more than its permitted weight.
- An accepted vote cannot be silently altered or removed. Where the policy permits replacement, a voter may replace their own vote before close; only the applicable vote counts, and the replaced vote remains in the ballot's history.
- Counting follows the published policy and is deterministic: given the policy, the electorate and the accepted votes, any party MUST obtain the same result.
- A recorded outcome is final. The protocol never reverses an outcome; a disputed ballot is addressed by conducting a new one.
- Results remain independently verifiable from the on-chain record alone.

### 1.6 Privacy and Verification

The protocol supports privacy profiles. Each profile explicitly states who can see individual choices, when choices and results become visible, and what evidence permits verification at each stage. Version 1 defines two:

**Public ballot.** Each vote is recorded in clear. Individual choices are visible to anyone, the count is observable while the ballot is in progress, and verification is by direct reading of the record.

**Sealed ballot.** The ballot has a key pair. Voters encrypt their choices with the public ballot key, recorded with the ballot before it opens; the assigned Accountable Nodes hold the private decryption key. Choices and partial counts remain hidden from the public while voting is in progress, for as long as the custodians keep the private key confidential; the custodians themselves are able to decrypt at any time, and doing so before close is a breach of their duty. After close, the Accountable Nodes publish the private key on-chain, the votes become readable and the count is performed on the recorded votes. Key custody follows the Accountable Node key-custody model of the Streembit Deed Protocol.

A sealed ballot provides delayed public visibility, not lasting secrecy. After key disclosure every choice is permanently linked to the voting key that cast it; the eligibility authority knows the persons behind the keys, and a key MAY be identifiable to others through the account that submitted it, its funding or its reuse. The on-chain electorate binds voting keys, not persons, and the mapping between keys and persons is held by the eligibility authority off-chain; this limits, but does not prevent, public linkage. A profile that conceals the link between voter and choice after disclosure requires a mechanism this version does not provide (Section 1.8). The fact that a key has voted is public in both profiles.

In every profile, a voter can verify that their own vote was recorded as submitted. In a public ballot any verifier can recompute the count at any time. In a sealed ballot the count can be recomputed only once the key is disclosed; before that, verifiers can check the policy, the electorate and the acceptance of votes, but not the tally.

### 1.7 Outcomes

A ballot ends in exactly one recorded outcome:

- **FINALIZED.** The ballot closed and the count was performed under its policy. The finalized result states, for a choosing ballot, the winning option, a tie, or that the threshold was not met; for an approving ballot, approved or not approved; and for either, that the quorum was not met or that there were no valid option votes. Each of these is a result; a tie, an unmet quorum or threshold, or a rejected proposal is a decision of the electorate, not a failure of the ballot.
- **CANCELLED.** The ballot was cancelled under its cancellation rule before close, or lapsed because it was not ready to open at its opening time. No count is performed.
- **UNCOUNTABLE.** The ballot closed but the count could not be performed: the private key of a sealed ballot was not published within the recovery time fixed by the policy.

The three are distinct records. A cancelled or uncountable ballot has no result; its policy, electorate and accepted votes remain in its history.

The treatment of votes that cannot be counted individually — an encrypted vote that does not decrypt to a valid choice, or a choice invalid under the policy — MUST be predetermined by the protocol and applied uniformly; such votes are recorded as rejected at counting and are excluded from the tally. Later sections define these rules.

### 1.8 Out of Scope

- General identity-verification procedures; the eligibility authority confirms entitlement, and Accountable Node identity attestation is specified by the system's attestation rules.
- Consensus, transaction processing and Accountable Node lifecycle.
- Application concerns: authentication of application users, voter invitation and notification, billing.
- Legal recognition of results, electoral disputes and enforcement of decisions.
- Lasting ballot secrecy: unlinkability of a choice from its voting key, and of a voting key from its voter, by cryptographic means (mixing, blind credentials). Version 1 offers delayed visibility only (Section 1.6).
- Coercion resistance and vote-buying countermeasures beyond what vote replacement provides.
- Delegation and proxy voting.
- Self-registration of voters; the electorate is confirmed by the eligibility authority.
- Multi-question ballots; a ballot has one question, and several questions are several ballots.
- National elections. Their requirements — universal identity assurance, anonymity, scale — need a dedicated profile before support is claimed.

The key boundary: the contract enforces the ballot's recorded rules; the named eligibility authority establishes real-world entitlement.

## 2. Definitions and Identifiers

### 2.1 Definitions

**Ballot.** One question with a fixed set of options, conducted under a policy among an electorate during a voting window, ending in exactly one outcome.

**Policy.** The signed terms of a ballot (Section 3). Fixed at creation; never modified.

**Organizer key.** The public key that signs the policy. The organizer is whoever holds that key; the protocol does not know who that is.

**Eligibility authority key.** The public key named in the policy that signs entitlement confirmations and the electorate freeze. It MAY be the same key as the organizer key.

**Entitlement.** A confirmed binding of one voting key to one ballot, with a weight. The electorate is the set of entitlements at freeze.

**Voting key.** The public key that signs a voter's votes. One entitlement per voting key per ballot.

**Weight.** A positive integer attached to an entitlement. In an unweighted ballot every weight is 1.

**Vote.** A message signed by a voting key that states a choice for a ballot at a revision. A vote is *accepted* when it is included on-chain with status `ACCEPTED`, *current* when it is the voter's highest accepted revision, and *counted* when it contributes to the tally.

**Choice.** An option index, or `ABSTAIN` where the policy permits abstention.

**Sealed vote.** A vote whose choice is encrypted to the public ballot key.

**Ballot key pair.** The key pair of a sealed ballot: the public ballot key, recorded before the ballot opens, and the private ballot key, published after close.

**Custodian.** An Accountable Node assigned by the policy to hold the private ballot key.

**Submitter.** The account that carries signed protocol messages to the chain and pays the transaction fee. Submitters have no protocol role.

**Tally.** For each option, the sum of the weights of the counted votes choosing it; plus the abstention total.

**Outcome.** The terminal record of a ballot: `FINALIZED`, `CANCELLED` or `UNCOUNTABLE` (Section 1.7).

All times are unsigned integer milliseconds. The contract's clock is the engine-provided `blockTimestamp`.

### 2.2 Identifiers

`H(x)` is the system hash of the canonical form of `x`.

**Policy hash.** `policyHash = H(policy)`, over the complete policy object of Section 3.1. It identifies the terms and nothing else.

**Ballot identifier.** `ballotId = H({ chainId, contract, purpose: "VOTE_BALLOT", policyHash })`. The ballot identifier, and the envelope of every signed message (Section 2.3), bind the chain and the contract; a ballot or message is valid on exactly one chain and one contract. Two ballots with the same terms have distinct identifiers only when the organizer uses different nonces; a policy whose `ballotId` already exists MUST be rejected.

**Entitlement.** An entitlement is identified by its voting key within its ballot. There is no separate entitlement identifier.

**Vote hash.** `voteHash = H(vote)`, over the signed vote object of Section 2.3, excluding the signature. It identifies a vote for duplicate detection and for verification by the voter.

**Canonical form.** Structured protocol data uses the shared Streembit canonical-form conventions. This protocol defines the accepted fields and enum values for each object; unknown fields and invalid values MUST be rejected. Protocol-specific points: option texts and the question are UTF-8 strings whose byte length is bounded (Section 3.1); weights, revisions, option indexes, times and counts are unsigned integers; keys, hashes and ciphertexts are lowercase hex strings.

### 2.3 Signed Messages

Actions that require authorization are carried as the signed messages below. Each message carries `chainId`, the contract address and a `purpose` string, is hashed in canonical form, and the hash is signed by the key authorized for that purpose. The contract verifies the signature against that key, looked up as the table states: organizer, authority and canceller keys in the policy, voting keys in the frozen electorate, custodian signing keys in the Accountable Node records. The submitting account is not consulted. Counting, finalization, the uncountable record and the lapse form of cancellation require no authorization; anyone may trigger them once their conditions hold.

| Purpose | Fields (besides `chainId`, `contract`, `purpose`) | Signer | Key looked up in |
|---|---|---|---|
| `VOTE_POLICY` | `policyHash` | organizer key | the policy |
| `VOTE_ENTITLEMENT` | `ballotId`, `votingKey`, `weight`, `revision` | eligibility authority key | the policy |
| `VOTE_FREEZE` | `ballotId`, `entitlementCount`, `totalWeight`, `electorateHash` | eligibility authority key | the policy |
| `VOTE_KEY_ACK` | `ballotId`, `ballotPublicKey` | a custodian's signing key | Accountable Node records |
| `VOTE_CAST` | `ballotId`, `votingKey`, `revision`, `choice` or `ciphertext` | the voting key | the frozen electorate |
| `VOTE_KEY_PUBLISH` | `ballotId`, `ballotPrivateKey` | a custodian's signing key | Accountable Node records |
| `VOTE_CANCEL` | `ballotId`, `reason` | the canceller key | the policy |

A signed message is carried in `params` together with its signature. A message whose signature does not verify against the required key is rejected and never changes state. Messages are specific to one ballot by `ballotId` and to one chain and contract by the identifier's construction.

**Vote content.** A `VOTE_CAST` message carries exactly one of `choice` (public ballot) or `ciphertext` (sealed ballot). `choice` is an option index in `[0, optionCount)` or the string `"ABSTAIN"`. `ciphertext` is the encryption of the canonical form of `{ choice }` to the public ballot key under the system's public-key encryption convention; its byte length MUST NOT exceed `MAX_CIPHERTEXT_BYTES = 512`. The `revision` is always in clear.

## 3. Ballot Policy

### 3.1 Policy Content

| Field | Type | Rule |
|---|---|---|
| `version` | integer | `1` |
| `nonce` | integer | organizer-chosen, makes `ballotId` unique |
| `organizerKey` | key | signs the policy |
| `authorityKey` | key | signs entitlements and the freeze |
| `cancellerKey` | key, optional | signs a cancellation; defaults to `organizerKey` |
| `cancelDeadline` | time, optional | cancellation is accepted strictly before this time; defaults to `openTime`; MUST NOT exceed `closeTime` |
| `reference` | string, optional | application reference, at most 128 bytes; not interpreted |
| `question` | string | at most `MAX_QUESTION_BYTES = 256` bytes |
| `options` | array of strings | between `MIN_OPTIONS = 2` and `MAX_OPTIONS = 50` entries, each at most `MAX_OPTION_BYTES = 128` bytes, no two equal |
| `method` | enum | `SINGLE` |
| `countingRule` | object | `{ type }` with `type ∈ { PLURALITY, MAJORITY, THRESHOLD }`; `THRESHOLD` adds `thresholdBps` in `[1, 10000]` |
| `quorum` | object, optional | `{ basis, bps }` with `basis ∈ { HEADCOUNT, WEIGHT }` and `bps` in `[1, 10000]`; absent means no quorum |
| `weighted` | boolean | whether entitlements carry weights other than 1 |
| `allowAbstain` | boolean | whether `ABSTAIN` is a valid choice |
| `allowReplacement` | boolean | whether a voter may replace a vote before close |
| `openTime` | time | voting opens; MUST be later than the creating block's `blockTimestamp` |
| `closeTime` | time | voting closes; MUST be later than `openTime` |
| `profile` | enum | `PUBLIC` or `SEALED` |
| `custodians` | array of AN ids | `SEALED` only; at least one entry, no duplicates, each ACTIVE under the Accountable Node protocol at creation |
| `recoveryTime` | time | `SEALED` only; latest time for key publication; MUST be later than `closeTime` |

Texts are UTF-8; byte lengths are measured on the UTF-8 encoding. `openTime`, `closeTime`, `cancelDeadline` and `recoveryTime` are compared against `blockTimestamp`.

**Eligibility requirements.** The policy MUST state who qualifies to vote, in the organizer's own terms (for example membership of a named body, holding of record on a date, enrolment in a class), and the level of identity assurance the eligibility authority is expected to apply when confirming entitlements. The protocol records this statement and binds the electorate to it; it does not evaluate it. Applying the requirements, and answering for the electorate that results, is the eligibility authority's responsibility.

**Decision type.** The policy MUST state whether the ballot *chooses* among its options or *approves* a proposal. A choosing ballot's result is the leading option, subject to the counting rule. An approving ballot designates one option as the proposal; its counting rule applies to that option's share of the option votes, and every other outcome is "not approved". A ballot that asks "shall we adopt X?" is an approving ballot, so a large vote against X is recorded as not approved, never as a winning option.

**Part of the signed policy.** The eligibility requirements, the decision type with its designated proposal option, and whether application-held voting keys are permitted (Section 4.2) are requirements of the policy and form part of what the organizer signs, exactly as the fields in the table do. How they are represented in the policy object is an implementation decision; once fixed, Section 2.2 applies to that representation. An approving ballot MUST designate exactly one of its options as the proposal.

The policy is the organizer's complete statement of the ballot. It MUST NOT be modified after creation. The public ballot key of a sealed ballot is not part of the policy; it is recorded separately before the ballot opens (Section 5.3) and bound to the ballot by `ballotId`.

### 3.2 Voting Method and Counting Rules

Version 1 defines one method, `SINGLE`: each voter selects exactly one option, or abstains where permitted. Other methods (multiple selection, ranked choice) are not part of this version.

Counting is weighted: a counted vote contributes its entitlement's weight to the option it chose. In an unweighted ballot every weight is 1 and the tally is a head count.

Let `W_i` be the tally of option `i`, `W_votes = Σ W_i` the weight of counted votes for options (abstentions excluded), `W_abstain` the weight of counted abstentions, and `participation` the weight (`basis = WEIGHT`) or number (`basis = HEADCOUNT`) of entitlements whose current vote was counted, abstentions included and rejected votes excluded.

The result is determined in this order:

1. **Quorum.** If the policy has a quorum and `participation × 10000 < bps × electorate`, where `electorate` is the frozen total weight or entitlement count according to `basis`, the result is `QUORUM_NOT_MET`.
2. **No valid option votes.** If `W_votes = 0`, the result is `NO_VALID_VOTES`: no decision, whether because nobody voted or because everyone abstained. This is distinct from a tie.
3. **Approving ballot.** Let `W_p` be the tally of the designated proposal option. Under `MAJORITY`, the result is `APPROVED` if `2 × W_p > W_votes`; under `THRESHOLD`, if `W_p × 10000 ≥ thresholdBps × W_votes`; under `PLURALITY`, if `W_p` is strictly the largest tally. Otherwise the result is `NOT_APPROVED`. An approving ballot has no tie result.
4. **Choosing ballot — threshold.** Let `W_max` be the largest `W_i`. Under `MAJORITY`, if `2 × W_max ≤ W_votes` the result is `THRESHOLD_NOT_MET`. Under `THRESHOLD`, if `W_max × 10000 < thresholdBps × W_votes` the result is `THRESHOLD_NOT_MET`. `PLURALITY` has no threshold.
5. **Choosing ballot — tie.** If more than one option has `W_i = W_max`, the result is `TIE` listing the tied options. The protocol performs no tie-break.
6. **Choosing ballot — winner.** Otherwise the result is `WINNER` with the single option having `W_max`.

Abstentions count towards the quorum, because an abstaining voter has participated, and do not count towards any majority, threshold or approval share, because they are not votes for an option.

All arithmetic is exact integer arithmetic; no division is performed. Every result is accompanied by the full tally, `W_abstain`, `participation`, the frozen `electorate` figures and the number of rejected votes.

### 3.3 Privacy Profiles

**`PUBLIC`.** Votes carry `choice` in clear. The contract validates the choice at acceptance and maintains a running tally that is readable at any time. No custodian is involved. Finalization reads the running tally.

**`SEALED`.** Votes carry `ciphertext`. The contract cannot validate or tally the choice at acceptance; it records the ciphertext and enforces entitlement, revision and window only. The public ballot key MUST be recorded before `openTime`. After `closeTime` a custodian publishes the private ballot key; the votes are then decrypted, validated and counted on-chain in pages (Section 5.4). If no valid key is published by `recoveryTime`, the ballot is `UNCOUNTABLE`.

In both profiles the electorate, the fact and time of each accepted vote, each vote's revision and every outcome are public.

### 3.4 Consistency Requirements

A policy is rejected at creation unless all of the following hold:

- `ballotId` does not already exist.
- The `VOTE_POLICY` signature verifies against `organizerKey`.
- `openTime > blockTimestamp`, `closeTime > openTime`, and `cancelDeadline ≤ closeTime` when present.
- `countingRule.type = THRESHOLD` if and only if `thresholdBps` is present.
- `profile = SEALED` if and only if `custodians` and `recoveryTime` are present; `recoveryTime > closeTime`; every custodian is ACTIVE.
- `options` are distinct and within the length and count bounds; `question` is within its bound.

A ballot cannot open unless its electorate is frozen and, for `SEALED`, its public ballot key is recorded (Section 4.3).

## 4. Electorate

### 4.1 Entitlement Confirmation

The eligibility authority confirms each entitlement with a `VOTE_ENTITLEMENT` message: `{ ballotId, votingKey, weight, revision }`. Any submitter MAY carry confirmations, in batches of at most `MAX_ENTITLEMENTS_PER_CALL = 200` for one ballot per call. Each confirmation is processed in order and accepted or rejected individually with a reported status; one rejected confirmation does not fail the others.

Additions, removals and weight changes are accepted only until the electorate is frozen, the scheduled opening time arrives, or the ballot is cancelled, whichever comes first; after that cut-off no confirmation changes the electorate. A ballot with an outcome never changes again, except for the key publication of Section 5.3.

A confirmation is accepted when the signature verifies against `authorityKey`, the cut-off has not passed, the voting key is a well-formed public key, and the revision is higher than the entitlement's current revision (an unknown voting key has current revision `−1`, so its first confirmation MAY carry revision 0). A confirmation either sets an active entitlement or removes one. An active entitlement has a positive weight: 1 when the policy is not weighted, and in `[1, MAX_WEIGHT]` with `MAX_WEIGHT = 2^53 − 1` when it is. A confirmation with `weight = 0` removes the entitlement, in weighted and unweighted ballots alike. The total weight of the electorate MUST NOT exceed `MAX_TOTAL_WEIGHT = 2^53 − 1` and the number of active entitlements MUST NOT exceed `MAX_ELECTORATE = 10000`.

A confirmation with a higher revision replaces the entitlement's weight; a lower or equal revision is rejected as `STALE_REVISION`. This lets the authority correct the roll before freeze regardless of the order in which batches are included.

Statuses: `CONFIRMED`, `REMOVED`, `STALE_REVISION`, `INVALID_SIGNATURE`, `INVALID_WEIGHT`, `ELECTORATE_FULL`, `ELECTORATE_CLOSED`, `MALFORMED`.

The contract records what the authority confirmed. It does not and cannot check that the person behind a voting key is eligible; that is the authority's accountability (Section 1.3). The contract checks keys; the authority checks the people or entities behind them. In particular, one key is not necessarily one voter: the authority MUST ensure that no voter or entity holds more than one entitlement in a ballot, and that the total weight it confirms for each voter or entity matches that voter's eligibility under the policy. Duplicate keys are rejected by the contract; duplicate people are the authority's responsibility.

### 4.2 Voting Keys

Voting keys are public keys in the system's key format. They are generated outside the protocol; the protocol requires only that the key confirmed in the electorate is the key that signs the vote. How an application generates a key pair for a voter, and whether the voter or the application holds the private key, is an application concern bounded by the ballot's eligibility requirements.

**Application-held keys.** An application that holds a voter's private key can cast, and where replacement is permitted replace, that voter's vote; this is more than carrying and paying for a submission. Such custody MUST be disclosed to the voter and MUST be permitted by the ballot's participation rules as stated in its policy. Whatever holds the key, the application MUST give the voter the means to verify independently, from the public record, that the vote recorded for their key is the vote they intended — not only the application's own confirmation.

A voting key MUST appear at most once in a ballot's electorate. The same key MAY be entitled in several ballots. A voting key MAY coincide with the organizer or authority key; the protocol treats the roles separately.

### 4.3 Electorate Freeze and Limits

The authority freezes the electorate with a `VOTE_FREEZE` message carrying `entitlementCount`, `totalWeight` and `electorateHash`. The `electorateHash` is a commitment to the exact electorate being frozen — every confirmed voting key with its weight and entitlement revision — such that two different electorates cannot share it. How the commitment is computed is an implementation matter, subject to two requirements: the contract MUST be able to compute it for the electorate it holds, and the authority MUST be able to compute it from the public record before signing.

The freeze is accepted when the signature verifies against `authorityKey`, the ballot is in `DRAFT`, `blockTimestamp < openTime`, `entitlementCount ≥ 1`, and all three figures equal the contract's own. The message makes the authority attest the roll it intends to freeze; a mismatch is rejected as `ELECTORATE_MISMATCH` and the authority may re-check and resubmit.

After the freeze no confirmation is accepted. The frozen `entitlementCount` and `totalWeight` are the `electorate` figures of Section 3.2.

A `PUBLIC` ballot is `READY` once frozen. A `SEALED` ballot is `READY` once frozen and its public ballot key is recorded, in either order. A ballot that is not `READY` when `openTime` arrives never opens: it has lapsed, and anyone MAY record it `CANCELLED` with reason `NOT_READY` (Section 5.7).

## 5. Voting, Counting and Outcomes

### 5.1 Vote Submission and Fees

A vote is a message signed by the voter's confirmed voting key. The voter needs no SBRIT account. The signed vote binds the chain, the voting contract, the ballot, the entitlement, the choice — or, in a sealed ballot, the choice encrypted with the public ballot key — and a revision number.

Any account may submit a signed vote to the chain; the submitting account conveys the vote and gains no voting entitlement. The protocol supports two routes with identical acceptance rules:

- **Sponsored submission.** An application such as Ballotee submits the voter's signed vote from its own funded account and pays the normal transaction fee. This is the expected default: voters never hold funds, and the application covers the cost through its own allowances or organizer plans. Pricing and payment collection are outside the protocol.
- **Direct submission.** A voter, or anyone else carrying a valid signed vote, submits it from a funded account. No application is a required route to participation.

The contract verifies the voter's signature and entitlement independently of the submitting account, and uses the submitting account for nothing but the transaction fee. A submitter cannot alter a signed choice. The same signed vote carried by two submitters is accepted once; the later inclusion is reported as a duplicate and does not fail the call.

A submission MAY carry several signed votes for one ballot. Each vote is accepted or rejected individually with a reported status; one rejected vote does not fail the others.

The revision number orders a voter's submissions. Where the policy permits replacement, a vote with a higher revision replaces the voter's earlier vote and a vote with a lower or equal revision is rejected as stale, regardless of inclusion order. Where replacement is not permitted, the revision MUST be zero and any second vote from the same entitlement is rejected. In a sealed ballot the revision is outside the encrypted content, so ordering is enforced without decryption.

A vote is **accepted** when it is included on-chain with an accepted status. An application MUST NOT present a vote as accepted before that.

### 5.2 Acceptance Rules

`castVotes` carries at most `MAX_VOTES_PER_CALL = 100` signed votes for one ballot. Votes are processed in the supplied order; every check observes the effects of earlier accepted votes in the same call. Each vote receives exactly one status:

| Status | Condition (first that applies) |
|---|---|
| `MALFORMED` | fields missing or of the wrong type; both or neither of `choice` and `ciphertext`; `ciphertext` over `MAX_CIPHERTEXT_BYTES` |
| `PROFILE_MISMATCH` | an unencrypted `choice` in a `SEALED` ballot, or a `ciphertext` in a `PUBLIC` ballot |
| `NOT_OPEN` | the ballot is not `READY`, or `blockTimestamp < openTime`, or `blockTimestamp ≥ closeTime` |
| `NOT_ENTITLED` | `votingKey` is not in the frozen electorate |
| `INVALID_SIGNATURE` | the signature does not verify against `votingKey` |
| `DUPLICATE` | a vote with the same `voteHash` is already accepted |
| `REPLACEMENT_NOT_ALLOWED` | the policy forbids replacement, and either the entitlement already has an accepted vote or `revision ≠ 0` |
| `STALE_REVISION` | the policy permits replacement and `revision` is not higher than the entitlement's current revision; a first vote may carry any revision |
| `INVALID_CHOICE` | `PUBLIC` only: `choice` is not an option index in range and is not a permitted `ABSTAIN` |
| `ACCEPTED` | otherwise |

On `ACCEPTED` the contract records the vote under the entitlement and revision, makes it the entitlement's current vote and, if this is the entitlement's first accepted vote, appends the voting key to the ballot's vote index and increments the ballot's voter count. In a `PUBLIC` ballot it also updates the running tally: the weight is removed from the replaced vote's choice, if any, and added to the new one. Replaced votes remain recorded under their revision.

A `DUPLICATE` is not an error of the submitter; it is the expected result when a vote reaches the chain by two routes.

### 5.3 Sealed Votes and Key Disclosure

A sealed ballot has one key pair. A custodian generates it, records the public ballot key with a `VOTE_KEY_ACK` message before `openTime`, and shares the private key with the other assigned custodians under the system's Accountable Node key-custody rules. The acknowledgement is accepted when the signer is one of the policy's custodians, its signing key is the one registered under the Accountable Node protocol, the ballot is in `DRAFT` or `READY`, `blockTimestamp < openTime`, and no public ballot key is yet recorded. The first accepted acknowledgement fixes the public ballot key; later ones are rejected as `KEY_ALREADY_RECORDED`.

Neither the application provider nor the voters are given the private ballot key before voting closes; it becomes public only through its publication after close. Voters encrypt their choice to the recorded public ballot key under the system's public-key encryption convention, in which each vote uses its own ephemeral key, so ciphertexts of equal choices are unrelated. A custodian is able to decrypt at any time; doing so before `closeTime` is a breach of its duty under the Accountable Node protocol, not something this protocol can prevent.

Publishing the private key after close is the custodians' duty; each assigned custodian is responsible for doing so, and any one of them suffices. After `closeTime` and before `recoveryTime`, any custodian publishes the private key with a `VOTE_KEY_PUBLISH` message. The publication is accepted when the signer is a custodian with its registered key, the ballot is `CLOSED`, and the published private key corresponds to the recorded public ballot key, which the contract checks through the system's key-correspondence primitive (Section 7.1). A private key that does not correspond is rejected as `KEY_MISMATCH` and changes nothing. The first accepted publication moves the ballot to `COUNTING`; later ones are rejected as `KEY_ALREADY_PUBLISHED`.

If `blockTimestamp ≥ recoveryTime` and no key has been published, anyone MAY record the ballot `UNCOUNTABLE`. The record names the assigned custodians. What follows for them is the Accountable Node protocol's concern.

**Cancelled sealed ballots.** Cancellation does not change the promised disclosure schedule. Voters encrypted their choices on the understanding that they become readable at the scheduled close, and that undertaking stands: for a sealed ballot that was cancelled, publication of the private key is accepted from the originally scheduled `closeTime` under the same conditions as above, and the custodians' duty to publish remains whenever votes were accepted. No count is performed, the outcome remains `CANCELLED`, and the recovery-time rule does not apply because the outcome is already fixed. A ballot cancelled before any vote was accepted has nothing to disclose; publication is then permitted but serves no purpose.

Version 1 uses a single key pair held in full by every assigned custodian. How many custodians a policy names, and how they share and protect the key between acknowledgement and publication, is governed by the Accountable Node protocol. Threshold-shared private keys, under which no single custodian can decrypt before publication, are a later upgrade.

### 5.4 Counting

Counting is deterministic and performed on-chain after `closeTime`. The organizer is responsible for seeing that counting and finalization are completed — in practice through the application provider that sponsors the ballot — but anyone may trigger them, so a ballot cannot be left unfinished by a negligent organizer when someone else chooses to finish it.

**`PUBLIC` ballots.** The running tally is the count. Once `blockTimestamp ≥ closeTime`, `finalize` computes the result of Section 3.2 from the tally and the frozen electorate and records the outcome `FINALIZED`.

**`SEALED` ballots.** Once the ballot is `COUNTING`, `count(ballotId, from, to)` processes the vote index positions `[from, to)` with `from` equal to the ballot's counting progress and `to − from ≤ COUNT_PAGE = 500`. For each position the contract reads the entitlement's current vote, decrypts the ciphertext with the published private key through the system's decryption primitive, validates the plaintext as a `choice` under the policy, and either adds the entitlement's weight to the tally or records the vote as rejected (Section 5.5). Progress advances to `to`. Pages MUST be contiguous; a call whose `from` is not the current progress is rejected as `OUT_OF_SEQUENCE` and a call on a ballot that is not `COUNTING` is rejected as `NOT_COUNTING`. When progress reaches the voter count, `finalize` computes the result and records `FINALIZED`. Only the current vote of each entitlement is counted; replaced revisions are never decrypted by the contract.

The electorate bound `MAX_ELECTORATE` keeps a complete count within a bounded number of pages. The result is identical whoever submits the pages and however they are split.

### 5.5 Rejected Votes

A vote that was accepted but cannot be counted individually is recorded as `REJECTED` with one reason:

| Reason | Condition |
|---|---|
| `UNDECRYPTABLE` | the ciphertext does not decrypt under the published private key |
| `MALFORMED_PLAINTEXT` | the plaintext is not the canonical form of `{ choice }` |
| `INVALID_CHOICE` | the choice is not an option index in range and is not a permitted `ABSTAIN` |

Rejected votes are excluded from the tally and from `participation`. The rejection is recorded against the entitlement so that the voter can see it. Only the voter's latest accepted vote is examined: if it is rejected at counting, the voter contributes no counted vote, and an earlier valid submission is not restored. A voter who replaces a vote therefore replaces it entirely, valid or not. In a `PUBLIC` ballot every choice is validated at acceptance, so no vote is rejected at counting.

The treatment is fixed by this protocol and applied uniformly; a policy cannot alter it.

### 5.6 Outcomes and Ballot States

Recorded status and the clock together give the ballot's phase:

| Status | Meaning | Leaves by |
|---|---|---|
| `DRAFT` | created; electorate being confirmed; (`SEALED`) public key awaited | freeze (+ key) → `READY`; cancellation; lapse at `openTime` |
| `READY` | electorate frozen (and key recorded); voting opens at `openTime` and closes at `closeTime` by the clock | `closeTime` passes → `CLOSED`; cancellation before `cancelDeadline` |
| `CLOSED` | `blockTimestamp ≥ closeTime`; (`PUBLIC`) awaiting `finalize`; (`SEALED`) awaiting key publication | `finalize` → `FINALIZED`; key publication → `COUNTING`; `recoveryTime` passes → `UNCOUNTABLE` |
| `COUNTING` | `SEALED`: key published, pages being counted | last page + `finalize` → `FINALIZED` |
| `FINALIZED` | outcome with result | terminal |
| `CANCELLED` | outcome without result (Section 5.7) | terminal; a sealed ballot still receives key publication at the scheduled close |
| `UNCOUNTABLE` | outcome without result | terminal |

`READY` with `openTime ≤ blockTimestamp < closeTime` is the voting phase; `CLOSED` is reached by time, not by a call, so no transaction can keep a ballot open. A `PUBLIC` ballot has no `COUNTING` status.

The `FINALIZED` record contains: `result ∈ { WINNER, TIE, APPROVED, NOT_APPROVED, THRESHOLD_NOT_MET, QUORUM_NOT_MET, NO_VALID_VOTES }`; `winner` (option index) for `WINNER`, `tied` (option indexes) for `TIE`; the tally per option; `abstainWeight`; `participation` in the quorum's basis, or by weight when there is no quorum; the frozen `entitlementCount` and `totalWeight`; `voterCount`; `rejectedCount`; `finalizedAt`. It is written once and never changed.

### 5.7 Cancellation

A ballot is cancelled by a `VOTE_CANCEL` message signed by `cancellerKey` while the ballot is `DRAFT` or `READY` and `blockTimestamp < cancelDeadline`. By default the canceller is the organizer and the deadline is `openTime`, so by default cancellation is possible strictly before voting opens and not once it has started, unless the policy said so in advance by setting a later deadline. Cancellation is prohibited at and after `closeTime` in every case: a closed ballot is finalized or uncountable, never cancelled.

A ballot in `DRAFT` when `openTime` arrives has lapsed. Anyone MAY record it `CANCELLED` with reason `NOT_READY`; no signature is needed because the policy itself fixed the condition.

The `CANCELLED` record contains the reason and, for a signed cancellation, the canceller key and the `reason` string from the message. Entitlements and accepted votes remain recorded. No count is performed and no result exists. For a sealed ballot, the private key is still published at the scheduled close (Section 5.3).

## 6. Contract Interface

### 6.1 Contract and Methods

One system contract, `vote_v1`, deployed from `node/smart-contracts/vote/vote_v1.ts` and registered in the allowed contract files. Methods follow the shared contract execution standard and use the engine-provided `blockTimestamp` for every time comparison. Every call is a `CONTRACT_CALL` in SBRIT with `tx.amount = '0'`; a call with a non-zero `tx.amount` MUST be rejected. Calls are ordinary transactions and are subject to the chain's transaction rules, including the transaction fee paid by the submitter.

| Method | Caller | `params` | Effect |
|---|---|---|---|
| `createBallot` | anyone | `{ policy, signature }` | records the policy; status `DRAFT` |
| `confirmEntitlements` | anyone | `{ ballotId, entitlements[] }` each with signature | per-entitlement status (4.1) |
| `freezeElectorate` | anyone | `{ ballotId, freeze, signature }` | `READY` when complete (4.3) |
| `acknowledgeKey` | anyone | `{ ballotId, ack, signature }` | records the public ballot key (5.3) |
| `castVotes` | anyone | `{ ballotId, votes[] }` each with signature | per-vote status (5.2) |
| `cancelBallot` | anyone | `{ ballotId, cancel?, signature? }` | `CANCELLED` by signed message or by lapse (5.7) |
| `publishKey` | anyone | `{ ballotId, publication, signature }` | `COUNTING` (5.3) |
| `count` | anyone | `{ ballotId, from, to }` | counts one page (5.4) |
| `finalize` | anyone | `{ ballotId }` | `FINALIZED` (5.4) |
| `markUncountable` | anyone | `{ ballotId }` | `UNCOUNTABLE` after `recoveryTime` (5.3) |

"Anyone" means any funded account. For actions that require authorization, authority comes from the signatures inside `params`, never from the caller. Counting, finalization, recording an uncountable ballot and recording a lapse require no signature: once their conditions hold, any caller may complete them.

Only entitlement confirmations and vote submissions are accepted or rejected element by element: those calls return a status per element and succeed as a call whenever the call data itself is valid, so a sponsor's batch is never lost to one bad element. Every other call, ballot creation included, succeeds or fails as a whole; an invalid policy rejects creation entirely.

Reading a ballot's policy, electorate, votes, tally and outcome is done through the contract's storage; the protocol defines no read methods.

### 6.2 Storage Layout

All keys are under the contract's KV namespace `sc/<cid>/kv/`.

| Key | Value |
|---|---|
| `ballot/<ballotId>` | `{ policy, status, createdAt, ballotPublicKey?, entitlementCount, totalWeight, electorateHash, frozenAt?, voterCount, progress, closedReason? }` |
| `entitlement/<ballotId>/<votingKey>` | `{ weight, revision, currentVoteRevision?, rejected? }` |
| `vote/<ballotId>/<votingKey>/<revision>` | `{ voteHash, choice | ciphertext, acceptedAt }` |
| `voteIndex/<ballotId>/<n>` | voting key of the `n`-th entitlement to cast its first vote, `n` from 0 |
| `tally/<ballotId>` | `PUBLIC`: running; `SEALED`: built during counting — `{ options[], abstainWeight, participationWeight, participationCount, rejectedCount }` |
| `key/<ballotId>` | `{ ballotPublicKey, acknowledgedBy, acknowledgedAt, ballotPrivateKey?, publishedBy?, publishedAt? }` |
| `outcome/<ballotId>` | the `FINALIZED`, `CANCELLED` or `UNCOUNTABLE` record |

The contract writes no keys outside `sc/<cid>/kv/`. It reads custodian status and signing keys through the Accountable Node protocol's read interface. Ballot discovery is an application concern; applications index `createBallot` transactions.

**Preserved evidence.** The layout above shows current state. Independently of it, the history of a ballot MUST remain retrievable on-chain for independent verification: every signed authorization — the policy with its organizer signature, every accepted entitlement confirmation including removals and superseded weights, the freeze, every accepted vote at every revision, the key acknowledgement and publication, and any signed cancellation — together with the on-chain record of its acceptance, which fixes order and time; and the on-chain records of the permissionless lifecycle actions, which carry no signature: lapse, counting pages, finalization and the uncountable record, with their outcomes. A verifier MUST be able to rebuild the ballot's history from the on-chain record alone. Whether this evidence is held in contract storage or in transaction history is an implementation choice; no additional storage design is required by this protocol.

### 6.3 Fund Flows

The contract holds no SBRIT and moves none. No method produces a balance change; `tx.amount` is zero on every call. The only payment in the protocol is the transaction fee, paid by the submitter of each call under the chain's ordinary rules. Compensation of custodians by application providers, and of application providers by organizers, is arranged outside the protocol.

## 7. Implementation Notes

### 7.1 Execution Dependencies

The vote contract follows the shared Streembit contract execution standard. All time comparisons — `openTime`, `closeTime`, `cancelDeadline`, `recoveryTime` — use the engine-provided `blockTimestamp`. Elements of `params` arrays are processed in the supplied order.

Sealed ballots require two cryptographic capabilities to be available to the contract, and verified, before sealed ballots are enabled:

- **Decryption.** Decrypt a ciphertext produced under the system's public-key encryption convention, given the private key. Used in `count`.
- **Key correspondence.** Check that a private key corresponds to a given public key. Used in `publishKey`.

Both are deterministic. They are system-wide dependencies to be specified with the system's cryptographic conventions; this protocol requires them for `SEALED` ballots and `PUBLIC` ballots need neither. Whether they exist today is a matter for the engineering backlog, not for this protocol.

### 7.2 Encoding

Structured data and hashes follow Section 2.2 and the shared canonical-form conventions. Signed messages carry the fields listed in Section 2.3. Ciphertexts are produced under the system's public-key encryption convention; the plaintext is the canonical form of `{ choice }`.

### 7.3 Accountable Node Records

The vote contract reads custodian status and registered signing keys through the Accountable Node protocol's read interface, at policy creation (custodians ACTIVE) and at key acknowledgement and publication (signer is a custodian with its registered key). It writes nothing the Accountable Node protocol reads. Key sharing among custodians, custody duties and the consequences of a failed publication belong to the Accountable Node protocol.

### 7.4 Implementation Requirements

1. **Contract registration.** Register `vote_v1` in the allowed contract files.
2. **Sandbox cryptography.** Provide the decryption and key-correspondence services of Section 7.1 before `SEALED` ballots are enabled. `PUBLIC` ballots can ship without them.
3. **Accountable Node read interface.** Custodian status and signing-key lookup as used in Section 7.3.
4. **Encryption convention.** The public-key encryption scheme used by voters, shared with the Streembit Deed Protocol, must be fixed in the system's cryptographic conventions so that applications and the sandbox implement the same scheme.

Canonical encoding, contract execution, address derivation and storage-key encoding are shared dependencies; their implementation and verification belong in the corresponding specifications and engineering backlog, not in this protocol.

### 7.5 Security Notes

Authority for the actions that require it comes only from signatures inside `params`. Carrying and paying for a submission grants no authority: a submitter that holds no party's private key cannot create a policy, confirm an entitlement, cast or alter a vote, cancel a ballot or publish a key. An application that holds a voter's private key can sign that voter's votes, which is why Section 4.2 requires disclosure and policy permission for such custody. Recording a lapsed ballot, counting, finalization and the uncountable record need no signature.

A submitter cannot prevent others from carrying a validly signed message, but blocking can still cost a voter their participation: a vote withheld by the only submitter the voter can reach may miss the deadline. Alternative routes protect a voter only if the voter has access to their signed vote and can use another route in time; applications SHOULD make that possible.

A sealed ballot's confidentiality before close rests entirely on the custodians: each holds the full private key and can decrypt early. Doing so is a breach of duty under the Accountable Node protocol, but it is not necessarily detectable — a custodian can decrypt privately without leaving on-chain evidence. A custodian can also withhold publication; with several custodians any one suffices, and `recoveryTime` bounds the wait, after which the ballot is `UNCOUNTABLE` rather than indefinitely pending.

The eligibility authority can admit anyone it likes; the protocol records what it confirmed, as its signed act. Establishing that an entitlement was fraudulent requires evidence outside the chain; the record shows who confirmed it, not whether the confirmation was justified.

`MAX_ELECTORATE`, `MAX_VOTES_PER_CALL`, `MAX_ENTITLEMENTS_PER_CALL` and `COUNT_PAGE` bound the work of any single call. Counting MUST remain exact throughout: every intermediate value, including the products used in quorum, threshold and approval comparisons, is computed without loss of precision. The weight bounds alone do not guarantee this; the implementation must.

## References

- Streembit Deed Protocol — Accountable Node key custody model.
- Streembit Betting Protocol — sponsored signed-message pattern (orders carried in `params`), per-element status reporting.
- Shared Streembit conventions (to be specified): canonical form, contract execution standard, public-key encryption convention, Accountable Node protocol and read interface.
