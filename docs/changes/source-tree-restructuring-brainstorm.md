# Source tree restructuring: brainstorming notes

> **THIS IS NOT A SPECIFICATION.**
>
> This file is the product of a brainstorming session. It records ideas for
> discussion. Nothing in it is decided, reviewed or tested.
>
> - Do **not** implement from this file as it stands.
> - Any change it suggests needs its own careful planning first: an issue, a
>   design that is checked against the code at that time, and tests.
> - The file names, folder names, splits and the order of work are proposals
>   and may be wrong or out of date.
> - Where this file and the code or the protocol specification disagree, the
>   code and the specification are right.

| | |
|---|---|
| Status | Brainstorming notes, not a specification |
| Date | 2026-12-11 |
| Based on | branch `pre-release`, commit `e9b7697` (96 files under `node/src`) |
| Depth of reading | The engine, cluster, block transport and peer mesh files were read in full. The other files were read by their header comments and exports only, so the function-level splits below are by name and have not been checked line by line. |

---

## 1. Why this came up

The node carries two flows with different guarantees through the same classes.

| | Transactional integrity (consensus) | Data integrity (replication) |
|---|---|---|
| Between | The Accountable Node and the validators | The machines of one Accountable Node |
| Unit | A set, then a block | A batch entry |
| Receiver | Verifies and replays | Trusts and applies verbatim |
| Owns | Sets, attestation, block building, validator sync | Lease, shipping, standby apply, catch-up, takeover |

Where the two are tangled today:

- `PeerMesh` (under `api`) decides who receives what: batch entries for standby
  machines, state diffs for mirrors, plain blocks for validators.
- `HttpBlockTransport` does three jobs: publishing blocks, validator catch-up,
  and the cluster catch-up that gates a takeover.
- `EngineActiveCreator` builds the batch entry, which is a replication artefact.
- `EngineStandbyCreator` sits in `consensus/engine` but performs no consensus.
- `cluster.ts` (the lease) is in `common/services`.
- The commit sequence (write, ship, publish, answer the wallet) is spread across
  `Engine.persist`, `Synchronizer` and `PeerMesh.broadcastBlock`.

## 2. Ideas for the layout

```
node/src/
  app/           composition root: wiring and handler registration
  api/           wallet, multisig and operator interfaces
  transport/     server, peer auth, wire formats, p2p routes, peer mesh
  chain/         what every node does with a block: classify, lock, commit
  consensus/     engine/  state/  validators/  sync/  mint/
  replication/   lease/  log/  shipper, standby applier, cluster catch-up
  mirror/        state-diff feed
  storage/  mempool/  core/  common/  coordinator/  accountable_node/
```

Notes on the proposal:

- **Replication as a sibling of storage, not inside it.** Validators, mirrors and
  the in-memory test database use the same store with no replication.
- **`chain/` as a neutral module.** `EngineStandbyCreator` extends `Engine`.
  Without a neutral home for the shared block checks and the commit, replication
  would have to import consensus.
- **Node status stays in `common`.** `EngineActiveCreator`, the API routes and
  the operator commands all call `requireActive`. If it lived in replication,
  consensus would import replication.

### Dependency rules proposed

- Consensus and replication never import each other.
- Both depend on storage, chain and transport.
- Transport imports neither. It carries payloads and decides nothing.

### Routes and hand-over proposed

- Routes stay in transport as thin adapters: verify the peer signature, parse,
  check the shape, hand over, map the answer to a status code.
- Notifications ("a block was finalised", "the status changed") stay events.
- Requests that need exactly one handler and an awaited answer ("apply this
  block", "attest this set", "catch up") go through a typed handler registry
  that each module registers with at start, or through one wrapper around the
  emitter that enforces one handler, a promise and a timeout.

## 3. File-by-file mapping (proposal)

### 3.1 Files that would stay where they are (54)

| Folder | Files |
|---|---|
| `core/` | all 22 |
| `storage/` | all 6 |
| `mempool/` | both |
| `api/command/` | all 5 |
| `consensus/validators/` | all 5 |
| `consensus/engine/` | `EngineValidator.ts`, `BlockPass.ts` |
| `common/` | `services/config.ts`, `services/decimal.ts`, `services/filesrvc.ts`, `services/nodeevents.ts`, `services/registry.ts`, `services/verifypool.ts`, `services/verifyworker.ts`, `types/nodeTypes.ts`, `util/hashing.ts`, `util/logger.ts`, `errors/index.ts` |
| others | `app/appstart.ts`, `coordinator/pendingstore.ts`, `accountable_node/LookupClient.ts` |

### 3.2 Pure moves (30)

| From | To |
|---|---|
| `api/rest/auth/peer-auth.ts` | `transport/auth/` |
| `api/rest/external/NodeServer.ts` | `transport/server/` |
| `api/rest/external/AccountableNodeServer.ts` | `transport/server/` |
| `api/rest/external/ValidatorServer.ts` | `transport/server/` |
| `api/rest/external/index.ts` | `transport/server/` |
| `api/rest/index.ts` | `transport/index.ts` |
| `api/rest/messages/p2p.ts` | `transport/wire/` |
| `api/rest/utils/canonical-json.ts` | `transport/wire/` |
| `api/rest/utils/error-answer.ts` | `transport/wire/` |
| `api/rest/routes/p2p/index.ts` | `transport/routes/` |
| `api/rest/routes/p2p/publish.ts` | `transport/routes/` |
| `api/rest/routes/p2p/set.ts` | `transport/routes/` |
| `api/rest/routes/p2p/latest.ts` | `transport/routes/` |
| `api/rest/routes/p2p/statediffs.ts` | `transport/routes/` |
| `api/rest/routes/public/handlers.ts` | `api/public/` |
| `api/rest/routes/public/index.ts` | `api/public/` |
| `api/rest/routes/active-only.ts` | `api/public/` |
| `api/rest/routes/node-state.ts` | `api/public/` |
| `api/rest/routes/multisig/handlers.ts` | `api/multisig/` |
| `api/rest/routes/multisig/index.ts` | `api/multisig/` |
| `api/rest/service/MultisigClient.ts` | `api/multisig/` |
| `consensus/engine/TransferStateBuilder.ts` | `consensus/state/` |
| `consensus/engine/MintStateBuilder.ts` | `consensus/state/` |
| `consensus/engine/ContractCallStateBuilder.ts` | `consensus/state/` |
| `consensus/engine/ContractDeployStateBuilder.ts` | `consensus/state/` |
| `consensus/engine/ContractUpgradeStateBuilder.ts` | `consensus/state/` |
| `consensus/engine/BatchOpHelper.ts` | `consensus/state/` |
| `consensus/engine/MintEpochScheduler.ts` | `consensus/mint/` |
| `consensus/engine/EngineStandbyCreator.ts` | `replication/StandbyApplier.ts` |

### 3.3 Files that would be split (9)

| File | Part | Would go to |
|---|---|---|
| `common/services/cluster.ts` | `NodeStatus`, `getNodeStatus`, `requireActive`, `NotActiveError`, `setStatus` | `common/services/nodestatus.ts` |
| | etcd campaign, `confirmLease`, `leaseStale`, `joinCluster`, `leaveCluster`, `makeActive`, `makeStandby` | `replication/lease/LeaseService.ts` |
| `api/rest/service/PeerMesh.ts` | peers, signing, send queues, `sendPublish`, `requestRange`, `requestLatest`, stats | `transport/PeerMesh.ts` |
| | `deliverInboundBlock` | `transport/inbound.ts` (handler registry) |
| | `broadcastBlock` to validators, `pushTipIfBehind` | `consensus/sync/BlockPublisher.ts` |
| | `broadcastBlock` to standby machines, `readBatchEntry`, `CLUSTER_ROLE` | `replication/Shipper.ts` |
| | `broadcastBlock` to mirrors, `readStateDiff` | `mirror/StateDiffFeed.ts` |
| `net/http/HttpBlockTransport.ts` | `publishBlock` | `consensus/sync/BlockPublisher.ts` |
| | `startConsuming`, `syncOnce`, `runRound` for creator peers, `noteCreatorPoll`, `creatorContact` | `consensus/sync/ValidatorCatchUp.ts` |
| | `catchUp`, `differingMachine`, `runRound` for cluster peers | `replication/ClusterCatchUp.ts` |
| `consensus/integration/Synchronizer.ts` | `startPublisher`, `onBlockFinalized` | `consensus/sync/BlockPublisher.ts` |
| | `startConsumer`, `stopConsumer` | the two catch-up modules; the file would go away |
| `consensus/engine/Engine.ts` | `ApplyInboundBlock`, `InboundBlockEnvelope` | `chain/InboundBlock.ts` |
| | `persist` | `chain/commit.ts` |
| | `finishBlock` | stays |
| | `BlockBatchEntry` type | `common/types/` |
| `consensus/engine/StateBuilder.ts` | `blockBatchEntry`, `addBlockBatch`, `blockBatchOps` | `replication/log/BatchLog.ts` |
| | everything else | `consensus/state/StateBuilder.ts` |
| `consensus/engine/EngineActiveCreator.ts` | the batch-entry lines in `CommitBlock` | a commit hook that replication registers |
| | everything else | stays |
| `consensus/engine/EngineService.ts` | `exclusive` | `chain/ApplyLock.ts` |
| | the standby branch of `receiveBlock` | `replication/StandbyApplier.ts` through the registry |
| | everything else | stays |
| `api/rest/routes/p2p/blocks.ts` | range read | `chain/BlockRange.ts` |
| | batch entry for cluster callers | `replication/log/BatchLog.ts` |
| | route adapter | `transport/routes/blocks.ts` |

The tests under `tests/unit/node/` mirror the source tree, so each test would
move with its file.

## 4. A possible order of work

Listed only to show that the moves can be separated from behaviour changes. The
order itself needs planning.

1. Pure moves, one folder per commit, the test suite passing after each.
2. Split `cluster.ts`.
3. Extract `chain/` from `Engine.ts` and `EngineService.ts`.
4. Split `HttpBlockTransport.ts` and `Synchronizer.ts`.
5. Split `PeerMesh.broadcastBlock` into three subscribers of the block-finalised
   event, registered in today's order (standby machines, validators, mirrors),
   so that behaviour does not change.
6. Move the batch-entry functions and add the commit hook.

The suggestion from the session was to move files first with no behaviour change
and add features afterwards, because the failover paths are not yet tested
against faults and a regression would otherwise be hard to locate.

## 5. What has not been checked

- The function-level splits were made from names and header comments for most
  files, not from a line-by-line reading.
- Import cycles that the splits may create or remove have not been traced.
- The effect on the published packages (`streembit-bc-types`,
  `streembit-bc-events`, `streembit-bc-sdk`) has not been looked at.
- Whether three subscribers of one event keep the exact send order of today's
  single `broadcastBlock` call has not been tested.
- The handler registry and the commit hook are sketches. Neither exists.
- Nothing here has been compiled or run.

## 6. Related open work

- Issue #6, "Decide which block is the latest: a block authority for the
  Accountable Node". Its component would live under `replication/` in this
  layout.
- `docs/deployment/an-failover.md`. It describes a semi-synchronous wait for a
  standby machine's confirmation. That wait is not in the code: it was dropped
  for the first version because production stalled when no standby answered.

---

> **Reminder: this file is brainstorming, not a specification.** Plan each
> change on its own before any of it is implemented.
