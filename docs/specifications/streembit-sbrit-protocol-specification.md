# Streembit Blockchain Protocol Specification v.1.0

### *Streembit Blockchain: a post-quantum ledger*

---

## Table of Contents

- [Definitions](#definitions)
- [The Streembit blockchain and smart contracts](#the-streembit-blockchain-and-smart-contracts)
- [Problems in current blockchains and protocols](#problems-in-current-blockchains-and-protocols)
- [Proof of Collaboration Consensus Protocol (PoC)](#proof-of-collaboration-consensus-protocol-poc)
  - [Introduction: The Evolution of Blockchain Consensus](#introduction-the-evolution-of-blockchain-consensus)
  - [The Collaborative Framework](#the-collaborative-framework)
  - [Foundational Principles and Key Assumptions](#foundational-principles-and-key-assumptions)
  - [Technical Implementation and Network Operation](#technical-implementation-and-network-operation)
  - [Legal Framework and Regulatory Integration](#legal-framework-and-regulatory-integration)
  - [Economic Model and Sustainability](#economic-model-and-sustainability)
  - [Enhanced Byzantine Agreement with Cooperative Game Theory Economics](#enhanced-byzantine-agreement-with-cooperative-game-theory-economics)
- [SBRIT](#sbrit)
  - [The Streembit Reserve coin (SBRIT)](#the-streembit-reserve-coin-sbrit)
  - [Genesis Strategy](#genesis-strategy)
  - [Open Call](#open-call)
  - [How to become an Accountable Node](#how-to-become-an-accountable-node)
  - [Validator Requirements](#validator-requirements)
- [Governance](#governance)
- [Streembit Account-Based Transaction Model](#streembit-account-based-transaction-model)
- [Block production](#block-production)
  - [The first block](#the-first-block)
  - [Producing subsequent blocks](#producing-subsequent-blocks)
  - [The right to create a block](#the-right-to-create-a-block)
  - [Validator Role and Set-Level Validation Process](#validator-role-and-set-level-validation-process)
  - [Transactions](#transactions)
  - [Keys, signatures and addresses](#keys-signatures-and-addresses)
  - [Smart contracts](#smart-contracts)
  - [Smart contracts deployment](#smart-contracts-deployment)
  - [Wallet](#wallet)
  - [Streembit CLI](#streembit-cli)
  - [Emergency Response](#emergency-response)
  - [Success Metrics & Monitoring](#success-metrics--monitoring)
  - [Summary](#summary)
  - [APPENDIX: Additional Elements Under Consideration](#appendix-additional-elements-under-consideration)
  - [References](#references)

---

## Definitions

**Proof of Collaboration (PoC):** the consensus mechanism of the Streembit blockchain, in which identifiable Accountable Nodes produce blocks and validators attest transactions, with accountability enforced through locked deposits.

**SBRIT:** the native crypto-asset of the Streembit blockchain, created only as automatic rewards under the SBRIT Issuance Schedule; genesis creates no SBRIT.

**Accountable Node:** a registered legal entity admitted through an Open Call and recorded as ACTIVE in the on-chain registry, entitled to produce blocks and bearing legal accountability for them.

**Validator:** an anonymous participant admitted through an Open Call and recorded as ACTIVE, who verifies and attests transactions before their inclusion in a block.

**ACTIVE:** the registry status of an Accountable Node or validator admitted and registered in the bootstrap sequence or subsequently by the admission contract, and not suspended, exited or blacklisted; after bootstrap, only ACTIVE participants may produce blocks or attest ordinary transactions.

**Attestation:** a validator's signed statement that a transaction is valid, required before an Accountable Node may include the transaction in a block.

**Locked deposit (D):** the SBRIT held in a participant's smart-contract deposit, accumulated from rewards or locked by the participant, which backs its conduct and is subject to protocol penalties.

**Accountable Node deposit requirement (ADR):** the governance-set minimum locked deposit for an Accountable Node, initially 10,000 SBRIT, accrued from rewards and not a prerequisite for block production.

**Validator deposit target:** the locked-deposit level, initially 1,000 SBRIT, up to which 95% of a validator's rewards accumulate; once it is reached, rewards are paid out in full.

**Transaction value (TV):** the aggregate value of the ordinary transfers in a block that require collateral coverage; a block is valid only if TV ≤ D / 2 of its producer.

**Genesis timestamp:** the time published for the network before bootstrap and recorded by every node, from which hours, slots and rounds are counted.

**Bootstrap sequence:** the first blocks of the chain, from block 1, produced by the selected Accountable Node and attested by the genesis validators without reward or fee, ending at bootstrap completion.

**Bootstrap completion:** the point at which published startup conditions, verifiable by every node, are satisfied and the Foundation's launch-administration role ends.

**Admission contract:** the system contract that administers admissions after bootstrap by verifying Accountable Node eligibility attestations and validator readiness and stake, and applying the published selection and activation rules.

**Contract-approval contract:** the system contract that records participant approval of contract code and service-interface hashes for deployment or upgrade after bootstrap.

**Governance contract:** the contract established during bootstrap that records the governance ruleset, the mint rules and the capacity ceilings; the on-chain registry of Accountable Nodes and validators is recorded by their own system contracts.

**Governance ruleset:** the published set of parameters and procedures recorded in the Governance contract, including the amendment procedure, the current instances of the Open Call channels and the protocol version in force.

**Open Call:** a public, dated invitation to apply for a stated number of Accountable Node or validator places, issued by the Foundation for genesis and published under the admission rules thereafter; the only route to admission.

**Genesis Open Call:** the Open Call held before genesis that fills the single Accountable Node place and the genesis validator places.

**Readiness:** the published technical checks that every applicant must pass by the close of the application window, before the selection draw: continuous operation on the public test network for the period stated in the Open Call, and the published readiness checks. The Foundation assesses readiness for the genesis Open Call only; subsequent readiness evidence is assessed under the admission rules adopted by participants.

**Random draw:** the selection method used when qualifying applicants exceed the places in an Open Call, using a fair and verifiable seed fixed after the window closes, so that anyone can reproduce the result (see *Selection rule*).

**Waiting list:** the ordered list of qualifying applicants not drawn in an Open Call, who fill places vacated before the next Open Call.

**Capacity ceiling:** the published maximum number of ACTIVE Accountable Nodes or validators, recorded in the Governance contract and changed by the participants.

**Slot:** a 60-second period counted from the genesis timestamp during which exactly one Accountable Node is entitled to produce blocks.

**Round:** one slot for each ACTIVE Accountable Node, in an order derived from the hash of the last block of the previous round; changes to the set of ACTIVE Accountable Nodes take effect at round boundaries.

**Validator selection:** the deterministic rule by which the Accountable Node picks the validator of a set: the ACTIVE validators that are available and not excluded, sorted by validator ID, and the one at position (hash of the set's first transaction) modulo their number.

**Blacklist:** the on-chain list of participants excluded from the network under the enforcement rules; blacklisted participants are ineligible for admission.

**Unbonding period:** the governance-defined period after a participant announces exit before its locked deposit may be released, provided no proceeding remains pending.

**Voting body:** the set of ACTIVE Accountable Nodes and ACTIVE validators, with one vote per participant. For each proposal, the voting body and approval threshold are fixed at the block voting opens and remain unchanged for that vote.

---

### Preface

John Nash argued for “Ideal Money”: money capable of serving as a reliable standard of measurement, while recognising the political difficulty of creating such a system through governments with competing interests.

Streembit explores a different approach by combining distributed-ledger technology with cryptographic verification, economic incentives and legally accountable participants. Phase 1 focuses on establishing the SBRIT network and its Proof-of-Collaboration protocol.


## Problems in current blockchains and protocols

Byzantine Agreement concerns how distributed participants reach a common decision despite faulty or malicious participants. Protocols solve this problem under defined assumptions about network communication and the number or influence of faulty participants they can tolerate. Blockchains require agreement on transaction ordering and ledger state.

Long transaction confirmation times and limited throughput can restrict the practicality of blockchains for business applications. Bitcoin, for example, targets an average block interval of approximately ten minutes. A transaction may wait longer for inclusion, and applications requiring additional confirmations face further delays. These waiting times are a significant limitation for payments and other operations requiring prompt settlement.

### Mining. Proof-of-Work (PoW)

In Proof-of-Work, a miner’s probability of creating a block increases with its share of the network’s hashing power. Mining requires equipment and electricity, favouring operators able to commit greater resources. Concentration of hashing power can give a small number of operators substantial influence over transaction inclusion and ordering. Recently one pool approached 50% of Bitcoins hashing power. This didn't result in a 51% attack because that would contradict the interests of the pool, it does however provide a glaringly obvious weak point. 

### Proof-of-Stake

Proof-of-Stake generally weights consensus influence by committed stake, giving participants with more stake greater influence. Unlike mining, it does not require competitive hashing. Some implementations penalise misconduct by confiscating stake; their resistance to attacks depends on the protocol’s selection, validation and penalty rules.

### Developer dictatorship

Preferential initial allocations and control over protocol changes can give founders or developers disproportionate influence. These advantages and governance powers should be disclosed so participants can assess who controls the network and under what rules.

### No post-quantum signatures

Most blockchains authorise every transaction with elliptic-curve signatures, which a sufficiently powerful quantum computer running Shor's algorithm can break: it derives the private key from the public key, and public keys are permanently visible on the ledger once an account has transacted. Standards bodies treat this as a scheduled risk, not a distant one: NIST published its first post-quantum signature standards in 2024 and plans to retire today's elliptic-curve signatures over the next decade. For an existing chain the remedy is a network-wide migration, which requires agreement on a protocol change, room for signatures many times larger, and every holder moving funds to new keys; coins whose owners do not act remain exposed.

### How does Streembit solve these issues?

Our blockchain protocol does not favour higher computational power or wallet balances. Streembit’s Proof-of-Collaboration combines cryptographic verification, economic incentives and legal accountability. Accountable Nodes create blocks, while validators verify and attest the sets of transactions the blocks are built from. This division is designed to support efficient transaction processing without competitive mining.

Phase 1 begins with Accountable Nodes admitted through the genesis Open Call. Anyone may become a validator anonymously under published admission rules. Genesis validators join without purchasing SBRIT or providing an upfront deposit and build deposits from earned validation rewards; validators admitted after bootstrap lock a stake. The admitted Accountable Nodes earn ordinary block-production rewards without premine rights or preferential founder issuance. 

Validators verify a set of transactions and digitally sign one attestation with a verdict per transaction; the Accountable Node, which checked the same set itself, assembles the block from the transactions both found valid, then signs and broadcasts it to the network. This collaboration is designed to enable sub-second transaction confirmation. 


## Post-quantum cryptography

Streembit does not have to migrate, because it is already post-quantum. From the first block, every signature on the network, of a user, a validator and an Accountable Node alike, is a hybrid of two independent schemes: Ed25519, a proven elliptic-curve signature, and ML-DSA-65, the lattice-based signature standardised by NIST as FIPS 204. Both parts must verify, so an attacker has to break both families at once: a quantum computer that defeats the elliptic curve gains nothing, and an unforeseen weakness in the newer scheme gains nothing either. The ledger is built for the size of these signatures, keeping keys and signatures outside the transaction and the block, and the accepted scheme is set by the protocol version, so a stronger scheme, such as ML-DSA-87 or the hash-based SLH-DSA, can be adopted later without redesigning the chain. No account on Streembit will ever hold funds behind a signature that a quantum computer alone can forge.


# The Streembit Blockchain

## Introduction: The Evolution of Blockchain Consensus

Bitcoin, proposed in 2008, introduced a permissionless blockchain operating without a central authority. Its Proof-of-Work (PoW) consensus relies on honest participants controlling a majority of the hashing power. Proof-of-Stake (PoS) provides another approach. Streembit uses Proof-of-Collaboration (PoC).

Using PoC, participants agree on one chain of blocks created sequentially and ordered by block height; an accepted block is final. Streembit draws on Cooperative Game Theory through economic collaboration, binding agreements and existing legal frameworks. Explicit accountability from Accountable Nodes, combined with cryptographic verification and economic penalties, is intended to deter attacks and support faster transaction processing.

Validators verify sets of transactions and digitally sign one attestation per set. The Accountable Node checks the same set, compares its verdicts with the attestation, assembles and signs the block, and broadcasts it. Receiving nodes independently validate the block before accepting it.

## The Collaborative Framework

The Streembit collaborators have distinct responsibilities: Accountable Nodes create blocks, while validators verify and attest transactions before their inclusion. Phase 1 begins with admitted Accountable Nodes working with admitted validators. This collaboration is designed to enable sub-second transaction confirmation.

Collaborators must run software implementing the agreed protocol rules to produce blocks, process transactions, execute smart contracts, communicate with peers and maintain the ledger. The software must be open source and available for public review. Accountable Nodes and validators earn SBRIT through automatic protocol rewards for block production and transaction validation, respectively.

Honest nodes reject blocks that violate protocol rules. However, an attacker may attempt censorship or produce a competing history without submitting individually invalid blocks. Attack resistance therefore depends on the protocol’s block-production, validation and chain-selection rules, supported by economic penalties and legal accountability. Running modified software alone does not prove misconduct.

## Foundational Principles and Key Assumptions

The PoC protocol operates under several fundamental premises and key assumptions that differentiate it from existing blockchain systems:

### A) No Genesis Allocation

The chain starts with **no SBRIT** and no initial allocation. Required bootstrap transactions carry no fee, so network initialisation requires no fee reserve or pre-existing SBRIT balance. All SBRIT is issued as automatic rewards for genuine block production and transaction validation under the published **SBRIT Issuance Schedule**. Every node independently verifies issuance against the protocol rules.

### B) Open Source Software Agreement

Users must agree upon what constitutes valid, commonly adopted, and honest software that produces transactions and blocks. The software must be open source, with source code published in a public repository to allow users to peer review it and build the software application directly from its source. This transparency requirement ensures that no hidden functionalities or backdoors can compromise network security or give certain participants unfair advantages.

The open source requirement extends beyond mere code availability to include comprehensive documentation, build instructions, and testing procedures that enable independent verification of software behavior. All participants must use software built from the same verified source code, preventing the introduction of modified versions that could compromise network security or create unfair advantages for certain participants.

### C) Business Entity Accountability Requirements

To establish accountability within existing legal frameworks and make users accountable to courts of law, only registered businesses with verifiable and sufficient assets in their accounting books can create blocks in the Streembit blockchain.
These are the **Accountable nodes**.

**Registered businesses requirements**. The Accountable Node must be a legal person such as Corporations or Limited Liability businesses (LLC or Ltd) operating in jurisdictions with robust legal systems and reliable court processes.

**Jurisdiction Requirements:** Accountable nodes must be registered and operating in one of the following approved jurisdictions: United States, United Kingdom, European Union, Japan, Australia. These jurisdictions
are selected based on their established legal frameworks, reliable enforcement mechanisms, and strong rule of law that enables meaningful accountability and legal recourse in case of fraudulent behavior or protocol violations.

**Asset Requirements:** Accountable nodes must maintain verifiable assets of at least **$10,000,000 USD** (ten million US dollars) as demonstrated through audited financial statements. 

**Deposit Requirements:** In addition to the business registration and asset requirements above, Accountable Nodes must eventually maintain a minimum deposit in SBRIT, and so must validators, to ensure economic security at the protocol level. (See Section H Deposit Requirement to Become a Validator: genesis validators accumulate their deposit from rewards, and validators admitted after bootstrap lock a stake.)

The Accountable Node minimum deposit is 10,000 SBRIT (ten thousand). 

The Validator minimum deposit is 1,000 SBRIT (one thousand). 

Every Accountable Node starts with no deposit (to allow the node registration). 95% of its block-production rewards accumulate in its locked deposit until the 10,000 SBRIT target is reached, and 5% is paid to the node; subsequent rewards are paid to the node in full, while the deposit remains locked. Validators similarly accumulate 95% of their validation rewards towards individual locked deposits of 1,000 SBRIT. Ordinary SBRIT transfers remain subject to D ≥ 2 × TV, where D is the creating Accountable Node's locked deposit and TV is the aggregate transaction value requiring collateral coverage in the block. For the accountable node once its deposit reaches ADR, the required deposit is max(ADR, 2 × TV), where ADR is the governance-set minimum, initially 10,000 SBRIT.

The minimum deposit is defined by the governance rules smart contract. The initial value of the deposit is **10,000 (ten thousand) SBRIT**.

The deposit value requirement is updated regularly by increasing the deposit requirement. As the blockchain matures the accountable nodes must provide more and more deposits. 

Accountable nodes must ensure their deposit satisfies the dynamic requirement **D ≥ 2×TV** where D is the locked deposit and TV is the total transaction value in each block they create. 
The complete formula is: **Required_Deposit = max(ADR, 2 × TV)** where ADR is the actual deposit requirement, the governance-set minimum deposit, denominated in SBRIT.

**Deposit Asset:** SBRIT only. The deposit is locked in a smart contract and is subject to confiscation and burning in cases of fraudulent behavior, protocol violations, or participation in network attacks.

### D) Deposit Confiscation Mechanism

Participation in network attacks, fraud or other protocol violations may result in confiscation of the participant’s accumulated locked SBRIT deposit. This applies to a deposit still being accumulated as well as to a completed one, but confiscation is limited to the deposit actually held. Deposit penalties are separate from any legal consequences.

Confiscation follows defined misconduct criteria, supported by automated monitoring and an appeal process for contested decisions. Confiscated SBRIT is permanently burned rather than redistributed.

### E) Whitelist of Honest Collaborators

The Whitelist of Honest Collaborators (WHC) identifies collaborators by public key and records their history of successful collaboration, reporting of suspicious activity and compliance with protocol rules. Whitelist reputation does not itself confer increased selection probability or additional rewards.

### F) Blacklist for Malicious Actors

Participants who submit fraudulent blocks or transactions, or otherwise commit misconduct warranting exclusion, are recorded by public key in the Blacklist and excluded from consensus participation. Penalties reflect the severity of misconduct, and affected participants may appeal. Enforcement actions are recorded to support transparency and review.

### G) Deterministic Validator Selection

Streembit selects the validator of each set deterministically from the transaction data rather than by random number generation: the candidates are the ACTIVE validators that are available and not excluded, sorted by validator ID, and the selected one is at position (hash of the set's first transaction) modulo the number of candidates. If the selected validator does not answer within the set deadline, the set goes to the next candidates in sorted order, at most three attempts in all. Receiving nodes check that the attesting validator is eligible, not which one was selected, so a block attested by a fallback validator is accepted. Selection follows the protocol’s eligibility rules and is not weighted by wallet balance or deposit size.

### H) Deposit Requirement to Become a Validator

Genesis validators join without holding SBRIT or providing an upfront deposit. 95% of their validation rewards accumulate in each validator’s locked smart-contract deposit until the **1,000 (one thousand) SBRIT** target is reached, and 5% is paid to the validator. Subsequent rewards are paid to the validator in full, while the deposit remains locked and subject to confiscation for misconduct. The deposit requirement is published by the governance rules smart contract. Validators admitted after bootstrap lock the stake set under the participants' rules when admitted.

## Technical Implementation and Network Operation

PoC uses digital signatures, hash functions and public-key infrastructure, supported by economic incentives and legal accountability.

Accountable Nodes register their public keys and required credentials, and validators register their public keys and endpoints; both are admitted under the applicable admission rules. The validator of each set is selected from the eligible participants by the deterministic selection rule (see *Deterministic Validator Selection*).

The Accountable Node groups pending transactions into a set, cut when it reaches the configured size or after a short wait, and hands the set to one validator. The validator checks every transaction of the set in order on the state of the parent block, signatures, sender balance, amount, account sequence, replay protection and the Accountable Node's deposit coverage, each transaction against the state the earlier ones of the set left, and returns one signed attestation: the set number, the parent block hash and one verdict per transaction. At the same time the Accountable Node checks the same set on its own copy of the same state. It assembles the block from the transactions both found valid; a transaction invalid on both sides is refused with the reason, a transaction the two disagree on is left out and its sender told to retry. It must not selectively exclude valid transactions for personal advantage.

The Accountable Node includes the set attestation in the block header, signs the block and broadcasts it. The set attestation and the block signature identify the participants responsible for validation and block production.

Receiving nodes independently verify the block, its transactions and required signatures before acceptance. They accept a validated block only at the next height on their chain, and an accepted block is final.

Accountable Nodes earn block-production rewards, and validators earn transaction-validation rewards under the published issuance rules. During deposit accumulation, 95% of each reward enters the participant’s locked deposit and 5% is paid to the participant, until the required target is reached; subsequent rewards are paid to that participant in full.

Network operation also includes maintaining peer connectivity, serving light clients, operating blockchain explorers and providing application interfaces. Technical participation requirements are intended to remain modest, subject to the operational requirements of each role.

## Legal Framework and Regulatory Integration

PoC integrates cryptographic and economic safeguards with accountability under existing legal systems. Accountable Nodes must be registered businesses with verified assets and identified leadership, establishing identifiable parties responsible for network operations.

Business, contract and criminal law may provide grounds for legal action arising from misconduct. Liability and enforcement depend on the conduct, applicable law and relevant proceedings; protocol participation alone does not establish a legal outcome.

Deposit penalties complement legal accountability. Accumulated locked SBRIT may be confiscated and burned under the protocol’s misconduct and appeal rules. Civil claims or criminal proceedings may arise separately. Officers may also incur personal liability where their conduct and applicable law establish it.

Accountable Nodes must operate within the approved jurisdictions: United States, United Kingdom, European Union, Japan and Australia. These requirements are intended to support meaningful legal recourse, without guaranteeing enforcement or recovery.

Protocol approval does not itself establish regulatory compliance.

Protocol appeals address contested enforcement decisions within the network. Participants may also pursue remedies through the relevant courts, subject to applicable law. Cross-border operations require consideration of the legal obligations in each relevant jurisdiction.

Identifiable operators, documented responsibilities and auditable activity may assist insurance and risk assessment. Insurance availability and coverage depend on insurers’ assessments and policy terms.

The Foundation publishes its officers, their affiliations and its funding sources. It also discloses the material terms of contracts with businesses affiliated with Foundation officers or Accountable Nodes. Such contracts require approval by Foundation officers without a conflict of interest. Disclosures are updated within 30 days of any change.

## Economic Model and Sustainability

Streembit’s economic model supports network operation through rewards for protocol work and transaction fees that discourage abuse.

### Collaborator Incentives

Accountable Nodes and validators earn SBRIT for their respective roles in maintaining the ledger.

#### 1. Block Rewards

The protocol automatically issues SBRIT for genuine block production and transaction validation under the **SBRIT Issuance Schedule**. 

While a participant’s locked deposit is below its target, **95% of each reward is locked into the deposit and 5% is paid to the participant**. The targets are **10,000 SBRIT for Accountable Nodes** and **1,000 SBRIT for validators**. The 5% is necessary for the operation of the network: genesis creates no SBRIT and every ordinary transaction carries a fee, so without it no participant could deploy a contract, publish a rule change, submit a proposal or vote until its deposit was full. Once the target is reached, rewards are paid to the participant in full, while the deposit remains locked and subject to protocol penalties. Accountable Nodes must also maintain sufficient collateral for the transaction value of the blocks they produce.

#### 2. Transaction Fees

Ordinary transactions submitted to the network must include a fee in SBRIT. Required bootstrap transactions and protocol-scheduled SBRIT mint transactions carry no fee.

**Purpose:**
- Discourage transaction spam.
- Provide validators with an additional incentive beyond issuance rewards.

**Structure:**
- A flat fee of **0.01 SBRIT per ordinary transaction** is required.
- Fees are distributed to validators under the governance rules.
- Protocol quotas and size limits provide additional protection against excessive network use.

**Outcome:**
- Ordinary transaction submission carries a cost, discouraging spam.
- Validators receive fee income for their contribution to network operation.

Fees are paid directly to the attesting validator as income and do not count towards the locked deposit.

Protocol-scheduled SBRIT mint transactions remain fee-free after bootstrap, so reward issuance and deposit accumulation do not depend on an existing spendable balance. Fee exemptions do not waive transaction authorisation, the issuance schedule or mint limits.

## Enhanced Byzantine Agreement with Cooperative Game Theory Economics

### The Fundamental Innovation

Streembit combines Byzantine Agreement with economic incentives and legal accountability. Cooperative Game Theory provides conceptual motivation for aligning participants’ interests; it does not define a separate consensus mechanism or reward-calculation algorithm in PoC.

### Dual-Layer Consensus Architecture

### Layer 1: Enhanced Byzantine Agreement

PoC combines technical validation with accountability for the participants performing it.

**Cryptographic Layer:**
- Validators verify and digitally sign transactions.
- Accountable Nodes assemble and sign blocks.
- Receiving nodes validate blocks and accept them only at the next sequential height; an accepted block is final.

**Legal Accountability Layer:**
- Accountable Nodes are identified business entities subject to published admission requirements.
- Contracts establish responsibilities under applicable law.
- Accumulated locked deposits are subject to protocol penalties.
- Legal remedies may be pursued through the relevant courts.

### Layer 2: Cooperative Game Theory Economics

Accountable Nodes and validators cooperate in producing valid blocks. Published issuance and fee rules reward their respective work, while deposit penalties discourage misconduct. Rewards are determined by protocol rules, not by coalition formation or game-theoretic calculations.

### Economic Stability Through Legal Enforceability

### The Trust Bridge for Institutions

Streembit combines four forms of assurance:

1. **Cryptographic:** signatures and hashes support verification of authenticity and integrity.
2. **Economic:** accumulated deposits place SBRIT at risk for misconduct.
3. **Legal:** identified entities and contractual responsibilities support legal recourse.
4. **Reputational:** recorded conduct affects participants’ standing in the network.

These safeguards complement one another. Deposit protection grows during the initial phase as participants accumulate rewards; legal recovery and penalties depend on applicable proceedings.

### Incentive Alignment

**For Accountable Nodes:**
- Earn rewards for genuine block production.
- Build a record of reliable operation.
- Face deposit penalties and potential legal and reputational consequences for misconduct.

**For Validators:**
- Genesis validators join without an upfront SBRIT deposit; validators admitted after bootstrap lock a stake.
- Earn validation rewards towards the required locked deposit.
- Receive subsequent rewards after reaching the deposit target.

**For Users:**
- Submit transactions under the published validation and flat-fee rules.
- Verify transaction inclusion and ledger history.
- Pursue applicable remedies when disputes arise.

### Institutional Adoption Pathway

#### Phase 1: Legal Compliance Foundation

Accountable Nodes must satisfy entity, jurisdiction, asset and accountability requirements. Validators are anonymous; no identity check is made. Participation remains subject to the applicable admission and deposit rules.

#### Phase 2: Competitive Economics

Broader participation and reliable service are development objectives. This does not establish market-driven fees, investment returns or a new reward mechanism.

#### Phase 3: Institutional Integration

Identifiable operators and auditable activity may support institutional use and risk assessment. Adoption, insurance and regulatory treatment depend on the application and relevant requirements. These later phases describe possible development directions, not additional launch rules.

#### Key Advantages Over Pure Byzantine Agreement

PoC supplements technical agreement with identified operators, deposits at risk, published penalties and access to legal remedies. These measures are intended to strengthen incentives for honest operation; they do not replace consensus rules or guarantee that misconduct is unprofitable.

#### Cooperative vs. Competitive Framework

Accountable Nodes and validators perform complementary tasks: validators attest transactions, and Accountable Nodes assemble and publish blocks. Their compensation follows the published protocol rules. Cooperation does not imply proportional benefits for every participant or rewards for transaction submitters.

#### Real-World Implementation

PoC is intended to support enterprise applications, financial services, government services and individual users requiring auditable transactions and accountable operators. Suitability depends on operational performance and application-specific requirements. Consensus participation requires admission under the protocol rules.

#### Secure the consensus with deposit schemes

PoC uses locked SBRIT deposits to discourage misconduct. Ordinary transfers require the creating Accountable Node’s deposit to satisfy **D ≥ 2 × TV**, where TV is the aggregate transaction value subject to collateral coverage in the block.

Coverage is always measured against the Accountable Node's actual locked deposit. Confiscation and burning follow the protocol's misconduct and appeal rules; legal consequences are determined separately.

### Core Deposit Validation Logic

**Primary Deposit Requirement:**

```text
D ≥ 2 × TV
```

SBRIT reward minting under the published issuance schedule is exempt from transaction-value collateral coverage. Ordinary transfers remain subject to the deposit rule.

**Block Validation Summary:**

Block acceptance requires:
- An authorised Accountable Node and its valid block signature.
- The parent hash in the signed block header equal to the receiving node's tip, and the next sequential height.
- Valid transactions, including signatures, balances and replay checks, applied in block order.
- A set attestation signed by one eligible validator in which every included transaction is marked valid.
- Sufficient Accountable Node deposit coverage for the aggregate block value.

These checks summarise the requirements; all applicable protocol rules must also be satisfied.

**Deposit Resolution Logic:**

Deposits remain locked after successful block production. 95% of each reward accumulates towards the applicable deposit target and 5% is paid to the participant; subsequent rewards are paid to the participant in full. Transaction fees follow the published fee-distribution rules.

Misconduct may result in deposit confiscation, burning and blacklisting under the enforcement and appeal rules. Legal action is not an automatic protocol operation.

#### Fraud Detection Criteria

Checks identify:
1. Transactions exceeding available balances.
2. Attempts to spend the same funds more than once or replay accepted transactions.
3. Invalid signatures or attestations.
4. Violations of block-production or consensus rules.
5. Transaction ordering that violates protocol rules or enables fraud.

Invalid blocks are rejected. Establishing misconduct and applying penalties follow the defined enforcement process.

#### Variable Definitions

- **D:** Accountable Node’s locked deposit, in SBRIT.
- **TV:** Aggregate transaction value requiring collateral coverage, in SBRIT.
- **ADR:** Governance-set minimum Accountable Node deposit.

The deposit rule provides a deterrent; it does not alone prove that every attack, including misconduct across multiple blocks, is unprofitable.

### Secure the consensus with the Accountability Method

Accountable Nodes disclose their identity and required business information and accept responsibility for block production. Identifiable operators support investigation and legal recourse. Deposit penalties, reputational consequences and potential legal liability complement the protocol’s cryptographic checks.

---

# SBRIT

Streembit Reserve (**SBRIT**) is the sole native asset of the Streembit network in Phase 1.

## The Streembit Reserve coin (SBRIT)

SBRIT serves three protocol functions:

- **Transaction fees:** Users pay network transaction fees in SBRIT.
- **Rewards:** Accountable Nodes and validators earn SBRIT for block production and transaction validation under the published issuance rules.
- **Security & Accountability:** Participants lock SBRIT as deposits, which are subject to confiscation and burning under the protocol’s misconduct and appeal rules.

### SBRIT Issuance Schedule

At most **100 SBRIT is scheduled for each hour**, counted from the genesis timestamp. The scheduled rate is constant: it is the same in the first hour as in every later hour. There are no eras, no elevated early rate and no decline.

Each eligible ACTIVE Accountable Node receives **10% of each hour's scheduled issuance**. Each eligible ACTIVE validator receives **5% of that scheduled issuance**, half of one Accountable Node's allocation, or an equal part of the remainder after the Accountable Node allocations when that would be less than 5%. No validator receives more than 5% of the scheduled amount. **Unallocated issuance is not minted in that hour; it remains available within the maximum supply.** These percentages use the scheduled amount, not the smaller amount actually minted.

At a scheduled 100 SBRIT per hour:

- With one Accountable Node and two validators, the Accountable Node receives 10 SBRIT and each validator receives 5 SBRIT; 20 SBRIT is minted and 80 SBRIT is not minted in that hour.
- With two Accountable Nodes and 100 validators, each Accountable Node receives 10 SBRIT and each validator receives 0.8 SBRIT; 100 SBRIT is minted.

Issuance ends when **10,000,000 SBRIT** has been minted. This is the maximum total supply, because genesis creates no SBRIT. The minting lasts at least 100,000 hours, about 11.4 years, and longer while participants are few. This maximum is a permanent constant of the protocol and cannot be changed by vote. After issuance ends no SBRIT is created, and producers and validators are compensated from transaction fees. Hours are counted from the genesis timestamp, independent of calendar dates.

Streembit aims for very high throughput, and Phase 2 will test 100,000 transactions per second. At that rate a per-block reward is not practical, so SBRIT is minted on an hourly schedule instead of per block.

Rewards begin after bootstrap and follow the allocation rule above, with no reward for bootstrap blocks. With at most five ACTIVE Accountable Nodes, their combined allocation cannot exceed **50% of scheduled issuance**.

The scheduled rate and allocation rule are enforced by the mint rules published in the Governance contract during bootstrap. Every node independently rejects any mint transaction that departs from those rules. The rules may be amended only through participant governance, and **never so as to raise the scheduled rate above the genesis rate, raise the aggregate producer allocation above 50% of scheduled issuance, or increase the maximum supply**.

## Genesis Strategy

### Initial Network Operation

The Foundation administers the genesis Open Call, verifies Accountable Node applicants, checks readiness, administers the reproducible draw where needed and coordinates launch. The selected Accountable Node produces the **bootstrap sequence**: the system blocks, from block 1, that establish the system contracts, publish the initial governance and mint rules, and register the admitted Accountable Node and genesis validators. Genesis creates no SBRIT. The selected Accountable Node's deployer key signs the system-contract deployment transactions; the genesis validators attest the bootstrap blocks without reward or fee. No Foundation key is used on-chain.

The genesis contents, system contracts and initial registrations are published and verified by every node. Genesis validators are admitted through the genesis Open Call (see *Open Call*) and complete technical readiness testing before genesis. Their selection authorises bootstrap attestation while their ACTIVE registrations are established within the sequence.

Bootstrap ends when the published startup conditions, verifiable by every node, are satisfied. From the first block after that boundary, only ACTIVE validators attest ordinary transactions, and network operation and administration require no Foundation authorisation. The Foundation's launch-administration role ends at that boundary without a discretionary extension. Participants set subsequent procedures through the source code they adopt and the Governance contract.

If no ACTIVE validator is available, no block is produced until one is; the halt is a liveness condition, not a fault of the producer.

95% of each reward accumulates in the participant's locked deposit towards **10,000 SBRIT for each Accountable Node** and **1,000 SBRIT per validator**; the other 5% and all subsequent rewards are paid out. Every Accountable Node starts at zero and accrues its deposit under this rule, and the target is not a prerequisite for block production.

Ordinary transfers require **D ≥ 2 × TV**, using the Accountable Node’s actual locked deposit and aggregate block transaction value. Scheduled reward minting and deposit-establishment transactions remain exempt from this collateral requirement.

## Open Call

### Definition

An Open Call is a public, dated invitation to apply for a stated number of Accountable Node or validator places. The Foundation administers the genesis Open Call, because before genesis no chain, participants or admission contract exist. Later calls and their terms are decided by the participant Accountable Nodes and validators, based on what the source code supports and the best interest of the network, and are administered by the admission contract. Every admission of an Accountable Node or validator, at genesis and at each later expansion, is made only through an Open Call. No place is allocated outside one, and no place is reserved for any applicant.

An Open Call states: the class of place (Accountable Node or validator) and the number of places; the eligibility requirements and the section of this specification that defines them; the application window with opening and closing times in UTC; the readiness requirements and the period of test-network operation required; the minimum machine requirements for each class of place; the selection rule; and the date by which results are recorded.

### Publication

Before the genesis application window opens, the Foundation publishes the current protocol specification and the genesis Open Call, at minimum, through: (1) the Foundation website, which holds the Open Call; (2) the public `streembit-blockchain-registry` repository, which holds the dated text of the Open Call. Later calls and their publication records follow the admission rules adopted by participants, with the channels recorded in the governance ruleset. The Foundation may publicise those calls without controlling applications or selection.

### Timing

The genesis Open Call window remains open for at least **14 days**. The Foundation may not shorten that window once published; it may extend it, with notice through the same channels. The Accountable Node sets the genesis timestamp once the admitted Accountable Node and genesis validators have passed technical readiness. Later Open Calls are published before they open, under the participants' rules.

### Selection rule

**Who qualifies.** An Accountable Node application qualifies if it is complete, received within the window, verified, and passes readiness. A validator application qualifies if it is received within the window and passes readiness. Validators have no identity verification; readiness is verified.

**Selection.** For each class, every qualifying applicant is admitted up to the number of places. If qualifying applicants exceed the places, a reproducible draw decides. Those not drawn form a waiting list in draw order. The draw is final.

**The draw at genesis.** The seed is the hash of the first block on the public test network produced after the window closes. The draw method is published with the Open Call before the window closes. Anyone can reproduce the draw from the method, the seed and the registrations on the test network. The Foundation has no discretion between qualifying applicants.

**The draw after bootstrap.** The admission contract runs the published draw procedure with predefined, verifiable randomness. It records the results and the waiting-list order on-chain.

### Genesis conditions

Genesis proceeds only when at least **1 Accountable Node** and **2 validators** have been admitted through the genesis Open Call and have passed readiness. The genesis Open Call provides **ONE** Accountable Node place. If the genesis Open Call does not produce the required participants, the Foundation extends the window through the same channels and genesis is postponed; no place is filled by any other means. If fewer applicants qualify than there are places, all qualifying applicants are admitted and the remaining places are carried to the next Open Call.

### Record

The genesis results are on-chain. Applications and the draw seed are on the public test network. The admitted Accountable Node and genesis validators are registered in the bootstrap sequence on the Streembit chain. After bootstrap, the admission contract records applications, Accountable Node verification results, selection and activation under the participants' published rules. Public records preserve the information needed to verify each admission without publishing Accountable Nodes' private verification documents. These records remain available for as long as the network operates.

## How to become an Accountable Node

Streembit maintains a public, on-chain registry identifying Accountable Nodes. The following requirements govern their admission and continued operation.

### Eligibility requirements

1. **Legal entity.** The applicant must be a registered corporation or limited liability company. Its officers' personal liability for fraudulent conduct depends on applicable law.

2. **Jurisdiction.** The entity must be registered and operating in the United States, United Kingdom, European Union, Japan or Australia. The approved list is published in the governance ruleset and may be extended by participant governance.

3. **Assets.** The entity must maintain at least **USD 10,000,000 (ten million US dollars) in verifiable assets**, supported by audited financial statements.

4. **Deposit.** No upfront deposit is required. Every Accountable Node starts with a zero locked deposit and accumulates 95% of its block-production rewards in a locked smart-contract deposit until the Accountable Node deposit requirement (**ADR**), initially **10,000 SBRIT**, is reached; the other 5% and all subsequent rewards are paid out. An Accountable Node may also lock SBRIT it already holds towards the ADR at any time. Reaching the ADR is not a prerequisite for block production. While the locked deposit D is below the ADR, the node may include ordinary transfers only up to **TV ≤ D / 2** per block, where TV is the aggregate transaction value requiring collateral coverage; once the ADR is reached, the node's operating deposit must satisfy **D ≥ max(ADR, 2 × TV)**. The same rule applies to every Accountable Node admitted at any time. Deposits remain locked and subject to protocol penalties.

5. **Software.** The node must run the commonly adopted, open-source Streembit software built from the published source without modification.

6. **Technical operation.** The node must run on a machine that meets the minimum requirements stated in the Open Call, publish its signing public key and reachable endpoint, maintain availability and synchronise its ledger. It must not selectively exclude valid transactions for personal advantage.

### Required disclosures

The application is recorded on-chain: at genesis on the public test network, from which the bootstrap sequence copies the admitted node's disclosures to the Streembit chain; after bootstrap with the admission contract. It holds company data only: the company name, registration number, jurisdiction, a link to and hash of its latest audited financial statements and of its business-registration record, and the node’s signing public keys and endpoint. The linked documents must be available to the verifier: the Foundation for genesis, and the verifier set by the participants' rules after bootstrap. They are not published. Disclosures must remain current.

### Claim validation

Disclosures must be verified before approval through audited financial statements, business-registration records and jurisdictional compliance checks.

Publication through Streembit’s GitHub repository and supplementary checks by accountability providers, relevant authorities or professional associations may support review. Publication alone does not establish accuracy.

### Application lifecycle

Admission of an Accountable Node follows the published eligibility requirements, capacity and selection rules. The Foundation verifies applicants for genesis only; after bootstrap, the admission contract verifies submitted eligibility attestations and applies those rules without Foundation approval or a separate governance vote on each applicant.

1. **Open Call.** Accountable Node places, including the places in the genesis producer set, are offered only through an Open Call (see *Open Call*), which states the number of places, the eligibility requirements, the application window and the date results are recorded. 

2. **Apply.** Genesis applicants register the required disclosures on the public test network during the window. After bootstrap, applicants register them with the admission contract during the window. No personal data is submitted.
 
3. **No fee.** In Phase 1 no fee is payable to the Foundation for application, admission or participation, so that every qualifying applicant can apply. The order of receipt confers no priority.

4. **Verify.** For genesis, the Foundation verifies the disclosures against the linked audited financial statements, business-registration records and jurisdictional compliance checks, and verifies key control and technical readiness. After bootstrap, applicants obtain signed company and financial or audit attestations from recognised external providers, bound to their node public keys. The admission contract verifies provider authority, signatures, required claims, validity and revocation status under the participants' rules. Technical readiness requires separate evidence: each applicant must have operated a node on the public test network for the period stated in the Open Call and passed its published checks. Supporting company documents and financial records remain off-chain; the chain records the necessary claims, verification results and evidence references.

5. **Admit.** All applicants that meet every requirement are admitted up to the number of places. If they exceed the places, admission is decided by the draw defined in *Selection rule*, and the remainder form a waiting list. After bootstrap, the admission contract records a refusal with the requirement not met. Genesis selections are registered as ACTIVE within bootstrap. After bootstrap, the admission contract activates selected applicants when the published selection and readiness conditions are met, without Foundation signatures or discretionary approval.

6. **Record.** The results are recorded on-chain as described in *Open Call → Record*.

7. **Operate.** Maintain the applicable deposit coverage, operational requirements and current disclosures.

8. **Exit.** Announce withdrawal. The deposit may be released after the governance-defined unbonding period, provided no dispute or fraud proceeding remains pending. A vacated place is offered to the waiting list and, if the list is empty, held for the next Open Call.

**Capacity.** At genesis the ceiling is **1**, and the genesis Open Call offers that place. The number of ACTIVE Accountable Nodes never exceeds **5**, because the allocation rule caps their combined share at 50%.

### Consequences of misconduct

Fraud, protocol violations or attack participation may result in confiscation and burning of accumulated locked deposits and blacklisting under the enforcement and appeal rules. Recorded evidence may support separate civil or criminal proceedings against the entity or responsible officers.

## Validator Requirements

Validators independently verify and attest sets of transactions. After bootstrap, every block requires the attestation of one eligible validator selected by the deterministic selection rule, and every transaction of the block must be marked valid in it. Genesis validators attest the bootstrap sets as described in *Genesis Strategy*.

### Eligibility requirements

1. **Identity.** Validators are anonymous. No identity information is collected, and no identity check is made by the Foundation, an Accountable Node or anyone else, so no officer ever decides on a person's identity. Each validator has a unique ID and a published signing public key. Blacklisted participants are ineligible.

2. **Capacity.** At genesis the ceiling is **36**, and the genesis Open Call offers those places.

3. **Deposit.** Genesis validators cannot be required to lock a stake: genesis creates no SBRIT, and the protocol allows no premine or founder allocation, so no SBRIT exists for them to lock. Instead, 95% of their validation rewards accumulate in a locked smart-contract deposit towards **1,000 SBRIT**. The other 5% and all subsequent rewards are paid out; the deposit remains locked and subject to penalties. Validators admitted after bootstrap lock the stake set under the participants' rules when admitted.

4. **Operation.** Validators run the commonly adopted, open-source software in validator mode on a machine that meets the minimum requirements stated in the Open Call, publish reachable endpoints, maintain synchronised ledger state and meet protocol timeouts. Unresponsive validators are excluded from selection until they resume responding.

### Registration lifecycle

1. **Apply.** Places are offered only through an Open Call (see *Open Call*). Genesis applicants register their signing public key and endpoint on the public test network during the window. After bootstrap, applicants register with the admission contract during the window. No identity information is submitted. The order of receipt confers no priority. An application received outside the window is not considered.

2. **No fee.** In Phase 1 no fee is payable to the Foundation for application, admission or participation, so that every qualifying applicant can apply.

3. **Readiness.** Each applicant must have operated the validator software on the public test network continuously for the period stated in the Open Call before the window closes and must pass the published readiness checks, which also prove control of the signing key and the endpoint.

4. **Select.** All ready applications received within the window are admitted up to the number of places in the Open Call. If ready applications exceed the places, admission is decided by the draw defined in *Selection rule*. The Foundation administers the genesis selection without discretion between qualifying applicants; the admission contract applies the selection rules after bootstrap. Ready applicants not drawn form a waiting list, in draw order, for places vacated before the next Open Call.

5. **Activate.** Genesis validators are registered as ACTIVE within the fee-free bootstrap sequence. After bootstrap, the admission contract activates selected applicants when the published selection and readiness conditions are met, within the ceiling in force for the Open Call. No Foundation signature or separate governance vote on the applicant is required. After bootstrap, the admission contract records refusals with the unmet requirement, subject to the appeal rules.

6. **Record.** The results are recorded on-chain as described in *Open Call → Record*.

7. **Exit.** Announce withdrawal. Deposits may be released after the governance-defined unbonding period, provided no dispute or slashing proceeding remains pending. A vacated place is offered to the waiting list and, if the list is empty, held for the next Open Call.

### Duties

Validators check transaction signatures, balances, account sequences, replay rules and applicable Accountable Node deposit coverage before signing, every transaction of a set in order on the parent block's state. They attest sets: one signature per set over the set number, the parent block hash and the ordered verdicts, which the block carries. The Accountable Node and receiving nodes separately enforce aggregate block-value collateral coverage.

### Rewards

Each eligible ACTIVE validator receives rewards under the allocation rule in *SBRIT Issuance Schedule*: **5% of scheduled issuance**, or an equal part of the remainder after Accountable Node allocations when that is less. Transaction fees are separate income paid to the attesting validator under *Transaction Fees*.

### Penalties

Invalid or conflicting attestations, collusion and other violations may result in confiscation and burning of accumulated deposits and blacklisting under the enforcement and appeal rules.

### Initial participation

A minimum of **2 ACTIVE validators** is required from the end of the bootstrap sequence and at all times thereafter. Genesis validators are selected through the genesis Open Call, readiness-tested before genesis, and registered within the bootstrap sequence. Each earns its own deposit from attestation rewards; participation does not require founder-funded deposits.


# Governance

After bootstrap, governance decisions are made and executed by the participants who operate the network. An Accountable Node may submit the transaction implementing an approved decision; nodes and smart contracts verify the required approval and activation conditions. No Foundation signature or approval is required.

1. **Who votes.** Every ACTIVE Accountable Node and every ACTIVE validator has one vote, counted per registered node ID or validator ID. Applicants, waiting-list members and suspended, exited or blacklisted participants do not vote. The Foundation has no vote by virtue of its role.

2. **Who proposes.** Any ACTIVE participant may propose a change; anyone, including the Foundation, may comment.

3. **Procedure.** Notice, voting, approval thresholds and activation delays are set by the participants after bootstrap through the source code they adopt and the Governance contract.

4. **Open participation.** Qualified applicants are admitted under the admission procedure without a separate governance vote on each applicant.

5. **Equal treatment.** Later entrants hold the same rights as earlier ones from the block they become ACTIVE. New requirements apply to incumbents as well as applicants, within a published transition period.

6. **Limits.** The maximum total supply of **10,000,000 SBRIT** is fixed and is not subject to voting or amendment. No change may raise an issuance rate above the genesis schedule, or raise the aggregate producer allocation above **50% of scheduled issuance**. These prohibitions cannot be removed or weakened by a governance amendment. Any other change to this section must be proposed expressly as a governance amendment.

7. **Transparency.** Proposals, comments, votes by participant ID, decisions and their execution are recorded on-chain and published. Accountable Node company documents and other private verification information remain confidential.

Suspensions, exclusions, deposit penalties and appeals follow the procedures adopted by participants. Objectively verifiable protocol conditions may be enforced automatically; cases requiring judgement follow participant governance. The Foundation has no reserved authority over those actions, admissions, governance execution or contract activation.

After bootstrap, participants set the detailed procedures, accepted attestation providers and execution permissions through the source code they adopt and the Governance contract. Changes requiring new software still require implementation and participant adoption.

The Foundation may maintain the reference implementation, support development, test code, publish documentation and publicise participation opportunities. Repository maintainership does not activate contracts, impose releases or confer control over admission or governance.
 


# Streembit Account-Based Transaction Model

Streembit uses an account-based ledger rather than Bitcoin’s UTXO model. Users, collaborators and contracts are identified by addresses, with balances recorded in ledger state. Transfers debit the sender and credit the recipient, supporting smart contracts and security deposits without UTXO selection.

The account model separates internal ledger design from external interfaces. Familiar CLI and RPC operations, including `getbalance` and `sendtoaddress`, support integration without requiring Streembit to reproduce Bitcoin’s transaction structure.

**Alignment with PoC Requirements**

**Deposit Validation (D ≥ 2 × TV):** Deposit coverage is checked against the Accountable Node’s locked SBRIT deposit recorded in contract state, not its freely spendable wallet balance. Accountable Nodes and receiving nodes enforce coverage for the aggregate transaction value requiring collateral in each block.

**SBRIT Account Balances:** Phase 1 uses SBRIT as its sole native asset. The internal balance map retains the structure `(address, assetId) → balance`. Retaining an asset identifier does not introduce additional launch assets.

**Legal and Institutional Advantages**

**Regulatory Compliance:** Account balances provide familiar records for compliance review. The ledger model itself does not establish regulatory compliance or implement account-freezing and seizure powers.

**Audit Trails:** Recorded transactions allow account balances and movements to be traced and reconciled.

**Institutional Integration:** Account-to-account transfers and documented interfaces support integration with existing accounting and payment systems.

**Performance and Scalability Benefits**

**State Management:** Account balances are maintained as keyed state entries, supporting direct balance queries and updates.

**Transaction Simplicity:** Transfers update account balances without selecting and consuming UTXOs. Transaction processing must also apply fees, sequence checks and other validity rules.

**Smart Contract Efficiency:** Contracts operate through the protocol’s permitted state transitions, supporting transfers, escrow and other contract-controlled balances without UTXO management.

**Mint transactions deposit requirement:** Mint transactions executed under the SBRIT Issuance Schedule are exempt from **D ≥ 2 × TV**. They create supply under consensus-enforced rules rather than transfer existing user funds.

### Account Model Technical Summary

**Storage Layout:**
- User and contract accounts are identified by addresses.
- Contract state is stored under the contract address.
- Balances are stored as `(address, assetId) → amount`.

**Transaction Model:**
- Account-based transfers rather than UTXO inputs and outputs.
- Per-account sequence numbers enforced under the transaction and replay rules.
- Debit-credit balance updates.
- Locked funds are moved under contract control and reported through contract views; they are unavailable for ordinary spending.

**Addresses:** see *Keys, signatures and addresses*.

#### Account Model in Practice

The CLI exposes familiar balance and transfer operations.

Bitcoin:
```text
bitcoin-cli getbalance
```

Streembit:
```text
streembit-cli getbalance
> 1150.000
```

Balances are denominated in SBRIT by default.

Sending Funds:
```text
streembit-cli sendtoaddress <recipient-address> 50.0 SBRIT
```

Illustrative Transaction Record:
```text
TxID: a7f9c3b8d2e1f4a6...
Type: Transfer
Sender balance before: 1250.00 SBRIT
Sender balance after: 1199.99 SBRIT
Recipient balance before: 800.25 SBRIT
Recipient balance after: 850.25 SBRIT
Amount: 50.00 SBRIT
Fee: 0.01 SBRIT
Block: #12345
Status: Confirmed
```

Transfer validation checks the sender’s spendable balance, including the fee, and the required account sequence. Contract-controlled deposits and escrow cannot be spent through ordinary transfers. Their balances and release conditions are obtained through the relevant contract interfaces.


# Block production

PoC combines identifiable block producers, set attestations and deposit-backed accountability to support rapid transaction processing. During initial operation, active Accountable Nodes produce blocks sequentially. Block height establishes their order, and an accepted block is final. This arrangement is designed to enable sub-second transaction confirmation.

#### Main attributes

- Every block carries one set attestation signed by an eligible validator, and every included transaction is marked valid in it.
- The Accountable Node signs each block, with the parent block's hash in the signed header, and assigns its next sequential height.
- Ordinary transfers require aggregate collateral coverage of **D ≥ 2 × TV**.
- Identified Accountable Nodes are subject to applicable legal accountability, and all participants to protocol penalties.

### Creator responsibility for block production

The Accountable Node checks the set itself while the validator checks it, each transaction in order on the parent block's state, balances, account sequences, replay protection and deposit coverage, and compares its verdicts with the validator's attestation before assembling the block from the transactions both found valid. It then signs and publishes the block.

The creator signs the hash of the following data:

```text
H(chainId ‖ timestamp ‖ txs_concat_txid ‖ txs_total_value ‖ creator_id ‖ parent_hash ‖ H(attestation))
```

Here, `chainId` identifies the network, `timestamp` records block creation time, `txs_concat_txid` contains the ordered transaction IDs, `txs_total_value` records their total value, `creator_id` identifies the Accountable Node, `parent_hash` is the hash of the previous block and `H(attestation)` is the hash of the set attestation over the set number, the parent hash and the ordered verdicts. The expression defines the signed digest, not the signature itself.

The block hash covers the header: `chainId`, `version`, the transaction root, `timestamp`, `parent_hash` and the set attestation. A block's hash therefore commits to the whole chain before it, and a block that does not follow a node's tip is detected by every node. Block height accompanies the block for sequential storage and acceptance.

## The first block

The chain has no predefined genesis block. The selected Accountable Node, the genesis validators and the genesis timestamp are published before bootstrap, and every node records them before it accepts a block. Block number **1** is the first block of the bootstrap sequence: an ordinary block, produced by the selected Accountable Node and attested by a genesis validator. The bootstrap creates no SBRIT and carries no allocation or transaction fee. The required system-contract deployments and initial registrations are verified by every node as part of bootstrap.

## Producing subsequent blocks

The Accountable Node assembles each block from one set: the transactions that its own check and the validator's attestation both found valid, in set order, up to the configured set size. It applies the protocol checks and publishes successive blocks. It must not selectively exclude valid transactions for personal advantage.

Ordinary transaction fees are fixed at **0.01 SBRIT** under the published rules; required bootstrap transactions and scheduled SBRIT mint transactions are fee-free. Block-production and validation rewards compensate the respective participants for protocol work, supporting predictable transaction costs without competitive fee bidding.

## The right to create a block

After bootstrap, only ACTIVE Accountable Nodes may produce blocks. The bootstrap blocks are produced and signed by the Accountable Node selected through the genesis Open Call and attested by the genesis validators, with no reward or fee. Admission is through the Open Call procedure in *How to become an Accountable Node* and registration in the on-chain registry. The Foundation administers the genesis admission process only; subsequent admissions are administered by the admission contract under the published rules.

Production among ACTIVE Accountable Nodes is assigned by time slots. Time is divided into slots of **60 seconds** counted from the genesis timestamp. A round is one slot for each ACTIVE Accountable Node in the registry at the start of the round, in an order derived from the hash of the last block of the previous round; changes to the set of ACTIVE Accountable Nodes take effect at the next round boundary. A block is valid only if signed by the Accountable Node holding the slot at the block's timestamp. If the slot holder publishes no block within the first **10 seconds** of its slot while valid transactions are pending, the next node in the round's order may produce for the remainder of the slot, and so on in turn; a slot with no pending transactions is not a missed slot. Missed slots are counted under the unresponsiveness rules. With a single ACTIVE Accountable Node, that node holds every slot.

Until multi-producer consensus is implemented and activated, the sole ACTIVE Accountable Node produces all blocks. Additional Accountable Nodes may be activated only after multi-producer consensus has been implemented and tested.

### Adaptive Block Creation Modes

#### Performance

- Our current measured TPS (measured with secp256k1 signatures): 100 tx/s at a 95th percentile of 0.33 s, and 200 tx/s at 0.58 s;
- The ceiling with the current design: about 220–250 tx/s.

*Design note: in Phase 2 or Phase 3, alongside design improvements such as parallel execution of independent transactions and pipelined block production, we aim to move the performance-critical core (state execution, signature verification and block processing) into Rust modules, with the goal of reaching at least 100,000 transactions per second.*

#### Mode 1: Instant Blocks (Early Adoption)

Mode 1 prioritises prompt processing during initial operation. Pending transactions are cut into a set when the set reaches the configured size or after a short wait, each set becomes one block, and a block never combines sets. The measured rates of the Performance section are reached in this mode.

Receiving nodes:
- Verify the authorised creator and block signature.
- Verify every transaction, applied in block order, and the set attestation that marks each of them valid.
- Enforce aggregate transaction-value coverage of **TV ≤ D/2**, subject to the defined exemptions.
- Accept new blocks only at the next expected height.

**Coordinator during Mode 1**

During initial operation, the sole ACTIVE Accountable Node produces all blocks. Once multi-producer consensus is activated, production follows the slot-assignment rules.

#### Mode 2: Epoch-Based High Throughput (Scale Phase)

Epoch-based production is a future scaling proposal, targeting **100–1,000+ transactions per second**. Its scheduling and multi-producer coordination rules require separate specification.

#### Shadow Block Publishing System

A proposed later arrangement assigns primary and standby Accountable Nodes to production slots. These are block producers, distinct from transaction validators.

#### Shadow Operation Protocol

Standby publication requires defined failover timing, producer authority and conflict-handling rules. It is not part of initial single-producer operation.

### Additional rules

Nodes reject transactions already recorded in the accepted ledger and enforce per-account sequence rules. Matching blocks already stored at a height are treated as duplicates; conflicting blocks at that height are rejected. Nodes missing blocks retrieve the intervening heights before applying later blocks.


## Validator Role and Set-Level Validation Process

### Overview

Validators independently check and attest sets of transactions. Accountable Nodes assemble blocks from them, and receiving nodes verify the blocks before acceptance. This division supports parallel processing while enforcing transaction validity and deposit coverage.

### The Validation Architecture

Validators sign sets, not blocks: one signature per set over the set number, the parent block hash and the ordered verdicts, one per transaction. The block carries that attestation, and a transaction is attested when its verdict in the attestation is valid. Every block requires the attestation of one eligible validator: a genesis validator during bootstrap, and a validator selected by the Accountable Node from the ACTIVE validators after bootstrap.

Identified Accountable Nodes, locked deposits and applicable legal accountability complement these checks; they do not replace independent verification.

### Rationale for Set-Level Signatures

One signature per set lets a validator check many transactions for the cost of one signing and one round trip, and lets the Accountable Node check the same set at the same time on its own copy of the state instead of waiting first. The validator checks the transactions in set order on the parent block's state, so a transaction is judged against the state the earlier ones of the set left, which a per-transaction attestation could not do. Validators still require synchronised ledger state, and processing remains dependent on timely responses.

### Instant Mode Validation (Mode 1)

In instant mode, each set becomes one block:

1. Transactions enter the mempool, which admits a transaction only if its timestamp is within the admission window of the Accountable Node's clock.
2. The Accountable Node cuts a set when the configured size is reached or after the configured wait, and sends it to the selected eligible validator with the parent block hash.
3. The validator checks every transaction of the set in order on the parent block's state, signatures, balances, account sequence, replay protection and applicable deposit coverage, and returns the signed attestation with one verdict per transaction. At the same time the Accountable Node checks the same set on its own state.
4. The Accountable Node compares the verdicts: a transaction valid on both sides goes into the block, one invalid on both sides is refused with the reason, one the two disagree on is left out and its sender told to retry, and the disagreeing validator leaves set selection until it is back on the Accountable Node's chain.
5. The Accountable Node assembles the block from the agreed transactions, includes the attestation, signs the block and publishes it at the next sequential height.

#### Mathematical Formula for Instant Mode

For an ordinary transfer, the collateral check is:

```text
V(Tn) ≤ D/2
```

`V(Tn)` is the transaction value in SBRIT; `D` is the Accountable Node’s locked deposit. Passing this check does not replace the other transaction-validity requirements.

### Epoch Mode Validation (Mode 2)

Blocks of many transactions are in operation under Mode 1. Epoch mode is a future proposal for scheduling production across several Accountable Nodes. Aggregate collateral coverage must be checked at both assembly and receipt.

#### Division of Responsibilities

**Validators:** Verify a set as a whole, each transaction in order on the parent block's state, and attest it with one signature.

**Accountable Node:** Verify the same set on its own state, compare with the attestation, enforce aggregate deposit coverage, and sign the assembled block.

**Receiving nodes:** Independently verify the block’s transactions in order, the set attestation, the creator signature, the parent hash, the expected height and aggregate deposit coverage.

#### What the Validator Sees

A validator checks the whole set, so sequence and balance rules within a set, including a transaction that depends on an earlier one of the same set, are checked by it. What it does not see is which transactions the Accountable Node leaves out after the comparison, so the aggregate coverage of the final block is the Accountable Node's and the receiving nodes' check.

#### Mathematical Formula for Epoch Mode

The collateral condition at assembly and receipt is:

```text
TV ≤ D/2
```

`TV` is the aggregate transaction value requiring collateral coverage; `D` is the creator’s locked SBRIT deposit. This condition is necessary but not sufficient for block acceptance.

#### Genesis and Initial Operation

Genesis creates **no SBRIT**. The genesis validators selected through the genesis Open Call attest the bootstrap sets without reward or fee; no Foundation key is used on-chain. After bootstrap completion, set attestation is performed by ACTIVE validators; no other key may attest an ordinary transaction, and without an available validator the Accountable Node produces no block. Scheduled SBRIT mint transactions remain fee-free.

Scheduled reward minting and deposit-establishment transactions retain their defined collateral exemptions. Ordinary transfers remain subject to actual deposit coverage.

### Benefits of Set-Level Validation

- One signature and one round trip per set of up to the configured size.
- The Accountable Node's own check runs while the validator checks, so assembly follows the attestation at once.
- Transactions within a set checked against each other's effects, in order.
- Separation of transaction checks from aggregate block checks.
- Support for the sub-second confirmation objective.

### Security Analysis

Attestations identify validators approving transactions; they do not eliminate receiving-node checks. Deposit penalties apply to accumulated locked funds under the enforcement and appeal rules. Legal consequences depend on applicable proceedings.

#### Critical Insight: Network Verification is Essential

Receiving nodes reject blocks that exceed permitted aggregate transaction value or otherwise violate protocol rules. Independent verification prevents reliance solely on the creator’s own checks.

### Canonical Transaction Ordering

Mempool timestamps support local scheduling but do not guarantee identical arrival order across nodes. Accepted ledger order follows sequential block heights and transaction order within each block. Per-account sequence and replay rules remain mandatory.

### Deposit Management

Deposits remain locked under their contract rules. Ordinary transfers must satisfy coverage using the creator’s applicable locked deposit.

For the future epoch proposal, deposit reductions would be restricted during an active epoch, with changes applied at epoch boundaries. These are not initial-operation rules.

### Summary: The PoC Validation Architecture

Validators check and attest sets, one signature per set. Accountable Nodes check the same sets themselves, compare, and enforce aggregate coverage during assembly. Receiving nodes independently verify the completed block, transaction by transaction in order. This division supports rapid processing without treating signatures, deposits or accountability as substitutes for complete protocol validation.


## Transactions

### Account-based, unified addressing

Streembit uses an account-based model with distinct user and contract addresses under a shared addressing scheme.

Ordinary user transactions include:
- **Value transfer:** debit the sender and credit the recipient.
- **Contract call:** invoke contract code with optional value.
- **Contract deployment:** publish code and create a contract account.

There are no UTXO inputs or outputs. Phase 1 uses SBRIT; spendability depends on available account balances. Deposits and escrow remain under contract control and are queried through contract state.

The CLI provides familiar operations such as `getbalance` and `sendtoaddress`. Contract code and storage are identified by the contract address.

### Replay handling

Ordinary account transactions must satisfy the sender’s account-sequence requirement. Timestamps contribute to transaction identification but do not replace sequence enforcement.

Transaction identifiers are calculated as:

```text
txid = H(chainId ‖ timestamp ‖ payload ‖ signature ‖ salt ‖ sequence)
```

Nodes reject transactions already recorded in the accepted ledger and enforce sequence, signature and balance checks before applying state changes. Bootstrap and protocol reward transactions follow their separately defined validation rules.

During initial operation, the authorised Accountable Node publishes blocks sequentially, and receiving nodes accept new blocks at the next expected height. Block ordering does not replace transaction-level replay protection.

---

## Keys, signatures and addresses

Every signer, user, Accountable Node and validator alike, signs with the signature scheme of the protocol version in force. Version 1 accepts one scheme, the hybrid `ed25519+ml-dsa-65`: a signature is valid only when both of its parts verify. A later protocol version may accept other schemes.

A user address is derived from the scheme name and the public key, so an address belongs to one scheme and one key. A contract address is the contract's identity, derived as in *CID derivation*, and contract state is stored under it. Both are Base58Check with a 32-byte payload and distinct prefixes, `SB` for users and `CB` for contracts. These are Streembit formats, not compatible with Bitcoin addresses.

A transaction and a block header name each signer by its address and each signature by its hash. The public key is stored once in the chain state under its address, and the signatures under their hash. A transaction and a block travel with the keys and signatures they name, and are refused when one is missing or surplus.

### CID derivation

The contract identity is derived deterministically from the contract's canonical code path, the deployer's public key and the chain id, so the same contract deployed by the same deployer on the same network always has the same identity, and a contract can be upgraded in place without changing it. The exact byte layout is defined by the node implementation and is not part of this specification.


## Smart contracts

A smart contract is an agreement whose execution is both automatable and enforceable. Automatable by computers and software, although some parts may require human input and control.

## Smart contracts deployment

Deployment records the contract code and its service interface (facade) on-chain under their hashes. Nodes retrieve the stored bytes and verify them against the contract metadata before execution. The ContractAccount remains small and consensus-focused.

During bootstrap, the selected Accountable Node's deployer key signs the system-contract deployment transactions, and every node verifies the published bootstrap contents. No Foundation key or signature is required.

After bootstrap, participant governance authorises deployments and upgrades through the contract-approval contract. A proposal records its source reference, purpose, code hash and facade hash; participants record test results and approval on-chain. An Accountable Node submits the deployment or upgrade transaction, and every node accepts it only if the supplied bytes match the approved hashes and the activation conditions are met. The review period, test criteria and approval threshold are set by participants through the source code they adopt and the Governance contract.

Contracts whose operation requires a licence or is unlawful are excluded by the published inclusion criteria.

**Contract storage keys**. A contract's balance and its state are both stored under the contract address; the state as cells under ```sc/<contract address>/kv/<key>```.

### Smart Contract Execution

Smart contracts are approved code: published system contracts established during bootstrap, or deployments and upgrades authorised by participant governance through the contract-approval contract. Every node verifies the contract code and its service interface against the hashes recorded in the contract's metadata before each execution. Deployment authorisation and this integrity check are the trust model; contracts run inside the node process without process-level isolation.

A contract interacts with the node only through a service interface delivered over the node's event bus, which offers:
- Read access to the key-value store.
- Access to transaction details (sender, value, parameters).
- Account balance queries.
- Signature verification and hashing.

The service interface has no write operation. A contract does not change state; it returns a state change proposal consisting of storage operations and balance changes. The PoC Engine validates every balance change against the state the block has built so far, the ledger plus the effects of the earlier transactions of the same block: the prior balance must match it, the arithmetic must be correct and a debit must be covered. Storage operations are applied as returned; keeping them within the contract's own namespace is a property of the approved code, not an engine check. The engine applies the proposal, any applicable fee debit and the sender's sequence update to the block's state, a proposal that fails validation fails the transaction alone, and the block's transactions are committed together in one atomic batch.


## Wallet

The Streembit wallet manages keys, accounts and transactions on the account-based ledger. Addresses are defined in *Keys, signatures and addresses*.

#### Scope and goals

- Manage SBRIT accounts and transactions.
- Provide familiar balance and transfer operations.
- Display contract-controlled deposits and escrow separately from spendable balances.

#### Key material and derivation

The wallet derives its keys from a 24-word recovery phrase, each part of the signature scheme on its own path. Sensitive key material is stored locally and encrypted using a passphrase-derived AES-256 key.

A usable seed or backup enables recovery after losing the wallet file. Without the required keys or recovery material, access to the corresponding funds cannot be restored.

#### Balances and encumbrances

`getbalance` reports the spendable SBRIT balance. Funds transferred into deposit or escrow contracts are controlled by those contracts and reported through their views. They must not be counted as spendable or subtracted twice.

#### Sending and receiving

Receive SBRIT by sharing a user address. An illustrative transfer command is:

```text
streembit-cli sendtoaddress <recipient-address> 50.0
```

Ordinary transactions require a **0.01-SBRIT fee**. Transfers must satisfy spendable-balance, sequence and other protocol checks.

#### Replay handling

The wallet constructs transactions with the required account sequence and transaction-identification fields. Nodes reject transactions already recorded in the accepted ledger and enforce sequence validity.

Transaction status reflects inclusion in accepted blocks under the sequential block-height model. Automatic reorganisation and re-inclusion are not assumed.

#### Developer and explorer integration

Account metadata is accessed through `acct/<address>/meta`, balances through `acct/<address>/balance/<asset>`, and contract state through `sc/<contract address>/kv/*`.

## Streembit CLI

### Notes

The CLI provides account-balance, transfer and contract operations. Spendable balances exclude funds moved under contract control; deposit and escrow information is obtained through contract queries. Phase 1 examples and operations use SBRIT.

### 1) Error codes

Validation errors distinguish unsupported versions, invalid chain identifiers, malformed field lengths or public keys, invalid encoding, missing salts, invalid parameters and unsupported hash algorithms.

Exact identifiers and response formats follow the implemented interface reference. Errors must not be interpreted as successful transaction submission or execution.

### 2) Security & ops notes

- Explicit deployment parameters, support deterministic calculation of the contract address before deployment.
- Including `chainId` binds identifiers to the intended network.
- Replay protection additionally requires account-sequence enforcement and duplicate-transaction rejection.

### 3) Conformance

Implementations must follow the specified address derivation, serialization and transaction-validation rules. Deterministic inputs must produce consistent identifiers, and malformed inputs must be rejected. Conformance claims require matching test vectors and verified interface behaviour.


### Reputation management on Streembit

Reputation management is a system that collects, distributes, and aggregates feedback about past behaviour. A reputation management system maintains trust in online communities. The Streembit reputation system is used by smart contracts to establish trust in smart contract-based trades.

### Private transaction with smart contracts

The Streembit private transaction is an attempt in addressing the privacy issues of the blockchain. The Streembit private transaction is always based on a smart contract so that the contract can be enforced outside of the blockchain, and within conventional enforcing frameworks, such as in court or involving other law enforcement methods.

---

## Emergency Response

### Network Attack

Nodes reject invalid transactions and blocks. Misconduct may result in blacklisting and confiscation of accumulated locked deposits under the enforcement and appeal rules.

Automatic circuit breakers and a Governance-controlled network pause are intended safeguards. Their triggers, scope, authorisation and resumption procedures require specification before implementation. Automatic rollback is not part of the current response model.

---

## Success Metrics & Monitoring

- **Performance requirement:** At least **10 TPS** with **sub-second transaction confirmation**, to be verified through testing.
- **Reliability:** Monitor availability and processing failures.
- **Participation and security:** Monitor ACTIVE validators and deposit coverage.
- **Public dashboard:** Intended reporting of SBRIT issuance, block height and operational metrics.

---

## Summary

- **SBRIT:** Pays fees, rewards protocol work and secures participation through locked deposits.

- **Genesis and issuance:** Genesis creates no SBRIT. Each eligible ACTIVE Accountable Node receives **10% of scheduled issuance**; each eligible ACTIVE validator receives **5%**, or an equal part of the remainder when that is less. The scheduled rate is a constant 100 SBRIT per hour, with no eras. Unallocated issuance is not minted in that hour and remains available. While a deposit is below its target, 95% of each reward is locked and 5% is paid out. Maximum total supply: **10,000,000 SBRIT**; issuance ends when it has been minted. Genesis, required bootstrap transactions and scheduled mint transactions are fee-free.

- **Participation:** The genesis Open Call offers one Accountable Node place and 36 validator places, with at least two validators required for launch. Validators are anonymous; Accountable Nodes are identified. Later Open Calls and ceilings are decided by the participants. The Foundation administers genesis admission only; later Open Calls and admissions are administered by the admission contract.

- **Authority:** The Foundation's launch-administration role ends at verifiable bootstrap completion. Genesis validators attest bootstrap blocks without reward or fee. No Foundation key is used on-chain; participants govern subsequent decisions and contract approvals.

- **Security and operation:** Sequential block-height ordering, independent verification, **D ≥ 2 × TV** coverage for ordinary transfers, and Governance authorisation support accountable network operation.

---
## APPENDIX: Additional Elements Under Consideration

Research topics outside Phase 1; no delivery commitments.

### A) Advanced Performance Optimizations

- Layer 2 scaling
- High-frequency trading state channels
- Zero-knowledge proofs: privacy and compliance research

### B) Institutional Integration Features

- SWIFT connectivity
- CBDC interoperability
- Securities settlement (T+0)

## References

These sources provide technical background and conceptual context; they do not define Streembit’s protocol rules.

1. Satoshi Nakamoto. [Bitcoin: A Peer-to-Peer Electronic Cash System](https://bitcoin.org/bitcoin.pdf).
2. NIST. [Recommendation for Block Cipher Modes of Operation: Galois/Counter Mode (GCM) and GMAC](https://doi.org/10.6028/NIST.SP.800-38D).
3. [Algorand](https://arxiv.org/abs/1607.01341).
4. [Smart Contract Templates: foundations, design landscape and research directions](https://arxiv.org/abs/1608.00771).
5. [Smart Contract Templates: essential requirements and design options](https://arxiv.org/abs/1612.04496).
6. Georgios Chalkiadakis, Edith Elkind and Michael Wooldridge. [Computational Aspects of Cooperative Game Theory](https://www.cs.ox.ac.uk/publications/publication7755-abstract.html).
7. Wes Kussmaul. *Quiet Enjoyment*. [PKI Press](https://www.pkipress.com/node/1).
