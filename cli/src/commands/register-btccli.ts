// Auto-register all Bitcoin CLI commands into your existing registry.
// No DI: we import the singleton implementation and wrap each method
// with a CommandDef that uses the exact Bitcoin command name.

import { registerCommand } from './index';
import { btcCompatibleCLI } from './btccli';
import type { BTCCompatibleCLI } from './btccli.interface';

type MethodName = keyof BTCCompatibleCLI;

const COMMANDS: MethodName[] = [
    // Blockchain
    'getblockchaininfo', 'getbestblockhash', 'getdifficulty',
    'getblockhash', 'getblock', 'getblockheader', 'getchaintips', 'getdeploymentinfo',
    'gettxout', 'gettxoutproof', 'verifytxoutproof', 'preciousblock', 'invalidateblock',
    'reconsiderblock', 'savemempool',
    // Mempool
    'getmempoolinfo', 'getrawmempool',
    // Network
    'getnetworkinfo', 'getconnectioncount', 'getpeerinfo', 'ping', 'addnode',
    'disconnectnode', 'setban', 'listbanned', 'clearbanned', 'getnettotals', 'uptime',
    // Raw tx / PSBT
    'createrawtransaction', 'decoderawtransaction', 'decodescript', 'sendrawtransaction',
    'signrawtransactionwithkey', 'signrawtransactionwithwallet', 'combinerawtransaction',
    'getrawtransaction', 'createpsbt', 'walletcreatefundedpsbt', 'walletprocesspsbt',
    'finalizepsbt', 'utxoupdatepsbt', 'joinpsbt', 'combinepsbt', 'analyzepsbt',
    // Fees
    'estimatesmartfee',
    // Mining
    'getmininginfo', 'getblocktemplate', 'submitblock',
    // Wallet
    'getwalletinfo', 'listwallets', 'listwalletdir', 'createwallet', 'loadwallet', 'unloadwallet',
    'getbalance', 'getbalances', 'getnewaddress', 'getrawchangeaddress', 'getreceivedbyaddress',
    'gettransaction', 'listtransactions', 'listunspent', 'sendmany', 'fundrawtransaction',
    // Import/export
    'importaddress', 'importprivkey', 'importmulti', 'dumpprivkey', 'importwallet', 'dumpwallet',
    // Addresses / keys
    'validateaddress', 'getaddressinfo', 'addmultisigaddress', 'createmultisig',
    // Scan UTXO set
    'scantxoutset',
];

export function registerBTCCommands() {
    for (const name of COMMANDS) {
        registerCommand({
            name,
            summary: 'Bitcoin-compatible command.',
            handler: (args) => (btcCompatibleCLI[name] as (a: string[]) => Promise<void> | void)(args),
        });
    }
}

