# Streembit Blockchain Bootstrap

## What the bootstrap does

The bootstrap creates a brand-new Streembit blockchain: the system contracts, the governance and minting rules, the registered and ACTIVE genesis validators, and the ACTIVE Accountable Node. No Foundation key is used: the Accountable Node signs with its own key, and each validator with its own key on its own machine. Genesis creates no SBRIT, and every bootstrap transaction is fee-free by its type (`BOOTSTRAP_DEPLOY`, `BOOTSTRAP_CALL`), so no participant needs a balance.

Two scripts take part, each on its own machine:

| Machine | Script | npm command | Key it holds |
|---|---|---|---|
| The Accountable Node | `scripts/bootstrap/bootstrap.ts` | `npm run bootstrap` | the Accountable Node's identity key only |
| Each genesis validator | `scripts/bootstrap/validator-bootstrap.ts` | `npm run bootstrap:validator` | that validator's identity key only |

Both scripts run node code in their own process, with their own config and database. The validator's script starts the normal node (`node/src/app/appstart.ts`) as a validator. The Accountable Node's script starts only what the bootstrap needs, block production and the HTTP server; it does not start the mint scheduler or the lookup client, so the bootstrap produces the bootstrap blocks and nothing else. On top of that, each script does its own side of the bootstrap. The scripts are the authoritative definition of the process; this document is a summary.

## The bootstrap policy

Every node's config names the same policy file with `policyMode` and `policyFile`: a published policy in the `streembit-blockchain-registry` package (`registry`, for example `devnet-1`) or, on devnet only, a file on disk (`local`, for example `node/config/devnet-policy.json`). The file holds the genesis timestamp and the bootstrap policy:

- `accountableNode`: the `nodeId` and `publicKey` of the selected Accountable Node
- `validators`: the `validatorId` and `publicKey` of each admitted genesis validator, at least 2
- `approvalThreshold`: how many validator signatures the Accountable Node's approval needs, from 1 to the number of validators
- `approvalSender`: the `validatorId` whose address sends the approval transaction

Each node writes this policy and the genesis timestamp from the file into its own store when it first opens it, before any block. A node whose store already holds a different policy stops at start, so every node runs the bootstrap everyone agreed to. The contracts and the nodes read the recorded policy; the bootstrap ends with the completion record the Accountable Node's approval writes, after which no bootstrap transaction is accepted.

## Configuration per machine

- **The Accountable Node:** its config (for example `node/config/devnet-node1.json`) with `identity.role` `creator`, its identity key equal to the policy's `accountableNode.publicKey`, `policyMode` and `policyFile`, and every genesis validator in `peers` with the `validator` role and a `baseUrl`: the Accountable Node sends them the sets to attest, and they reach its coordinator. Its private key is in the environment variable `identity.privkeyEnv` names (`PRIVKEY_NODE_001` on devnet).
- **Each validator:** its own config (for example `node/config/devnet-validator1.json`) with `identity.role` `validator`, its `identity.nodeId` and key equal to its entry in the policy's `validators`, the same `policyMode` and `policyFile`, and the Accountable Node in `peers` with the `creator` role and a `baseUrl`. Its private key is in the environment variable its `identity.privkeyEnv` names (`PRIVKEY_VALIDATOR_0001`, `PRIVKEY_VALIDATOR_0002` on devnet). No other machine holds it.
- **Input files:** `governance_rules.json`, `mint_rules.json` and `acnode_application.json`, whose `nodeId` must be the policy's Accountable Node. The bootstrap reads them from the `streembit-blockchain-registry` package, from the folder `contract-inputs/<policy name>/` of the policy the config names; a devnet node with a local policy file reads the folder `devnet-1`. The applicant's own data enters `acnode_application.json` through a pull request to the registry. On devnet only, when the file's `nodeId` is not the policy's Accountable Node, the bootstrap registers the application with the `nodeId` and public key of the devnet policy and says so in its output; on every other network a mismatch stops the bootstrap.
- **Environment:** `CONFIG_PATH`, the path of that machine's config, set on every machine (the scripts load a `.env` file).

## Launch order

1. **The Accountable Node:** `npm run bootstrap`. It deletes its own database (a new bootstrap starts a new chain), writes the bootstrap policy into its store, starts its node and waits for a genesis validator to be reachable.
2. **Each validator:** `npm run bootstrap:validator`, on its own machine, with an empty data directory: delete the directory of any earlier chain first, since its node syncs the new chain from the Accountable Node from block 1.
3. The Accountable Node deploys and initializes the contracts as soon as a validator attests its sets, publishes the rules and registers its application.
4. Each validator script registers its validator once the validator contract has synced. The Accountable Node waits for every policy validator's registration (with no time limit, logging every 30 seconds), then approves each one.
5. The Accountable Node parks the unsigned approval of its application. Each validator script checks it and signs it; at the threshold, with the approval sender's signature among them, the Accountable Node's coordinator submits it.
6. The approval sets the Accountable Node ACTIVE and writes the completion record. Each script then verifies the result in its own stored state and prints it: the Accountable Node's script the status of the Accountable Node and of every policy validator, a validator's script its own status and the Accountable Node's, and both the block count and the tip hash. A status that is not ACTIVE ends the script with an error.
7. Both scripts end on their own: a validator's script once its node holds the last block, the Accountable Node's script once the validators have acknowledged it. All terminals must show the same block count and tip hash. The nodes are then started as normal nodes (devnet: `npm run dev:creator`, `npm run dev:validator1`, `npm run dev:validator2`).

## What gets created, step by step (the Accountable Node's script)

1. **Wait for a validator** - no block is produced without a validator's attestation, so the script waits until a bootstrap policy validator is reachable.
2. **The system contracts** - the governance, Accountable Node and validator contracts, each deployed by the Accountable Node with a `BOOTSTRAP_DEPLOY`.
3. **Initialization** - each contract's `initialize`, once, signed by the Accountable Node.
4. **The governance rules** - `governance_rules.json` of the contract inputs, published through the governance contract.
5. **The mint rules** - `mint_rules.json` of the contract inputs, published through the governance contract.
6. **The Accountable Node's application** - `acnode_application.json` of the contract inputs, registered from the Accountable Node's identity address with no deposit.
7. **The validators** - each policy validator registers itself; the Accountable Node then approves each one, which sets it ACTIVE.
8. **The approval request** - the unsigned `approveApplication`, sent from the approval sender's address, parked in the Accountable Node's coordinator for the validators' signatures.
9. **The completion** - the validators' signatures; the approval sets the Accountable Node ACTIVE, lists it and writes the completion record.
10. **A summary** - the contract addresses, the validators' and the Accountable Node's status and the bootstrap state. Keep this output; it documents the founding state of the chain.

Each step waits for its own state change. The bootstrap consists of 10 + 2 × (number of validators) transactions: three deployments, three initializations, two rule publications, the application, one registration and one approval per validator, and the approval of the Accountable Node. A block holds the transactions that were waiting when it was produced, so transactions that arrive together, for example two validators registering at the same moment, share a block. The bootstrap therefore produces at most 10 + 2 × (number of validators) blocks, 14 with the devnet's two validators, and fewer when transactions share a block. The block count is not a check of the result on its own: the nodes agree when they report the same block count and the same tip hash.

To run only the first N steps of the Accountable Node's script, for example to test a partial bootstrap: `npm run bootstrap -- --fnindex 6`.

## Deposits

No participant locks a deposit during the bootstrap. Deposits are built from rewards:

- The Accountable Node starts with a deposit of 0 SBRIT and the target the governance rules publish (`accountableNode.depositRequirement.baseAmount`: 10,000 SBRIT in the protocol).
- Each validator starts with a deposit of 0 SBRIT and the target `validator.minimumDepositSBRIT` (1,000 SBRIT in the protocol).
- While a deposit is below its target, 95% of each reward is locked into it and 5% is paid out; once the target is reached, rewards are paid out in full.

## Minting after the bootstrap

The Accountable Node's mint scheduler issues one mint transaction per slot counted from the genesis timestamp, following the mint rules published from the policy's `mint_rules.json`. A mint is signed by an ACTIVE Accountable Node, so mints start once the bootstrap completes; a slot that passed before is not caught up. Scheduled mints are fee-free. The rate is constant: each ACTIVE Accountable Node receives 10% of the amount scheduled for the slot, each ACTIVE validator 5% or an equal part of the remainder when that is less, and what is not allocated is not minted. While a deposit is below its target, 95% of each reward is locked into it and 5% is paid out; after that the reward is paid out in full. Issuance ends 100,000 hours after the genesis timestamp.

The mint rules of `devnet-1` are devnet values, not the protocol schedule: a slot of 2 minutes with 1,000 SBRIT scheduled, so with one Accountable Node and two validators each slot mints 200 SBRIT (100 and 50 + 50). `testnet-1` and `mainnet-1` hold the protocol values: a slot of one hour with 100 SBRIT scheduled. The deposit targets are the protocol's on every network: 10,000 SBRIT (Accountable Node) and 1,000 SBRIT (validator).

Until the first mint, the Accountable Node has no spendable SBRIT, so it cannot pay the fee of an ordinary transaction: after the bootstrap, a validator approval, a rule publication or an identity attestation waits for the first reward, of which 5% is paid out.

## Verifying the result

After the bootstrap, start the nodes and read the status route of the Accountable Node and of each validator, for example `curl http://127.0.0.1:8080/api/v1/status`:

- `height` - the number of blocks the node holds
- `tip` - the hash of its latest block

The nodes agree when every node reports the same height and the same tip.
