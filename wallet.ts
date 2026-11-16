/**
 * Streembit User Wallet CLI
 *
 * Standalone wallet for end-users.
 * No node or config file required - just run: npx tsx wallet.ts
 *
 * Default data directory: ./data/devnet/user
 * Override with: WALLET_DATA_DIR=./my-wallet npx tsx wallet.ts
 *
 * Default node URL: http://127.0.0.1:8080, an Accountable Node's public API (rest.publicPort)
 * Override with: NODE_URL=https://api.sbrit.org npx tsx wallet.ts
 */

import 'dotenv/config';

import * as path from 'path';

// Initialize user mode config BEFORE importing anything that uses config
import { initUserMode } from './node/src/common/services/config';
import { configureApi } from 'streembit-bc-sdk/api';

// Get configuration from environment or use defaults
const dataDir = process.env.WALLET_DATA_DIR || './data/devnet/user';
const nodeUrl = process.env.NODE_URL || 'http://127.0.0.1:8080';

// Initialize user mode config and the node API client
initUserMode(dataDir, 'devnet');
configureApi(nodeUrl);

// Now import CLI (depends on config being initialized)
import { initUserWalletCLI } from './cli/src/commands/index';

async function main() {
    const resolvedDataDir = path.resolve(process.cwd(), dataDir);

    // Start the user wallet CLI
    await initUserWalletCLI(resolvedDataDir, nodeUrl);
}

// Signal handling
process.on('SIGINT', () => {
    console.log('\nGoodbye!');
    process.exit(0);
});

process.on('SIGTERM', () => {
    console.log('\nGoodbye!');
    process.exit(0);
});

main().catch((e) => {
    console.error('Fatal error:', e);
    process.exit(1);
});
