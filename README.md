# Streembit Blockchain Node

## What this repository is for

Streembit is a blockchain with the native asset SBRIT. This repository is the node: the program that runs the network. It receives signed transactions, checks them, builds blocks, runs the smart contracts and keeps the state of the chain. Every machine that takes part in the network runs this same program.

The network has two kinds of participant. An Accountable Node is an identified business that produces the blocks. Validators are admitted participants that check each set of transactions and sign that it is valid before it goes into a block. The role a machine plays is set in its configuration file.

You need this repository if you want to run a validator or an Accountable Node, study or audit how the chain works, or develop the node and its contracts. To send SBRIT or build an application you do not need it: use the command line wallet `streembit-bc-cli` or the library `streembit-bc-sdk`.

## Overview

The reference node of the Streembit blockchain and its native asset SBRIT. In Streembit an identified Accountable Node produces the blocks, and admitted validators attest the sets of transactions the blocks are built from. The protocol is defined in [docs/specifications/streembit-sbrit-protocol-specification.md](docs/specifications/streembit-sbrit-protocol-specification.md).

The same program runs every role. The `identity.role` in the config file decides whether a node is the Accountable Node (`creator`) or a `validator`.

License: MIT, see [LICENSE](LICENSE).

## Requirements

- Node.js 26 or later

## Developers: devnet from source

The repository ships a three-node devnet in `node/config/`:

| Config | Role | Public API | Data directory |
|---|---|---|---|
| `devnet-node1.json` | creator | `0.0.0.0:8080` | `./data/devnet/node1` |
| `devnet-validator1.json` | validator | `127.0.0.1:8084` | `./data/devnet/validator1` |
| `devnet-validator2.json` | validator | `127.0.0.1:8081` | `./data/devnet/validator2` |

1. Install and build. The build is required even for development: contract code is loaded from `dist/node/smart-contracts/`.
   ```
   npm install
   npx tsc
   ```
2. Create `.env` from `.env.example`. Keep `CONSENSUS_MODE=instant` and `CONFIG_PATH=./node/config/devnet-node1.json`.
3. Provide the private keys. `.env.example` holds placeholders only, so generate one key pair per key variable (`PRIVKEY_NODE_001`, `PRIVKEY_VALIDATOR_0001`, `PRIVKEY_VALIDATOR_0002`):
   ```
   npx tsx scripts/foundation/generate-keys.ts
   ```
   To check a key string, `npx tsx scripts/foundation/generate-keys.ts --parse <public key string or secret string>` prints each of its fields with offset, size and value.
   Put each private key in `.env`. In all three config files, replace the matching public key everywhere it appears: `identity`, `creators`, `validators` and `peers`, and in the policy file `node/config/devnet-policy.json`. The three devnet configs use the published policy `devnet-1` (`policyMode` `registry`), which holds the devnet's own public keys; with your own keys, set `policyMode` to `local` and `policyFile` to `node/config/devnet-policy.json` in all three.
4. Create the chain, with no node running and one terminal per node. Each script starts its own node and does its side of the bootstrap with its own key only. See [scripts/bootstrap/README.md](scripts/bootstrap/README.md) for each step.
   - The Accountable Node, with `CONFIG_PATH` from `.env`. It deletes its own data directory, writes the bootstrap policy into its store and waits for a validator:
     ```
     npm run bootstrap
     ```
   - Each validator, with `CONFIG_PATH` set in that terminal to its config (`./node/config/devnet-validator1.json`, `./node/config/devnet-validator2.json`; a value set in the terminal takes precedence over `.env`) and an empty data directory, so delete the validator data directories of an earlier chain first:
     ```
     npm run bootstrap:validator
     ```
   The Accountable Node deploys the contracts, publishes the rules and registers its application; the validators register and sign its approval. Each script then prints the final state (the ACTIVE participants, the block count and the tip hash) and ends on its own; all three terminals must show the same block count and tip hash.
5. Start the nodes, one terminal each:
   ```
   npm run dev:creator
   npm run dev:validator1
   npm run dev:validator2
   ```
   Each script starts one node with its devnet config; `npx tsx ./index.ts --config <file>` starts a node with any other config.

## Operators: running the node on a server

The node is built from source on the server, on Debian 13 with Node 26.

1. Clone the repository, then install, build and test:
   ```
   git clone https://github.com/streembit/streembit-blockchain.git /opt/streembit-node
   cd /opt/streembit-node
   npm install --no-audit --no-fund
   npm run build
   npm test
   ```
2. Write the node config (see [Configuration](#configuration)). `network`, `chainId` and the policy file (`policyMode`, `policyFile`) must be those of the network you join. `identity` is your own node, with the public key registered for it on chain. `peers` lists the nodes you exchange requests with.
3. Create `/opt/streembit-node/.env` with `NODE_ENV=production`, `CONSENSUS_MODE=instant` and your private key under the variable named in `identity.privkeyEnv`. Make it readable by the service user only.
4. Open `rest.publicPort` to your peers and the public.
5. Run it under systemd. The working directory matters: `.env`, a relative `dataDir` and `logs/` resolve against it.
   ```ini
   [Unit]
   Description=Streembit node
   After=network-online.target

   [Service]
   User=streembit
   WorkingDirectory=/opt/streembit-node
   ExecStart=/usr/bin/node dist/index.js --config /etc/streembit/node.json
   Restart=on-failure

   [Install]
   WantedBy=multi-user.target
   ```

The config file and the environment variables are read once, at start. A change to either takes effect when the node is restarted (`systemctl restart <unit>`). The one exception is the `peers` section of the config file, which a running node reads again on the operator command `reload-peers` (see the operator commands below).

## Logging

The node logs with [Pino](https://getpino.io). Every line is one JSON object, for example:

```json
{"level":30,"time":"2026-10-22T11:23:18.280Z","host":"validator-01","bindAddress":"0.0.0.0","port":8080,"msg":"[ExternalServer] P2P server listening"}
```

- `level` is numeric: trace 10, debug 20, info 30, warn 40, error 50.
- `host` is the machine hostname, so the lines of several nodes can be filtered per node in Better Stack (for example `host:validator-01`).
- Lines go to stdout (so `journalctl -u <unit>` shows them), to the log files under `logs/` in the working directory (or `LOG_DIR`), and to Better Stack when `BETTERSTACK_INGEST_URL` and `BETTERSTACK_SOURCE_TOKEN` are set. Writing runs in a worker thread and never blocks the node.
- Log files rotate by size with [pino-roll](https://github.com/mcollina/pino-roll): the active file is `streembit_bc_log.<n>.log`, a new file starts when it reaches `logMaxFileSize` (default 50 MB), and only the newest `logMaxFileCount` rotated files (default 20) are kept. Both fields are in the config file and need a restart.
- The level comes from `LOGLEVEL`, or `info` when `NODE_ENV=production` and `debug` otherwise; the config file's `logLevel` overrides it.
- Field names containing pass, secret, token, priv or seed are logged as `***` at any depth.

## Configuration

The node reads one JSON file. Command line flags: `--config <file>`, `--data-dir <dir>`, `--network <devnet|testnet|mainnet>`, `--rest-host <addr>`. Any other flag is an error.

| Field | Meaning |
|---|---|
| `network`, `chainId` | Network name (`mainnet`, `testnet` or `devnet`) and the chain of that network. The chain ids of each network are fixed in `streembit-bc-types` (mainnet 1; testnet 2 and 3; devnet 4 and 5); `chainId` may be left out and is then the first of the network. Any other chain id is refused at start. The protocol version is not configured: it follows from the network. |
| `dataDir` | LevelDB directory. Precedence: `--data-dir`, `STREEMBIT_DATA_DIR`, `dataDir`, `./data/<network>/blockchain`. |
| `identity` | This node: `nodeId`, `role` (`creator` or `validator`), `publicKey` (the public key string, which begins with `P` and carries its signature scheme) and `privkeyEnv`, the environment variable that holds the private key. For a creator or validator, the node checks at start that the key pair matches and that the key's signature scheme is one the network accepts. |
| `rest.host`, `rest.publicPort` | Bind address (default `0.0.0.0`; `--rest-host` and `STREEMBIT_REST_HOST` override it) and port of the public and peer API. |
| `rest.corsOrigins` | Browser origins allowed on the public API, such as `https://app.example.org`. Default none. |
| `peers` | Nodes this node exchanges requests with: `nodeId`, `name`, `roles`, `baseUrl`, `publicKey`. |
| `policyMode` | Where the node takes its policy file from: `registry`, the installed `streembit-blockchain-registry` package, or `local`, a file on disk. `local` is allowed on `devnet` only. |
| `policyFile` | The policy file of the network, identical on every node: the bootstrap policy (the Accountable Node, the genesis validators, the approval threshold and the approval sender) and the genesis timestamp. In `registry` mode the name of a published policy, for example `devnet-1`; in `local` mode the path of the file, for example `node/config/devnet-policy.json`. A node writes its content into a store that has no policy yet. |
| `sets` | The set values: `setSize` (transactions per set), `setWaitMs` (wait for more transactions before a set is cut), `setTimeoutMs` and `setTxBudgetMs` (the set deadline: the base plus the budget per transaction), `poolLimit` (waiting transactions before new ones are refused) and `verifyWorkers` (worker threads for the signature checks). |
| `consensus.minValidators` | Below this number of available validators an outage is logged at error; reported in the status. It never stops block production. |
| `commandSocket` | Optional: the path of the operator command socket, such as `/run/streembit/node.sock`. Its folder must exist and belong to the node's user. Without it the node takes no operator commands. See "Operator commands". |
| `lookup` | Optional, Accountable Node only: the lookup worker of the external payment contract (`workerUrl`, `pollMs`, `resyncEvery`). |
| `logLevel` | Optional: `error`, `warn`, `info`, `debug` or `trace`. Overrides `LOGLEVEL`. |
| `logMaxFileSize`, `logMaxFileCount` | Optional log rotation: file size with a `k`, `m` or `g` unit (default `50m`) and rotated files kept (default 20). |

`p2p`, `creators`, `validators`, `identity.deposit` and the other `consensus` fields appear in the devnet files but the node does not read them. The consensus engine comes from `CONSENSUS_MODE`. Deposits and the validator and Accountable Node registries are on chain.

**Peer rules.** Peer requests are signed. A node accepts a request only from a node in its own `peers` list, using that entry's `publicKey` and `roles` (`creator`, `validator` or `mirror`). Otherwise it answers 401 with reason `ERR_UNKNOWN_NODE` (or 403 `ERR_FORBIDDEN_ROLE`). Responses are signed and verified the same way, so two nodes that talk must list each other. A node's own entry in its `peers` list is ignored. A validator node must list at least one other peer with the `creator` role and a `baseUrl`, or the config is rejected.

## Operator commands

A running node takes commands from its operator on a local socket: a socket file on Linux, a named pipe on Windows. `commandSocket` in the node's config sets the path; without it the node takes no commands. No port is opened and no signature is needed: only the node's own user can connect to the socket.

The operator sends one command per call, on the node's machine, as the node's user, from the node's folder. `CONFIG_PATH` names the node's config. The script reads only `commandSocket` from it, with no key and no database, sends the command, prints the node's answer as JSON and exits with 0 when the node carried out the command, 1 otherwise.

On a server (Debian 13), where the node runs as the user `streembit` with the config `/etc/streembit/node.json`:

```
sudo -u streembit CONFIG_PATH=/etc/streembit/node.json npm run -s node:cmd -- status
```

On the development PC, each devnet config has its own socket:

```
CONFIG_PATH=node/config/devnet-node1.json npm run -s node:cmd -- status
```

| Command | Node | What it does |
|---|---|---|
| `status` | Every node | The node's own view: node id and role, `status` (`active` or `standby` on a machine of the Accountable Node, `null` on a validator), and what `GET /api/v1/status` reports. |
| `read-config` | Every node | The config the node has loaded, in the layout of the config file, with every public key as its public key string. The data directory, the chain id, the REST host and its origins are the values resolved at start; the peers are those of the last `reload-peers`. It differs from the file when the file changed since. |
| `reload-peers` | Every node | Reads the `peers` section of the config file again, with the checks of the start, and answers the node ids `added`, `changed` (address, key, roles or name) and `removed`. The new values hold from the node's next request to a peer: no restart, and a peer that did not change keeps its send queue. Nothing else of the config is read again. A section that fails a check is refused with the reason and the running peers stay. On an Accountable Node with a cluster, run it on every machine. |
| `set-active` | Accountable Node | Makes this machine the active machine. It first catches up with the other machines of its cluster: it asks each for its height and pulls the blocks it lacks. Then it accepts transactions, produces blocks, and starts the validator service, the mint scheduler and the lookup client. When it cannot reach the height another machine reported, the command is refused with the reason and the machine stays standby. A machine that does not answer within 1 second is left out. |
| `set-standby` | Accountable Node | Makes this machine a standby machine: its write routes answer 503, it writes no block of its own and receives the active machine's blocks. |

A machine of the Accountable Node whose config has a `cluster` section starts standby and becomes active by `set-active`. A machine without a `cluster` section becomes active by itself at the end of its start. `set-active` does not check whether another machine of the cluster is active: the operator makes the active machine standby first, then the other one active.

### The lease of the active machine (etcd)

With an `etcd` section in the config, next to the `cluster` section, the machines decide by themselves which one is active: the one that holds a lease in etcd.

```
"etcd": {
  "hosts": ["http://127.0.0.1:2379", "http://10.0.0.2:2379", "http://10.0.0.3:2379"],
  "leaseSeconds": 6
}
```

`hosts` lists the client address of every etcd member, the same list on every machine. `leaseSeconds` is the lease time, 6 when left out, 3 at least.

- Every machine starts standby and campaigns for the lease. The machine that holds it first catches up with the other machines of its cluster, as `set-active` does, and then becomes active. A machine that is off or cut from the network does not answer and is left out after 1 second, which is what it adds to a takeover.
- A machine that holds the lease but cannot catch up gives the lease up and campaigns again after 5 seconds, so another machine can win it.
- The active machine renews the lease and, every third of the lease time, asks etcd who holds it. When no answer has named it for two thirds of the lease time, it becomes standby by itself; etcd frees the lease after the whole lease time, and the next machine in line takes over. A machine cut off from the etcd majority therefore stops producing before another one starts.
- When etcd has no majority, no machine is active: the write routes answer 503 until it is back.
- A machine that stops in order (SIGINT, SIGTERM) gives the lease up, and another machine takes over at once.
- The same rule is asked every time the active machine is about to accept a transaction or write a block: a machine that was frozen for longer than two thirds of the lease time writes no block when it runs again.
- `set-standby` on the active machine first finishes the set in work, so the last block is written and sent as the active machine's; then the machine becomes standby and gives the lease up. The next machine in line takes over, and this one campaigns again after 5 seconds. This is the planned switch. A machine that stops in order does the same before it gives the lease up. `set-active` is refused: the lease decides, and the operator cannot choose which standby machine wins.

Without an `etcd` section nothing of this applies and the operator's commands decide, as described above.

The devnet's cluster configs (`node/config/devnet-cluster-a.json`, `-b.json`, `-c.json`) have an `etcd` section. Their three etcd members run in Docker:

```
docker compose -f scripts/devnet/etcd/docker-compose.yml up -d
```

On Windows, used for development only, the node listens on a named pipe whose name is derived from the same config value.

## Environment variables

Loaded from `.env` in the working directory at start.

| Variable | Use |
|---|---|
| `CONSENSUS_MODE` | Required by the node: `instant`. |
| `PRIVKEY_*` | Private keys (64 hex characters), named by `identity.privkeyEnv`. |
| `NODE_ENV` | `production` gives `info` logging. Otherwise the default is `debug`. |
| `LOGLEVEL`, `LOG_DIR` | Log level and log directory (default `./logs`). |
| `BETTERSTACK_INGEST_URL`, `BETTERSTACK_SOURCE_TOKEN` | Better Stack source; logs are shipped when both are set. |
| `STREEMBIT_CONFIG`, `STREEMBIT_NETWORK`, `STREEMBIT_DATA_DIR`, `STREEMBIT_REST_HOST` | Defaults for `--config`, `--network`, `--data-dir` and `--rest-host`. |
| `CONFIG_PATH` | Config file for `npm run bootstrap` and `npm run bootstrap:validator`. |

## APIs

All on `rest.publicPort`. A node serves the routes of its role only; a route of the other role does not exist on it (404). When the Accountable Node runs on several machines, only the active machine accepts a transaction, a faucet request or a multisig record: on the others these routes answer 503 with "The node is not accepting requests at the moment; send the request again".

| Routes | Served by | Access |
|---|---|---|
| `GET /api/v1/status` | Every node | Public. Chain id, version, network, height and tip; on the Accountable Node also the validators' availability, on a validator its contact with the Accountable Node and, while it cannot apply the Accountable Node's next block, that block's height, hash and the reason (`stalled`); the validator attests no set until the block is applied. |
| `GET /api/v1/active` | Accountable Node | Public. 200 with `{ "active": true }` on the active machine of the Accountable Node, 503 with `{ "active": false }` on a machine that is not active. For the proxy in front of the machines, which sends client requests to the machine that answers 200. |
| `POST /api/v1/transactions` | Accountable Node | Public. The submit route takes a signed TRANSFER, CONTRACT_CALL or BOOTSTRAP_CALL, authorised by its own signature. Body `{ "transaction": <transaction>, "detached": { "publicKeys": { "<address>": <public key> }, "signatures": { "<signature hash>": [<signature>] } } }`: the transaction's signature envelopes name each signer by address and each signature by its hash, and `detached` carries exactly the public keys and signatures they name; a submission with one missing or one more is refused. The node serves no chain reads: accounts, transactions and contracts are read from the read mirror (`streembit-bc-mirror`). The status carries the chain id, version, network, height and tip hash. On the active machine of the Accountable Node it also carries `validators`: the number of network validators, the configured minimum, the ids of the unavailable and excluded ones, the stalled validators, those that report a block they cannot apply (`stalled`, with the block's height, hash and the reason), and every validator's state (`available`, `unavailable`, `excluded`, `stalled`). A validator that cannot be reached for a set is unavailable at once; an available one is probed on `/p2p/latest` after 5 seconds of silence, one that is out every 2 seconds. An uptime monitor can alert on the keyword `"unavailable":[],"disagreed":[],"stalled":[]` going missing. On a validator the status carries `creator`, the Accountable Node's reachability; an Accountable Node with a `lookup` section reports `lookup`. |
| `POST /api/v1/faucet` | Accountable Node | Public, test networks only. Body `{ "address": "<user address>" }`. The Accountable Node of `devnet` or `testnet` sends 0.5 test SBRIT from its own address to an address that holds less than 0.5, so that a new participant can pay the fee of its first transactions; the answer carries `txid`, `status` and `amount`. On `mainnet` every call is rejected with 403, and a validator rejects it with 403 as well. The request is not signed. It is refused with 400 when the address already holds 0.5 SBRIT or more, or when the node's address holds less than 0.5 SBRIT plus the fee. |
| `POST /p2p/latest` | Every node | Signed; peers with role `creator`, `validator` or `mirror`. |
| `POST /p2p/blocks`, `/p2p/statediffs` | Accountable Node | Signed; peers with role `creator`, `validator` or `mirror`. |
| `POST /p2p/stream/publish` | Every node | Signed; peers with role `creator`. |
| `POST /p2p/set` | Validator | Signed; peers with role `creator`. |
| `POST /api/v1/multisig`; `GET /api/v1/multisig?signer=<publicKey>`, `/api/v1/multisig/:id`; `POST /api/v1/multisig/:id/signatures`, `/api/v1/multisig/:id/submit` | Accountable Node | Public. Collects the signatures of a multisig contract call, such as a key change of the Accountable Node, for `streembit-cli` and the wallets. A request is parked only with its sender's own signature; every uploaded signature is checked against the record's signers; the last one submits the transaction. A transaction carries at most 3 signatures in Phase 1. |
| `POST /multisig/list`, `/multisig/signature` | Accountable Node | Signed; peers with role `creator` or `validator`. Collects the validators' signatures for the Accountable Node's approval during the bootstrap; refused once the bootstrap is complete. |

**Key change of the Accountable Node.** The parameters are `{ "nodeId": ..., "publicKey": ... }`, where `publicKey` is the public key string of the key to add or remove (it begins with `P`). Send a key change (`addKey`, `removeKey`) from a registered key that the node does not use, not from the node's identity key. The node sends transactions from the identity key's address on its own, and each one moves the sequence, which makes an open request stale. The first `addKey`, when the identity key is the only registered key, is the one exception.
**Key change of a validator.** A validator adds or removes a registered key with `addKey` or `removeKey` on the validator contract, with the parameters `{ "validatorId": ..., "publicKey": ... }`, where `publicKey` is the public key string of the key (it begins with `P`). The request is sent from the address of a registered key of the validator and signed by that key, and an ACTIVE Accountable Node co-signs it: two signatures in all. The last registered key cannot be removed. When the removed key's address is the validator's deposit owner, the deposit owner moves to the address of the first remaining key. The mint reward address is not changed.

## Development

```
npm test              # unit tests (node --test with tsx)
npm run type-check    # tsc --noEmit
```

| Path | Content |
|---|---|
| `index.ts` | Entry point: starts the node |
| `node/src/` | Node: consensus, core types, storage, REST API, services |
| `node/smart-contracts/` | Governance, Accountable Node, validator and external payment contracts |
| `node/config/` | Devnet configs |
| `scripts/bootstrap/` | Chain bootstrap (contract deployments and registrations) |
| `tests/unit/` | Unit tests |

Signing, hashing, addresses, the wallet file and transaction building live in `streembit-bc-sdk`. Shared types and protocol constants live in `streembit-bc-types`.

## Signature schemes and the network version

Every signature in a block names its signature scheme, so anyone can see which scheme signed a transaction, an
attestation or a block. Every network is at protocol version 1, and the only scheme version 1 accepts is
`ed25519+ml-dsa-65`: an Ed25519 signature and a post-quantum ML-DSA-65 signature together.

The protocol version says which signature schemes are accepted. The tables are protocol constants in
`streembit-bc-types`: `NETWORK_VERSION` gives the version of each network and `CHAIN_SCHEMES` the schemes of each
version. `streembit-bc-sdk` applies them: a key of any other scheme signs nothing, and a signature of any other
scheme does not verify. A transaction is judged by the version it carries and a block by the version in its
header. The node names no scheme and no version in its own code or config; it registers its network with the SDK
when it reads its config.

Not built yet: the block height from which each version holds. The node accepts one version, the one of its
network.

## Further documentation

- [Protocol specification](docs/specifications/streembit-sbrit-protocol-specification.md)
- [Chain bootstrap](scripts/bootstrap/README.md)
