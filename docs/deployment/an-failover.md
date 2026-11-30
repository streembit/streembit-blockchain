# Replication and Accountable Node failover

Part 1 describes how the data of the active Accountable Node machine is replicated to the standby machines
of the Accountable Node. Part 2 describes how one of three machines of the Accountable Node becomes the active one, with etcd. How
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
- **The batch log is for the machines of the Accountable Node only.** A standby machine does not check and
  does not run anything; it receives what the active machine wrote.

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

**Who serves.** The machines of the Accountable Node answer each other's pulls, which Part 2 needs. Nobody
else is served.

**Who may receive.** The other machines of the Accountable Node. Access control is outside this document;
it is handled by Tailscale, the firewall, NGINX and config values.

## What a standby machine does with an entry

A standby machine applies an entry in one store write. It writes every key of the block's batch under its
own name, so the account balances, sequences, contract cells, the block and the chain metadata are in its
store exactly as on the active machine. In the same write it stores the entry under `batch/<height>`. It
interprets nothing. The producing services (validator service, transaction pool and batcher, mint
scheduler, lookup client) do not run on a standby machine; they start from the store when the machine
becomes active.

**A new machine of the Accountable Node** pulls from height 1 and ends up with everything. No copy of a
store is needed.


## Source files, Part 1

To be developed. 

---

# Part 2: Active and standby

A machine is **active** while it holds the etcd leader key, and **standby** otherwise. Without failover
configured the node is always active and behaves as today.

The services that produce blocks (validator service, transaction pool and batcher, the engine as the
consumer of sets, mint scheduler, lookup client) are started once in `app/bootstrap.ts` today. They move
into a module of their own with start and stop. The code that holds the leader key calls start when the
machine becomes active and stop when it is no longer active: direct, awaited calls, not events.

A standby machine receives and applies batch entries, as Part 1 describes.

---

# Part 3: Which machine is active, with etcd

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
producing, and nothing stops the old machine from continuing. So the solution must guarantee two things: at most
one machine produces at any time, and a block that was answered "included" survives the loss of one machine.

## The solution

One Accountable Node runs on **three machines** in different data centres, with the same node id and the
same key. One machine is **active** and produces; the other two are **standby** and receive its entries as
Part 1 describes. Each machine also runs one member of a three-member **etcd** cluster.

The replication is **semi-synchronous**: the active machine writes the block, ships the entry, and confirms
the block only after one standby machine has it. Part 3 adds to the replication of Part 1 that one wait and
the term in the entry.

- It is not asynchronous, because the validators could then hold a block that no standby machine has.
- It is not synchronous in the Raft sense, where an entry is applied to the state only after the majority
  confirmed it. That would need entries a machine holds but has not written, which this design does not
  have. With three machines the active machine and one standby machine are a majority in any case.

### The rules

 **Lease and term.** The active machine holds an etcd lease of a few seconds and renews it. Only the lease
   holder produces. The **term** of a lease is the etcd revision at which its key was created, so it grows
   with every change of holder. A lease belongs to one run of the node process: a machine that restarts
   never continues an earlier lease.

 **When the active machine writes.** It writes the block, ships the entry to both standby machines, and
   waits for one of them to confirm. Only then does it push the block to the validators and answer the
   submit request.

 **When a standby machine writes.** When an entry arrives that follows its tip, it applies it at once, as
   Part 1 describes. It keeps no entry aside.

 **What a standby machine answers.** It confirms an entry it has applied. It refuses an entry whose term is
   lower than the highest term it has seen. An entry further ahead makes it pull.

 **Takeover.** When the leader key expires, etcd gives it to one standby machine. Before it produces, that
   machine pulls from the other machines until it has their highest entry. It needs the answer of at least
   one other machine; without it, it produces nothing. Then it becomes active as Part 2 describes.

### What follows from the rules

- A block reaches the validators only after it is written on the active machine and applied on a standby
  machine, so the loss of any one machine loses no block the validators hold.
- The new active machine always gets the chain's tip: a confirmed block is on at least one of the other two
  machines, so it has the block itself or pulls it.
- A machine that was frozen and still believes it is active gets its entry refused for its lower term, so
  its block never reaches the validators.
- A machine can end up with one written block the chain lacks: it wrote the block and then failed, or was
  refused, before a standby machine confirmed it. It rebuilds its store by pulling from height 1.
- A standby machine's store is a copy of the active machine's writes. It runs no transaction.
- One machine may fail, any of the three, and production continues under the same rules.
- With two machines down, or two etcd members down, production stops until one returns.


### Planned hand-over

The active machine stops cutting sets, finishes the set in work, waits for the acknowledgement of its last
block, and gives up the lease. 

### The first start, and a machine that joins later (once bootstrap completed)

**The first start.** One machine holds the chain, with a batch entry for every block from block 1. The
other two have empty stores.

1. All three machines are started with the `failover` config section.
2. A machine with an empty store never asks to become active. So the machine that holds the chain becomes
   active, and the other two pull every entry from height 1.
3. Block production starts when one of the two has caught up and can confirm entries.

**A machine that joins or is replaced later** does the same as the two in step 2: it pulls from height 1,
or from its own height if it kept its store. No store is copied by hand. Its etcd member is added to the
cluster by the server administration.

The devnet and the tests run without the `failover` section. Nothing changes for them.


### New dependency

`etcd3`, the etcd client for Node.js (version 1.1.2, MIT, `github.com/microsoft/etcd3`), pinned by exact
version and used in `LeaseService.ts` only. It has had no release since July 2023.

---

