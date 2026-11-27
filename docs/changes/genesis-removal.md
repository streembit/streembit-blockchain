# Removal of the genesis block

**Status:** a plan, agreed in discussion on 2026-11-27. Nothing is built. It is to be done before the
replication work (`docs/deployment/an-failover.md`), because it removes a special case that the replication
would otherwise have to carry.

## Why

The genesis block was designed to create the first SBRIT. It no longer does: genesis creates no SBRIT, deploys
no contract and allocates nothing (`node/src/core/genesis/Genesis.ts:197-200`). What is left is one
transaction that copies the bootstrap policy from the node's config into the chain state, and the genesis
timestamp.

For that small job the code keeps a block that is not really a block. It has a placeholder creator, a
placeholder signature and a placeholder attestation, so every rule a block must meet needs an exemption for
it:

| Where | Special handling today |
|---|---|
| `node/src/core/block/Block.ts` | A test "is this the genesis block" and a second validation function for it (`:149`, `:287-292`, `:346-425`) |
| `node/src/consensus/engine/Engine.ts` | Four exemptions by block number: the creator and attester check, the signature and state hash check, the pass, the per-block records (`:131`, `:173`, `:251`, `:315`) |
| `node/src/core/genesis/Genesis.ts` | Its own function that writes a block to the store, next to the engine's (`:143-195`) |
| `node/src/consensus/engine/BlockPass.ts` | The ordinary pass refuses a genesis transaction (`:128-131`) |
| `node/src/consensus/validators/ValidatorService.ts` | The fee address is skipped for the placeholder attestation (`:84`) |
| `streembit-bc-types` | Placeholder constants and two extra block types (`src/block.ts:56-70`, `src/transaction.ts:28-32`) |
| `streembit-bc-mirror` | No creator signature check for block 1 (`src/sync/verify.ts:43`) |

A search finds 45 places in 11 files of the node that test for the genesis block or the first height.

The chain is not live and nobody uses it, so the change affects nobody.

## What changes

1. **There is no genesis block and no genesis transaction.** Block 1 is the first bootstrap block, the
   deployment of the first system contract. It is signed by the Accountable Node, attested by a policy
   validator, checked by the state hash and written by the engine, like every other block.
2. **The policy comes from a published file.** The file holds what the genesis block recorded: the bootstrap
   policy and the genesis timestamp. It is published in the package `streembit-blockchain-registry`. This is
   how Ethereum starts a chain: from a genesis file, not from an executed block.
3. **Every node writes the file's content into its own state**, once, when it opens a store that has no
   policy yet. The checks that read the policy and the timestamp from the state stay as they are.

## Why every node writes it itself

The policy must be in the state before block 1, on the node that creates it and on every node that replays
it. Block 1 is checked against it:

- who may create a block while the bootstrap is open (`node/src/common/services/registry.ts:307-311`);
- who may attest it (`ValidatorService.ts:106-110`);
- which validators are candidates for a set (`ValidatorService.ts:49-60`);
- whether a bootstrap transaction is allowed at all (`core/transaction/validators/BootstrapTxValidator.ts:44-47`).

The genesis timestamp is needed from the first transaction on: a transaction dated before it is refused
(`core/transaction/validators/TxValidator.ts:163-170`), a block dated before it is refused
(`Engine.ts:146-154`), and the mint slots are counted from it (`core/mint/util.ts:69-79`).

A node cannot take the policy from the Accountable Node. The policy says who the Accountable Node is, and
that is the one thing a validator must know by itself. So each node reads the published file independently.
Three kinds of node start with an empty store and never run a bootstrap script: a validator that joins
later, a validator whose store was wiped after a halt (`Engine.ts:199-204`), and a standby or replacement
machine. Each must be able to replay from block 1, so the write cannot be a step of the bootstrap scripts.

## The write

One function, called at one place: `openNodeStorage` in `node/src/app/bootstrap.ts` (`:138-153`), after the
store is opened and before the registry service is initialised. The Accountable Node's bootstrap script, the
validators' bootstrap script and the ordinary node start all go through it
(`scripts/bootstrap/bootstrap.ts:182`, `scripts/bootstrap/validator-bootstrap.ts:131`,
`node/src/app/bootstrap.ts:266`).

1. It loads the policy file the config names, checks it (see "How the node loads the file") and computes
   its hash.
2. It reads `bootstrap/policy` from the store (`NSkey.bootstrapPolicy()`, `streembit-bc-types`
   `src/namespaces.ts:50`, `:125`).
3. **Nothing there:** it writes the policy and the genesis timestamp in one batch and logs one line with the
   network and the hash of the policy.
4. **A policy is there:** it writes nothing. It compares the stored policy with the file's and refuses to
   start if they differ.

A running node therefore never writes the policy again. The key is never removed: the end of the bootstrap
adds `bootstrap/completed` and leaves `bootstrap/policy` in place.

## What stays special

Two rules, each in one place:

- **The parent of the first block is a fixed value** (`GENESIS_PARENT_HASH`). The engine already treats an
  empty chain this way on the receiving side (`Engine.ts:127`).
- **A store without a policy is given one from the published file**, as described above.

## What `streembit-blockchain-registry` must have

Today the repository holds a README, a licence and the Open Call documents. It has no `package.json`.

It stays a pure store of published files. It becomes an npm package only so that `npm install` puts the
files on every node's disk. It has **no code, no functions, no types and no dependencies**. Two reasons:

- It is a document store, and should not carry logic that the node owns.
- It must sit below every other package. If it depended on the SDK or the types, the first time one of
  them needed a published value there would be a circular dependency.

**The published files**

One file per published policy, with its version in its name, for example `policies/testnet-1.json` and
`policies/mainnet-1.json`. A published file is never changed; a new chain or a corrected policy is a new
file with a new version, in a new version of the package. Each file holds:

| Field | Content |
|---|---|
| `name` | The file's own name with its version, for example `mainnet-1`. The node checks it against the name in its config. |
| `network` | The network name, as in the node config |
| `chainId` | The chain id of that network |
| `genesisTimestamp` | The start time of the chain, in milliseconds. Today it is the moment the genesis block is created (`Genesis.ts:50`); it becomes a fixed value of the file, the same for every node. The devnet file carries one fixed timestamp too, which never changes. |
| `policy` | The bootstrap policy: the Accountable Node (`nodeId`, `publicKey`), the validators (`validatorId`, `publicKey`), `approvalThreshold`, `approvalSender` |

The registration instructions already say that the genesis policy is published for every admitted validator
(`open-calls/genesis-registration-instructions.md`, validator step 6). The package is that place.

**What else it holds**

- A `package.json` that names the package and its version and lists the policy files. The node pins the
  exact version, so its lock file pins the files with npm's integrity hash.
- The hash of each published policy as plain text, in the README or next to the file. An operator can
  compare it with the line the node logs when it writes the policy.
- The README states that the nodes of a published network must use the registry's file.

## How the node loads the file

All logic is in the node, where it exists today: the validation of a policy
(`node/src/common/services/config.ts:338-361`), its canonical bytes (`bootstrapPolicyBytes`,
`node/src/core/utils/genesis_helper.ts:30-37`) and the comparison of two policies (`matchesConfiguredPolicy`,
`genesis_helper.ts:39-46`). Every node runs the same node software, so every node computes the same bytes and
the same hash from the same file. The type of the file is in `streembit-bc-types`; only the node uses it.

The node's config names the policy to use. One loader in the node reads the file and checks three things
before anything is written:

1. **Where the file comes from.** On the networks `testnet` and `mainnet` the config gives the name of a
   policy, and the node looks for it inside the installed registry package only. A path to a local file is
   refused on these networks. Only `devnet` may name a local file.
2. **That it is the file that was named.** The `name` inside the file equals the name in the config.
3. **That it belongs to this network.** The `network` and the `chainId` inside the file equal the node's
   own.

Then it validates the policy with the existing rules, plus a positive genesis timestamp.

**One path, two sources.** A local network cannot be in the published package: a developer's devnet uses
test keys, an Accountable Node applicant must run a test network of its own
(`genesis-registration-instructions.md`, Accountable Node step 2), and the tests build their own policies.
These are all `devnet` networks and name a local file of the same format. The loader and its checks are the
same for both sources.

For this to be one path, the `bootstrap` section of the node config goes. The config holds the name of the
policy, or on `devnet` the path of the file.

A file edited by hand inside the installed package is not handled. Such a node writes another policy into
its state and fails at block 1.

## Changes in the node

Paths are in `node/src` unless stated.

| File | Change |
|---|---|
| `core/genesis/Genesis.ts` | Removed: `CreateGenesis`, the genesis transaction, the genesis block and its own store write. What the CLI shows of the policy and the timestamp is read from the state. |
| `core/utils/genesis_helper.ts` | The loader of the policy file with its three checks, and the write function. `bootstrapPolicyBytes` stays; `matchesConfiguredPolicy` compares the stored policy with the loaded file. The builders of the genesis block records go (`:57-123`). `readBootstrapPolicy`, `readBootstrapCompletion` and `BOOTSTRAP_METHODS` stay. |
| `app/bootstrap.ts` | `openNodeStorage` calls the write function. |
| `core/block/Block.ts` | `isGenesisBlock`, `createGenesisBlock` and `validateGenesisBlock` are removed; `validateBlock` has one path. |
| `consensus/engine/Engine.ts` | The four exemptions by block number and `applyGenesisBlock` are removed. |
| `consensus/engine/StateBuilder.ts` | `addGenesisMetadata` is removed. |
| `consensus/engine/BlockPass.ts` | The genesis entry of the processor table and the refusal of a genesis transaction are removed. |
| `consensus/engine/GenesisAllocStateBuilder.ts`, `core/transaction/validators/GenesisTxValidator.ts` | Removed. |
| `core/transaction/Transaction.ts` | The genesis entries of its three tables are removed (`:63`, `:75`, `:93`). |
| `consensus/engine/InstantEngine.ts` | `processSet` stops with "the chain has no genesis block" when there is no tip (`:83-86`). On an empty chain it uses the fixed parent. |
| `consensus/validators/ValidatorNode.ts` | The validator compares its tip with the parent the set names (`:89`, `:161`). On an empty chain its tip is the fixed parent. |
| `consensus/validators/ValidatorService.ts` | `attesterFeeAddress` no longer tests for the placeholder attestation (`:84`). |
| `common/services/config.ts` | The `bootstrap` section goes; a field names the policy, or on `devnet` the path of its file. The validation rules of the section (`:338-361`) stay and are applied to the loaded file. `GetBootstrapPolicy` returns the loaded policy. The `genesis` section (`timestamp`, `allocations`, `:120-123`) goes: it is a leftover that no code reads. |
| `core/transaction/txcreators/BootstrapDeployTxCreator.ts` | It reads the policy through `GetBootstrapPolicy` (`:41`), which returns the loaded policy; no change in this file. |
| `common/services/registry.ts` | `isGenesisProcessed` (`:396`) goes with the `genesis/processed` flag. |
| `scripts/bootstrap/bootstrap.ts` | The call of `CreateGenesis` goes (`:184-187`). The policy is in the state when `openNodeStorage` returns. `GetBootstrapPolicy` (`:536`) returns the loaded policy. |
| `scripts/bootstrap/validator-bootstrap.ts` | No change: `GetBootstrapPolicy` (`:281`) returns the loaded policy. |
| `cli/src/commands/genesis.ts` | `create-genesis` is removed. `display-genesis` shows the policy, its hash and the genesis timestamp from the state. |
| `node/config/devnet-*.json` | The three `bootstrap` sections become one policy file that the three configs name. |
| `package.json` | The dependency `streembit-blockchain-registry`, pinned by exact version. |

**Store keys.** `bootstrap/policy` and the genesis timestamp key stay. `genesis/processed`,
`genesis/block` and the reference copies under `genesis/config/` (chain id, transactions) are no longer
written; the last two are read only by the CLI's genesis summary today.

## Changes in the other repositories

| Repository | Change |
|---|---|
| `streembit-bc-types` | Removed: `TxType.GENESIS`, `GenesisPolicyTx`, `GENESIS_FROM`, `GENESIS_PUBKEY`, `GENESIS_SIGNATURE`, `GENESIS_TX_SIGNATURE`, `GENESIS_SALT` (`src/transaction.ts`); `GENESIS_CREATOR`, `GENESIS_ATTESTATION`, `GenesisBlockheader`, `GenesisBlock` (`src/block.ts`); the keys of `genesis/processed` and `genesis/block` (`src/namespaces.ts`). `GENESIS_PARENT_HASH` stays. The type of the policy file is added. `genesisAllocation` in `src/asset.ts:25-26` is a leftover of the coin-creating genesis and goes. |
| `streembit-blockchain-registry` | Becomes the file store described above, installable with npm. The registration instructions ask an applicant to report "the genesis block hash" (Accountable Node step 3); that becomes the hash of the policy and of the first block. |
| `streembit-bc-mirror` | `src/sync/verify.ts` checks the creator signature of every block, block 1 included (`:43`). |
| `streembit-bc-sdk`, `streembit-bc-cli`, `streembit-bc-events` | No change found: none of them refers to the genesis block or its constants. |

## The bootstrap after the change

1. The policy file of the network is published in the registry package, with the genesis timestamp. For a
   local network the operator writes the file.
2. The Accountable Node runs `npm run bootstrap`. The script deletes the database and opens the store; the
   node writes the policy and the timestamp. The script starts block production and waits for a validator.
3. Each validator runs `npm run bootstrap:validator` with an empty data directory. Opening the store writes
   the same policy and timestamp.
4. The Accountable Node deploys the first system contract. That is block 1.
5. The rest of the bootstrap is as today.

The bootstrap then consists of 10 + 2 × (number of validators) transactions and at most as many blocks, one
block fewer than today.

**One consequence of a published timestamp.** No transaction and no block may be dated before the genesis
timestamp. So the bootstrap of a network cannot start before the time its file states.

## Documents to correct

- `docs/specifications/streembit-sbrit-protocol-specification.md`: "Genesis timestamp: the time recorded in
  the genesis block" (line 33), "the genesis block and the system blocks that follow it" (lines 35 and 437),
  and the section "The genesis block" (line 723), which says genesis is block number 1. The code will make
  these false.
- `scripts/bootstrap/README.md`: the policy section, the launch order, the block count and `display-genesis`.
- `offline_docs/bootstrap/README.md`, `offline_docs/bootstrap/IMPLEMENTATION.md`,
  `offline_docs/CONSOLE_USAGE.md`, `README.md`.
- `docs/deployment/an-failover.md`: Part 1 names the genesis write path as a case of its own; that goes.

## Tests

Twelve test files and the test setup refer to genesis: `tests/setup/testEnv.ts` and, under `tests/unit/node`,
`api/rest/multisig.test.ts`, `consensus/engine/BlockPass.test.ts`, `consensus/engine/StateDiff.test.ts`,
`consensus/validators/Validator.test.ts`, `coordinator/pendingstore.test.ts`, `core/block/Block.test.ts`,
`core/genesis/Genesis.test.ts`, `core/mint/util.test.ts`, `core/transaction/MultisigSubmission.test.ts`,
`core/transaction/Transaction.test.ts`, `smart-contracts/bootstrapContracts.test.ts`. Each is to be read and
adjusted in the implementation plan; they are not read yet.

## Order of work

1. `streembit-bc-types`: the type of the policy file. The removals come last, when nothing uses them.
2. `streembit-blockchain-registry`: the `package.json` and the folder of policy files. It can be published
   before any policy exists.
3. The node: the loader and the write, with a local policy file for the devnet, then the removal of the genesis block, transaction and exemptions.
4. The mirror: the one line.
5. `streembit-bc-types`: the removals. The documents.

Each step is its own plan and approval.

## Open points

- **The protocol specification** describes a genesis block. Whether it is changed to describe the published
  policy, and in what words, is the user's decision.
- **Not read in full:** `consensus/validators/Validator.ts`, `consensus/validators/ValidatorProviders.ts`,
  the first 60 lines of `Block.ts`, `core/transaction/txcreators/BootstrapDeployTxCreator.ts`,
  `coordinator/pendingstore.ts`, the mirror's `src/db` files, and the tests. They are named above from
  searches and partial reads, and are to be read before the implementation plans.
