
## Smart Contracts Famework

The smart contracts are js files saved in the `node/smart-contracts` folder and domain-specific subfolders eg. node\smart-contracts\genesis\treasury.js. Each smart contract is a module that exports a set of functions that can be invoked by the blockchain network. 
Typically, a smart contract module exports the following functions: transfer, query, and init. The transfer function is used to transfer assets between accounts, the query function is used to retrieve information from the blockchain, and the init function is used to initialize the smart contract.

The smart-contract system is built on an event-driven architecture that allows for modular and scalable development of blockchain applications. Smart contracts can emit events to an event bus, which can then be listened to by other components of the system for further processing.
The smart contracts are not allowed to import any external libraries or modules except tyhe built in Nodejs event module. They allowed to communicate with the outside world only through the event bus. This ensures that the smart contracts are isolated and can be executed in a secure environment.

The smart contract js files cannot expoert the application eventbus instance directly. Instead, they MUST emit events via the generic Nodejs event emitter interface. 
For example: 
```javascript
const EventEmitter = require('events');
const eventEmitter = new EventEmitter();
eventEmitter.once(`response.${requestId}`, responseHandler);
eventEmitter.emit('contract:storage.get', { requestId, key });

// Note, 'contract:storage.get' = CONTRACT_STORAGE_GET in the eventbus definition file.
```

The application eventbus instance will listen to all events emitted by the smart contract modules and will handle the event requests.

TODO: document here the smart-contract framework, explain the event driven architecture. List all events the smart-contracts are eligible to emit to the event bus.

### Smart Contract Event API

The following events can be emitted by the smart contracts to interact with the blockchain system. Onlye these and no other events are allowded to be emitted by the smart contracts.

'contract:storage.get': (request: { requestId: string; key: string }) => void;

'contract:crypto.verify': (request: { requestId: string; data: string; signature: string; publicKey: string }) => void;

'contract:crypto.hash': (request: { requestId: string; data: string | Buffer }) => void;

'contract:account.getBalance': (request: { requestId: string; address: string; asset: string }) => void;

'contract:math.decimal': (request: { requestId: string; value: string }) => void;

'contract:math.add': (request: { requestId: string; a: string; b: string }) => void;

'contract:math.subtract': (request: { requestId: string; a: string; b: string }) => void;

'contract:math.compare': (request: { requestId: string; a: string; b: string }) => void;

'contract:encoding.toJSON': (request: { requestId: string; data: any }) => void;

'contract:transaction.validateSignatures': (request: { requestId: string; transaction: Transaction }) => void;


### Transaction Validation

**transaction.validateSignatures(tx)** - Validates all signatures on a transaction using the standard transaction validator. Returns `{ valid: boolean, error?: string }`. This ensures signatures are verified using the same logic as the consensus layer, preventing inconsistencies.

Example:
```javascript
const validationResult = await transaction.validateSignatures(tx);
if (!validationResult.valid) {
    console.log(`Validation failed: ${validationResult.error}`);
    return false;
}
// All signatures are cryptographically valid
```

### Future Improvements (Phase 2) to use the Node.vm Module System

To expose the smart-contract model inside vm, keep the host in control while mirroring the existing contract ergonomics:

- Sandbox entry: load each contract with vm.SourceTextModule, create a dedicated context, and supply only vetted globals (e.g., console, deterministic timers). Link import { EventEmitter } from 'node:events'; through a synthetic
  module so the host decides exactly what class the sandbox receives.
  
- Wrapped emitter: back that import with a ContractEventEmitter wrapper. Its emit validates the event name against the Smart Contract Event API allowlist before forwarding to EventBus.emit(EVENTS.CONTRACT_�). When it forwards, it
  extracts the requestId, registers a temporary listener on the host bus�s response.<requestId> channel, and relays payloads back into the sandbox emitter. Any attempt to emit or subscribe to a forbidden topic throws immediately,
  preserving the �controlled set of events� requirement.

- Response flow: because the EventBus already resolves every allowed event into a structured response.<requestId> message (node/src/eventbus/index.ts:448-567), the relay layer can stay thin�one listener per in-flight request,
  removed as soon as it fires�to avoid cross-contract leakage and keep deterministic lifetimes.

- Lifecycle management: instantiate a fresh context (or at least a fresh emitter instance) per contract invocation, clean up bridged listeners after completion, and keep host-only references to the underlying EventBus so the sandbox
  never touches it directly. This mirrors the current filesystem execution semantics but adds runtime isolation.

With this wiring, contracts running under vm keep the exact EventEmitter ergonomics promised in the README, yet the host retains full control over what crosses the boundary. Next step: prototype the wrapper/relay module and exercise it against a sample contract using the existing EventBus handlers

