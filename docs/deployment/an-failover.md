# Replication and Accountable Node failover

Part 1 describes how the data of the active Accountable Node machine is replicated to other systems. Part 2
describes how one of three machines of the Accountable Node becomes the active one, with etcd. How
validators, the mirror and wallets find the active machine is a separate document.

**Status:** the direction is settled; nothing here is built or tested yet. Part 2 is a protocol that is safe
to rely on only after an independent review of its rules and of "Faults and their outcome", and after tests
that produce each fault. "Open items" lists what is not verified.

---

# Part 1: Replication

## The objective

Replication here means what it means for a database: ship what was written, and let each receiver apply it.

- **Validators are not part of it.** A validator has to check, so it receives each block, runs it and
  compares the state hash (`consensus/engine/Engine.ts:256`, `:311-313`). That stays as it is.
- **Everyone else receives the data.** A standby machine of the Accountable Node, a mirror, and later a
  block explorer or another reader do not check and do not run anything. They receive what the active
  machine wrote.
- **The replication is generic.** There is one unit, one way to send it and one way to ask for it. The
  node has nothing that is specific to one kind of receiver. Receivers differ only in what they do with
  the unit.

Nothing changes in how the node handles blocks and transactions. At the moment of the write the node has
everything; that is what is replicated.

## The unit: the batch of a block

The node writes each block to its store as one batch (`Engine.ts:336`). The batch holds everything the
block changed (`Engine.ts:305-331`):

| In the batch | Keys |
|---|---|
| The state writes of the block's transactions and the fee credit | `acct/…`, `sc/…`, `code/…`, `validator/…`, `acnode/…`, `governance/…` and the other state namespaces |
| The block and its index record | `blk/<hash>`, `bidx/<hash>` |
| The block number index, the tip and the block count | `bcnt/<height>`, `meta/tiphash`, `meta/blockcount` |
| The transaction index | `tx/<txid>` |
| The published marker | `pub/<hash>` |
| The state diff | `statediff/<height>` |

This batch, complete and unchanged, is the unit of replication. A receiver derives nothing: no entry of it
is rebuilt on the receiving side.

The genesis block is written the same way, as one batch (`core/genesis/Genesis.ts:143-183`), and is
replicated like every other block.

## The new namespace: `batch/<height>`

The store keeps only the latest value of a state key. Nothing records which block wrote a key or what its
value was then. By block number it can give back the block (`bcnt/<height>` to `blk/<hash>`), its index
record and its state diff (`statediff/<height>`), and nothing else. So a receiver that is behind cannot be
given the writes of the blocks it missed.

The new namespace closes that gap. It is the log of the replication.

| | |
|---|---|
| Prefix | `batch/` |
| Key | `batch/<height>`, built by `NSkey.blockBatch(height)` |
| Defined in | `streembit-bc-types`, `src/namespaces.ts`, next to `statediff/` (`:33`, `:189`) |
| Value | The batch entry of that block: its height, its block hash, its parent hash, and every key and value of the block's batch in the order written; a deleted key is listed with no value |
| Written | In the same store batch as the block, so the block and its entry exist together or not at all |
| Kept | From block 1, for ever |
| Written by | The machines of the Accountable Node: the active machine when it writes a block, a standby machine when it applies an entry |

Three properties:

- **The entry does not contain itself.** It lists the keys and values of the block's batch; the node then
  stores the entry under `batch/<height>` in that same write.
- **It is not chain state.** It sits beside the state as the block data and the state diff do. The state
  hash is computed before the per-block records are added (`Engine.ts:310`), so the entry does not change
  it, and the validators' check is unaffected.
- **Each value is stored twice:** once as the live value and once in the entry of the block that wrote it.
  That is the price of a log from block 1.

The height is the position in the log, as a sequential id column is in a database table.

## The path

The same entry travels in two ways. Both are needed: the push keeps a receiver as close to the active
machine as possible, and the pull is what catches up.

| | Push | Pull |
|---|---|---|
| Who starts it | The active machine, when it has written a block | The receiver |
| What is sent | The entry of that block | The entries from a height on, up to a count |
| When | At once after the write | At the receiver's start, on its timer, and at once when a push shows a gap |
| Route | `/p2p/stream/batch` on the receiver | `/p2p/batches` on the active machine |

A pushed entry is tried once. A push that fails is not repeated; the receiver's pull recovers it. This is
how the node treats a failed send today (`api/rest/service/PeerMesh.ts:278-297`).

**One rule applies an entry, whether it was pushed or pulled:**

- Its height is the receiver's height plus one and its parent is the receiver's tip: it is applied.
- Its height is one the receiver already has, with the same block hash: it is a duplicate and is
  acknowledged.
- Its height is further ahead: the receiver has a gap and pulls.

So real time and catch-up are the same logic on the receiver. A receiver that is 10,000 blocks behind and
one at the tip run the same function on the same kind of entry.

**Who serves.** For now only the active machine pushes entries and answers pulls from mirrors and other
readers. A standby machine holds the complete log, so it can serve readers later, as a standby database
serves read requests; that is not part of this document. The machines of the Accountable Node answer each
other's pulls, which Part 2 needs.

**Who may receive.** Registered peers only. Access control is outside this document; it is handled by
Tailscale, the firewall, NGINX and config values.

## What a receiver does with an entry

| Receiver | What it does |
|---|---|
| Standby machine | Writes the keys and values to its store as they are, and stores the entry under `batch/<height>`. It interprets nothing. A change in the node software changes what is in a batch and does not touch this code. |
| Mirror | Stores the keys and values, and maps them to its PostgreSQL tables. For the history per address it reads the state diff from the entry, since that is the one place that says which transaction caused which change. The mapping is the mirror's own code. |
| Explorer and other readers, later | Their own mapping of the same entry. |

**A new receiver** pulls from height 1 and ends up with everything. No copy of a store is needed, for a
mirror or for a machine of the Accountable Node.

## What it replaces

The mirror has a path of its own today. It goes:

- the state diff as an optional field of the block envelope, sent to mirror peers only
  (`PeerMesh.ts:196-201`; `streembit-bc-types` `src/p2p.ts:21`);
- the route `/p2p/statediffs` (`api/rest/routes/p2p/statediffs.ts`);
- the mirror's catch-up, which pulls blocks and state diffs as two lists and joins them
  (`streembit-bc-mirror/src/sync/syncer.ts:171-182`).

The state diff itself stays. It is one key of the batch and reaches the mirror inside the entry.

The validators' path is unchanged: the block envelope, the route `/p2p/stream/publish`, the catch-up
through `/p2p/blocks`, and the replay.

## Source files, Part 1

To be developed. Node paths are in `node/src`.

| File | Change |
|---|---|
| `streembit-bc-types` `src/namespaces.ts` | The prefix `batch/` and `NSkey.blockBatch(height)`. |
| `streembit-bc-types` `src/p2p.ts` | The wire types: the batch entry, and the request and answer of the pull. The envelope's `stateDiff` field and `StateDiffRangeResponse` are removed. |
| `consensus/engine/Engine.ts` | `finishBlock` adds the entry as its last record, built from the batch the view holds at that point (`:315-331`). On a machine of the Accountable Node only; a validator writes no entry. |
| `core/genesis/Genesis.ts` | The same for block 1 (`:163-176`). |
| `api/rest/service/PeerMesh.ts` | `broadcastBlock` sends the block envelope to validators as today and the entry to every other receiver, in place of the mirror branch (`:186-201`). The entry is read from what was just written, not put together again. The pull request is added next to `requestRange`. |
| `api/rest/routes/p2p/batches.ts` | New, in place of `statediffs.ts`, built like `blocks.ts`: answers a range of entries read from `batch/<height>`. |
| `api/rest/routes/p2p/index.ts` | Registers `/p2p/batches` and, on a standby machine, `/p2p/stream/batch`. The body limit of the push route is sized for an entry, which is larger than a block (`:28`). |
| `consensus/replication/ReplicationService.ts` | New. The one rule that applies an entry on a standby machine: the three cases above, the write of the keys and values, and the entry under `batch/<height>`. |
| `net/http/HttpBlockTransport.ts` | Its catch-up loop (ask for the tip, fetch ranges, apply in order, gap handler, timer; `:122-193`) is used on a standby machine too. There it fetches entries and applies them through `ReplicationService`, where a validator fetches blocks and replays them. |
| `streembit-bc-mirror` | `src/api/publish.ts` receives an entry on `/p2p/stream/batch`; `src/sync/syncer.ts` pulls entries; the apply step stores the keys and maps them, reading the block and the state diff from the entry. The check of the block and the one-writer rule stay. |

---

# Part 2: Which machine is active, with etcd

## The problem

The Accountable Node is the only block producer, and today it runs on one machine. When that machine fails,
the chain stands still until an operator acts. A second machine must therefore take over by itself.

Automatic takeover has one danger: two machines producing at the same time. Nothing in the chain protects
against it:

- A block needs the attestation of one validator, and a validator attests any set whose parent is its own
  tip (`consensus/validators/ValidatorNode.ts:155-173`). Two machines on the same tip each get a valid
  attestation for a different block at the same height.
- A node that already holds a block at a height refuses another one there and keeps its own
  (`PeerMesh.ts:425-435`). A written block is final.

A second weakness exists already with one machine: the node answers "included" to the wallet once the block
is written on its own disk. If the machine is lost at that moment, the block exists nowhere else.

Replication alone solves neither. A perfectly replicated standby machine does not know when to start
producing, and nothing stops the old machine from continuing. So Part 2 must guarantee two things: at most
one machine produces at any time, and a block that was answered "included" survives the loss of one machine.

## The solution

One Accountable Node runs on **three machines** in different data centres, with the same node id and the
same key. One machine is **active** and produces; the other two are **standby** and receive its entries as
Part 1 describes. Each machine also runs one member of a three-member **etcd** cluster.

Part 2 adds one thing to the replication of Part 1, for the standby machines only: the active machine sends
the entry *before* it writes the block, and waits for one answer. It is the same entry on the same route,
at an earlier moment and with the term added.

### The rules

1. **Lease and term.** The active machine holds an etcd lease of a few seconds and renews it. Only the lease
   holder produces. The **term** of a lease is the etcd revision at which its key was created, so it grows
   with every change of holder. A lease belongs to one run of the node process: a machine that restarts
   never continues an earlier lease. It asks again, gets a new term, and takes over by rule 7.
2. **Held entry.** A standby machine that receives an entry before the active machine has written it checks
   that it follows its own tip, stores it aside with its term, and answers "received". It does not write
   it. A machine has at most one held entry, at the height after its own. A held entry is served to
   nobody; it leaves the machine only in the answer of rule 7.
3. **Acknowledged commit.** When a block is complete, the active machine sends its entry with its term to
   both standby machines. It writes the block only after one of them answered "received", only while its
   lease is valid, and only if it has learned of no higher term. Then it pushes the entry to the other
   receivers and the block to the validators, and answers the wallet, as today.
4. **One block per height in a term.** Once an entry has been sent, the active machine sends the same entry
   again until it is answered "received" or "refused", or until its lease ends or it learns of a higher
   term. It never builds another block for that height in the same term.
5. **When a standby machine writes.** It writes its held entry when it learns that another machine has
   written it: the next entry arrives and its parent is the held one, or a pull returns the entry of that
   height. It drops its held entry when a different one of a higher term arrives for that height, or when
   a pull returns another block there. So a machine writes only its own acknowledged block or a block
   another machine has written.
6. **What a standby machine answers.** It keeps the highest term it has seen.
   - An entry of a term older than that: "refused", with the term it knows.
   - An entry of a higher term: it adopts the term, then goes on.
   - The entry follows its tip, or it is its held entry again: rule 2, "received".
   - Anything else is no acknowledgement: it is behind and pulls, or it has restarted and has not yet read
     the term from etcd.
7. **Takeover.** When the lease runs out, etcd gives it to exactly one of the standby machines that ask for
   it. A machine that is behind does not ask. Before it produces, the new active machine must get an
   answer from at least one of the other two machines. That machine notes the new term and answers with
   its height and its held entry; for the machine that was active, the held entry is the one it sent and
   has not written. The new active machine pulls the written entries it lacks. If it or the answering
   machine then holds an entry for the next height, it commits that entry by rule 3 under the new term; of
   two different held entries, the one of the higher term. Without an answer it produces nothing.
8. **What the wallet is told.** "Included" is answered only after the active machine's own write. "Not
   included" is answered only for a block whose entry was never sent. For one that was sent and not
   written, nothing is answered: the wallet's wait ends as "pending" (the existing 202 answer), because a
   standby machine may hold the entry and the chain may still take it.

### What follows from the rules

- A block answered "included" is written on the active machine and held on a standby machine, so the loss
  of any one machine loses no such block.
- Every written block on every machine belongs to the chain. No machine can end up with a written block
  the chain lacks, so none ever has to be wiped because of a takeover.
- A held entry that the chain does not take is dropped. It was never answered "included" and never served.
- A standby machine's store is a copy of the active machine's writes. It runs no transaction, so it cannot
  disagree with the active machine about the result of a block.
- One machine may fail, any of the three, and production continues under the same rules.
- With two machines down, or two etcd members down, production stops until one returns. No machine ever
  decides by itself that it may continue.
- A machine that was suspended and wakes up after its lease has passed writes nothing of its own: its
  lease check fails, and the other machines refuse its term.
- The new active machine always learns of an acknowledged block: it is written or held on two of the three
  machines, so whichever of the other two it reaches, that machine has it or it has it itself.

### Normal operation

```mermaid
sequenceDiagram
    participant W as Wallet
    participant A as Machine A (active, term 5)
    participant V as Validator
    participant B as Machine B (standby)
    participant C as Machine C (standby)
    participant M as Mirror
    participant E as etcd

    A->>E: renew lease
    W->>A: signed transaction
    A->>V: set on parent 100
    V-->>A: attestation
    Note over A: block 101 complete, its batch ready, lease valid
    par to both standby machines
        A->>B: entry 101, term 5
        A->>C: entry 101, term 5
    end
    Note over B: follows its tip, holds entry 101
    B-->>A: received
    Note over A: lease valid, no higher term: write block 101 with batch/101
    A->>V: block 101
    A->>M: entry 101
    A-->>W: included
    C-->>A: received
    Note over B,C: write entry 101 when entry 102 arrives, or at the next pull
```

### Failure of the active machine

```mermaid
sequenceDiagram
    participant A as Machine A (was active, term 5)
    participant B as Machine B
    participant C as Machine C
    participant V as Validator
    participant E as etcd

    Note over A: fails or is suspended after sending entry 101
    E->>E: lease of term 5 runs out
    B->>E: take the lease
    E-->>B: granted, term 6
    B->>C: takeover, term 6
    C-->>B: term 6 noted, height 100, held entry 101 of term 5
    B->>C: entry 101, term 6
    C-->>B: received
    Note over B: writes block 101, starts the producing services
    B->>V: block 101, then produce block 102
    Note over A: wakes up with entry 101 sent and not written
    A->>C: entry 101, term 5
    C-->>A: refused, the term is 6
    Note over A: writes nothing, answers nothing, stops the producing services
    Note over A: becomes standby and pulls
```

### No answer from the standby machines

```mermaid
sequenceDiagram
    participant W as Wallet
    participant A as Machine A (active, term 5)
    participant B as Machine B (standby)
    participant C as Machine C (standby)

    A->>B: entry 101, term 5
    A->>C: entry 101, term 5
    Note over A: no answer within the wait limit
    A->>B: entry 101, term 5 (the same entry)
    A->>C: entry 101, term 5 (the same entry)
    Note over W: the wait of 2 seconds ends
    A-->>W: pending
    alt one machine answers "received" while the lease is valid
        Note over A: write block 101, continue
    else the lease ends first
        Note over A: writes nothing, stops the producing services, becomes standby
    end
```

### Planned hand-over

The active machine stops cutting sets, finishes the set in work, waits for the acknowledgement of its last
block, and gives up the lease. A standby machine takes it and follows rule 7.

### The first start, and a machine that joins later

The bootstrap (genesis block, contract deployment, the first calls) is run from the node's own prompt on
one machine, as described in `offline_docs/bootstrap/README.md`. That machine runs without the `failover`
config section and behaves as the node does today. Then:

1. The machine is stopped.
2. All three machines are started with the `failover` section; the other two have empty stores.
3. The two empty machines are behind, so they do not ask for the lease. The first machine takes it, and
   the other two pull every entry from height 1.
4. Production starts when one of them is at the tip and can answer "received".

A machine that joins or is replaced later does step 3 alone: it pulls from height 1, or from its own height
if it kept its store. No store is copied by hand. Adding its etcd member to the cluster is a step of the
server administration.

The devnet and the tests run without the `failover` section, and Part 2 changes nothing for them.

### What it costs per block

In series after the validator's attestation: one round trip between two data centres, and on the standby
machine one write of the held entry to its store. No transaction is run a second time. The message is the
whole batch of the block, which is larger than the block. The specification requires sub-second
confirmation, to be verified through testing. This cost is to be measured with three machines in three data
centres before the design is accepted.

## Faults and their outcome

A is the active machine of term 5, B and C are standby.

| Fault | Outcome |
|---|---|
| Entry to a standby machine is lost | A sends the same entry again (rule 4). |
| Entry arrives twice | It is the held entry already: "received" again. |
| Entry arrives late, after the standby machine noted term 6 | "Refused". A writes nothing and stops producing. |
| Entry arrives late at C, which has not heard of term 6 | C holds it and answers "received". C not knowing term 6 means A gave the takeover answer, so A has noted term 6 and writes nothing. C drops the entry when a pull returns another block at that height. |
| "Received" is lost | A sends again and gets "received" again. Until then the wallet is at "pending". |
| "Received" arrives after A's lease ended | A does not write. The entry is held on a standby machine; the new active machine commits it if it holds it or reaches a machine that does, otherwise it is dropped. The wallet got no "included". |
| "Refused" is lost | A sends again and is refused again, or its lease ends by its own clock. |
| Neither standby machine answers | A sends again until its lease ends. With both standby machines down etcd has one member of three, so the lease cannot be renewed. |
| Takeover call or its answer is lost | The new active machine asks again, and asks the other machine. It produces nothing until one answers. |
| Lease renewal is lost | A's own deadline passes, A stops producing. A block in work is not written. |
| A stops before sending the entry | The block exists nowhere. The wallet got no answer. |
| A stops after sending, before writing | A standby machine may hold the entry. The new active machine commits it if it learns of it; otherwise it is dropped. The wallet got no "included". |
| A stops after writing | The block is written on A and held on a standby machine. The new active machine holds it or reaches a machine that has it. |
| A restarts within the lease time | It does not continue its lease (rule 1). The entry it sent is lost on A and held on a standby machine. The next active machine, A or another, takes over by rule 7. |
| A is suspended and wakes up after its lease has passed | Its lease check fails, so it writes nothing. If it was suspended between that check and the write, it writes the block a standby machine holds and the new active machine has committed: the same block. |
| A standby machine stops after holding the entry, before answering | A gets "received" from the other standby machine, or sends again. The held entry is in the store and is read back at the restart. |
| A standby machine restarts | It reads the term from etcd before it acknowledges anything. |
| A standby machine is behind | No acknowledgement. It pulls until it is at the tip; until then it does not ask for the lease. |
| The chain is idle after block 101 | B and C hold entry 101 unwritten until their next pull returns it from A. |
| The new active machine stops during the takeover | Its lease runs out; etcd gives the next term to another machine. An entry it sent is held and treated as above. |
| Two machines hold different entries for the next height at a takeover | The one of the higher term is committed, the other is dropped. An acknowledged block is always the one of the higher term, because a later active machine could only build another block there without having learned of it, and rule 7 excludes that. |
| A standby machine's store is damaged without notice | Not noticed while it is standby, since it runs no block. It is noticed when it takes over: the validators' verdicts differ from its own and its sets fail. See "Open items". |
| The link between two machines fails | The active machine needs one of two standby machines, so one failed link changes nothing. A machine cut off from both others and from etcd loses its lease. |
| Two machines down | No lease can be held. Production stops until one returns. |

## Source files, Part 2

To be developed, on top of Part 1. Paths are in `node/src`.

**New**

| File | Task |
|---|---|
| `consensus/failover/LeaseService.ts` | The only file that uses the etcd client. Asks for the lease, renews it, and holds the term. Tells the rest of the node "lease won" and "lease lost". Keeps its own deadline on a monotonic clock, timed from the moment a renewal is sent, so the machine regards its lease as ended before etcd does. Watches the lease key so that a standby machine learns a new term. |
| `consensus/failover/FailoverService.ts` | The state of rules 2 and 5 to 7: the highest term seen, the held entry (stored aside, read back at start, written through `ReplicationService` or dropped), and the takeover procedure of the new active machine. |
| `api/rest/routes/p2p/takeover.ts` | The one new route of Part 2, `/p2p/takeover`, built like `latest.ts`. It notes the term and answers with the height and the held entry. |

**Changed**

| File | Change |
|---|---|
| `streembit-bc-types` | The batch entry gets an optional `term`. The takeover request and answer are added. The store key of the held entry is added to `NSkey`. |
| `common/services/config.ts` | An optional `failover` section: this machine's name, the names and addresses of the other two machines, the etcd endpoints, the lease time and the wait limit. Without the section the node runs as today. |
| `api/rest/service/PeerMesh.ts` | The other two machines enter the peer table under their machine names. An entry of the table gets its node id as a field, and the answer of a peer is verified against that field; today the table key is used (`:377`, `:483`, `:519`), and the node's own id is left out (`:113`). The queue worker hands the peer's answer back to the caller, which it drops today (`:268-297`). A new method sends an entry with its term to the own machines before the write and resolves on the first "received" or "refused", sending again after the wait limit. `requestTakeover` is added next to `requestLatest`. |
| `consensus/engine/Engine.ts` | In `CommitBlock`, between `finishBlock`, which now builds the entry, and `persist`, which writes it: send the entry through `PeerMesh`, wait for "received", then check the lease and the term and start the write as one step with no wait in between. `persist` and the rule that a written block is final stay as they are. |
| `consensus/engine/InstantEngine.ts` | The catch block of `processSet` answers "not included" for every failed commit today (`:128-133`). It answers by rule 8: nothing when the entry was sent and the block not written. |
| `app/bootstrap.ts` | The parts a creator starts once today (`:173-191`, `:227-230`, `:248-255`) move into two functions, start and stop of the producing services. With a `failover` section every machine starts as standby; start runs after the takeover of rule 7, stop on "lease lost". |
| `mempool/TransactionBatcher.ts` | Unchanged: `pause`, `idle` and `resume` exist (`:220-236`) and are called on stop and start. |
| `mempool/TransactionPool.ts` | On stop, each transaction waiting in the pool is answered "not included": it was in no block. `clear` answers nobody today (`:350`). |
| `consensus/validators/ValidatorService.ts`, `consensus/engine/MintEpochScheduler.ts`, `accountable_node/LookupClient.ts` | Unchanged: each has a start and a stop. The mint scheduler takes the last minted slot from the chain (`MintEpochScheduler.ts:123`), so a takeover neither skips nor repeats a slot. |
| `api/rest/auth/peer-auth.ts` | Unchanged. A request from another machine carries the node's own id, which the config's peer list holds with the creator role (`node/config/devnet-node1.json`). The signature proves the Accountable Node, not the machine: all three sign with one key. The machine name is a statement in the message. |
| `api/rest/routes/public/handlers.ts` | `handleSubmitTransaction` and `handleFaucet` on a standby machine refuse with an error that says this machine is not producing. `handleStatus` reports active or standby, the term and the held entry. |
| `api/rest/routes/multisig/` | The two peer routes and the five public ones (`routes/multisig/index.ts`) refuse on a standby machine in the same way: the requests are kept by the active machine alone. |

**New dependency**

`etcd3`, the etcd client for Node.js (version 1.1.2, MIT, `github.com/microsoft/etcd3`), pinned by exact
version and used in `LeaseService.ts` only. It has had no release since July 2023.

---

# Open items

- **The rules of Part 2 are not proven.** They are reasoned, not tested, and earlier versions of this
  document were wrong several times.
- **The storage cost of the log is not measured.** Each state value is stored twice, from block 1, for
  ever.
- **The size of an entry is not measured.** The batch of a contract deployment holds the code bytes; the
  body limit of the push route follows from that measurement.
- **The cost per block is not measured** against the sub-second requirement.
- **`etcd3` is not verified:** that it exposes the creation revision of the lease key, in which number type,
  and how it behaves on a lost lease. A test of this repository has to prove it.
- **The store's write is not forced to disk.** The batch is written with no sync option
  (`storage/databases/LevelDb.ts:191`), and the library's default was not checked.
- **A damaged store on a standby machine is not noticed while it is standby.** It runs no block, so nothing
  compares its state with the chain until it takes over.
- **An entry is protected in transit only.** The block inside it carries the Accountable Node's signature;
  the rest of the batch is covered by the signed request alone. That is enough while only machines of the
  Accountable Node serve entries. It is not enough once another system serves them.
- **Data that is not chain data is not replicated.** The pending multisig requests are in the same store
  (`coordinator/pendingstore.ts:258`) and are not part of any block's batch. They are lost at a takeover.
- **The genesis keys were not traced in full.** The genesis block is written as one batch
  (`Genesis.ts:181-183`); whether every `genesis/…` key is in that batch was not checked.
- **Not read:** in the node, `consensus/engine/BlockPass.ts` and `core/contract/ContractEngine.ts`; in the
  mirror, `src/db/apply.ts`, `src/sync/verify.ts` and `src/creator/peer-client.ts`. The mirror row of Part 1
  says what changes there, not how.
- **Read in full for this version:** in the node, `PeerMesh.ts`, `Engine.ts`, `InstantEngine.ts`,
  `StateBuilder.ts`, `storage/StateView.ts`, `storage/index.ts`, `HttpBlockTransport.ts`, `Synchronizer.ts`,
  `bootstrap.ts`, `peer-auth.ts`, `ValidatorNode.ts`, `ValidatorService.ts`, `TransactionPool.ts`,
  `TransactionBatcher.ts`, `engine-service.ts`, `external/index.ts` and the files of `routes/p2p`; in the
  mirror, `src/api/publish.ts` and `src/sync/syncer.ts`; in `streembit-bc-types`, the namespace, block and
  p2p definitions. **Read in part:** `Genesis.ts`, `Transaction.ts`, `MintEpochScheduler.ts`,
  `LookupClient.ts`, `ValidatorProviders.ts`, `config.ts`, the route lists of `routes/multisig` and
  `routes/public`.

# Not in this document

- How validators, the mirror and wallets find the active machine. A validator one block behind is covered:
  the active machine pushes its tip before a set (`PeerMesh.pushTipIfBehind`).
- Standby machines serving entries to mirrors and other readers.
- Access control for receivers.
- How a wallet resolves a "pending" answer and resends a transaction after a takeover.
- The etcd deployment, the lease time, the wait limit and the other settings: these belong to the server
  administration.
