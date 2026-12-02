# Scripted Development Mode

Note: the node console, and with it the `testrunner` command described here, is not started by anything at present: `index.ts` starts the node only.

Automated testing framework for multi-node blockchain operations without manual CLI interaction.

## Overview

The scripted development mode allows you to:
- Execute CLI commands programmatically from TypeScript files
- Monitor blockchain events (blocks, transactions, attestations, etc.)
- Test multi-node communication and consensus
- Run automated integration tests

## Architecture

### Components

1. **executor.ts** (`cli/src/commands/executor.ts`)
   - Programmatic command execution engine
   - Executes CLI commands without REPL
   - Supports single commands or batch scripts

2. **Unified Test Script** (`scripts/dev-test.ts`)
   - Single script with multiple test methods
   - `runProducer()` - Creates transactions and monitors results
   - `runObserver()` - Monitors blockchain events and queries state
   - Event monitoring setup
   - Automated command sequences

3. **Configuration** (`node/config/*.json`)
   - Each node config specifies `testScript.methodName`
   - `devnet-node1.json` (the creator) has `"methodName": "produce"`
   - `devnet-validator1.json` and `devnet-validator2.json` have `"methodName": "observe"`

4. **Bootstrap Integration** (`node/src/app/bootstrap.ts`)
   - Detects `SCRIPTED_DEV_MODE` environment variable
   - Reads test method from config file
   - Executes appropriate test method on startup
   - Runs scripts after system initialization (2s delay)

## Usage

### Terminal 1: Start the creator (Producer)

```bash
npm run dev:creator
```

The creator config has:
```json
"testScript": {
  "methodName": "produce"
}
```

### Terminals 2 and 3: Start the validators (Observers)

```bash
npm run dev:validator1
npm run dev:validator2
```

Both validator configs have:
```json
"testScript": {
  "methodName": "observe"
}
```

Then type `testrunner --identity --to <address>` at the creator's CLI prompt and `testrunner --address <creator identity address> --to <address>` at each validator's; see `scripts/testrunner/README.md` for the options.

### Without Scripts (Normal Mode)

```bash
npx ts-node ./index.ts --config node/config/devnet-node1.json
```

## Configuration

Add `testScript` section to your node config file:

```json
{
  "version": 1,
  "network": "devnet",
  "chainId": 1337,
  ...
  "testScript": {
    "methodName": "produce"
  }
}
```

Supported methods:
- `"produce"` - Creates transactions, contract calls, monitors results
- `"observe"` - Monitors blockchain events, queries state

## Environment Variables

Add to your `.env` file or set inline:

```bash
# Enable scripted mode
SCRIPTED_DEV_MODE=1
```

**Note:** The test method is determined from the `testScript.methodName` field in the config file.

## Creating Custom Test Methods

### Adding New Test Methods

To add a new test method to `scripts/dev-test.ts`:

```typescript
/**
 * Custom test method - Description of what it does
 */
async function runCustomMethod(nodeInstance: string) {
    logger.info(`[${nodeInstance}-SCRIPT] Executing CUSTOM test commands`);

    const commands = [
        'status',
        'getbalance SomeAddress123',
        // Add more commands...
    ];

    await executeScript(commands, {
        logCommands: true,
        stopOnError: false,
        delayMs: 1000
    });
}
```

Then update the main `runScript()` function:

```typescript
export async function runScript(nodeInstance: string, methodName: string) {
    // ... existing code ...

    if (methodName === 'produce') {
        await runProducer(nodeInstance);
    } else if (methodName === 'observe') {
        await runObserver(nodeInstance);
    } else if (methodName === 'custom') {
        await runCustomMethod(nodeInstance);
    } else {
        throw new Error(`Unknown test method: ${methodName}`);
    }
}
```

Update your config file:
```json
"testScript": {
  "methodName": "custom"
}
```

### Available CLI Commands

Execute any CLI command as a string:

- `status` - System status
- `getbalance <address>` - Check address balance
- `getaccountstate <address>` - Query account state
- `sendtoaddress <to> <amount>` - Send transaction
- `multisig-contract-create --contract <addr> --method <name> ...` - Contract calls
- `treasury-query` - Query treasury state
- And all other registered CLI commands...

### Event Monitoring

Monitor blockchain events in your scripts:

```typescript
// Block events
eventBus.on(EVENTS.BLOCK_FINALIZED, (block, height, hash, txIds) => { ... });
eventBus.on(EVENTS.NETWORK_BLOCK_RECEIVED, (block) => { ... });

// Transaction events
eventBus.on(EVENTS.MEMPOOL_TRANSACTION, (tx) => { ... });
eventBus.on(EVENTS.TX_REJECTED, (tx, errors) => { ... });

// Consensus events
eventBus.on(EVENTS.VALIDATOR_ATTESTATION, (response) => { ... });
eventBus.on(EVENTS.CONSENSUS_ROLE_CHANGED, (oldRole, newRole) => { ... });

// Network events
eventBus.on(EVENTS.NETWORK_PEER_CONNECTED, (peerId, address) => { ... });
```

## Test Methods

### Producer Method

The `produce` method is designed for nodes that actively create transactions:

- Creates transactions
- Executes contract calls
- Monitors block creation
- Checks balance updates
- Uses 1s delay between commands

### Observer Method

The `observe` method is designed for nodes that monitor the blockchain:

- Observes blockchain state
- Monitors block propagation
- Validates consensus
- Queries account states
- Uses 2s delay between commands for slower observation

## Customization

### Execution Options

```typescript
await executeScript(commands, {
    logCommands: true,      // Log each command before execution
    stopOnError: false,     // Continue on command failure
    delayMs: 1000          // Delay between commands (ms)
});
```

### Single Command Execution

```typescript
import { executeCommand } from '../cli/src/commands/executor';

await executeCommand('getbalance SAddr123');
```

## Troubleshooting

### Script Not Running

1. Check `SCRIPTED_DEV_MODE=1` is set
2. Verify config file has `testScript.methodName` field
3. Check method name is valid (`produce` or `observe`)
4. Look for errors in console logs

### Commands Failing

1. Check command syntax matches CLI
2. Verify required parameters are provided
3. Ensure system is initialized (wait longer)
4. Check event logs for errors

### Type Errors

Run TypeScript compilation:
```bash
npx tsc --noEmit
```

## Benefits

- ✅ **No manual interaction** - Fully automated testing
- ✅ **Reuses CLI commands** - No code duplication
- ✅ **Event monitoring** - Track consensus and propagation
- ✅ **Multi-node testing** - Different methods per node
- ✅ **Config-driven** - Behavior specified in config file
- ✅ **Single script** - One unified test file, easy to maintain
- ✅ **Type-safe** - Full TypeScript support
- ✅ **Flexible** - Easy to add custom test methods

## Next Steps

1. Add custom test methods to `scripts/dev-test.ts`
2. Add more event monitoring as needed
3. Extend with validation checks
4. Create additional test methods for different scenarios
5. Integrate with CI/CD pipelines
