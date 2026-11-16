// Singleton implementation skeleton with "NotImplemented" defaults.
// No DI: each method can import node services (eventBus, mempool, chain) directly.

import { BTCCompatibleCLI } from './btccli.interface';
import { logger } from '../../../node/src/common/util/logger';
import { AssetId } from 'streembit-bc-types';
import { dec } from '../../../node/src/common/services/decimal';
import { HDWallet } from '../../../wallet/Wallet';
import { parseArgs } from '../utils/args';
import { promptPassword } from '../utils/input';
import { printLine, printError, toErrorMessage } from '../utils/output';

async function getAuthorizedWallet(): Promise<HDWallet> {
    // Check if wallet singleton is already authenticated
    if (HDWallet.isAuthenticated()) {
        return HDWallet.getInstance();
    }

    // Prompt for password and initialize singleton
    const password = await promptPassword('Enter wallet password: ');
    await HDWallet.initialize(password);

    return HDWallet.getInstance();
}

function resetWalletAuthorization(): void {
    HDWallet.clearSession();
}


function notImpl<T extends unknown[]>(
    name: string,
    ...args: T
): never {
    // Touch args so they aren't flagged as unused
    void args;
    throw new Error(`Command not implemented: ${name}`);
}

class BTCCLIImpl implements BTCCompatibleCLI {
    // Blockchain / chainstate
    async getblockchaininfo() { return notImpl('getblockchaininfo'); }
    async getbestblockhash() { return notImpl('getbestblockhash'); }
    async getdifficulty() { return notImpl('getdifficulty'); }
    async getblockhash(index: number) { return notImpl('getblockhash', index); }
    async getblock(blockhash: string, verbosity?: number) { return notImpl('getblock', blockhash, verbosity); }
    async getblockheader(blockhash: string, verbose?: boolean) { return notImpl('getblockheader', blockhash, verbose); }
    async getchaintips() { return notImpl('getchaintips'); }
    async getdeploymentinfo(blockhash?: string) { return notImpl('getdeploymentinfo', blockhash); }
    async gettxout(txid: string, vout: number, include_mempool?: boolean) { return notImpl('gettxout', txid, vout, include_mempool); }
    async gettxoutproof(txids: string[], blockhash?: string) { return notImpl('gettxoutproof', txids, blockhash); }
    async verifytxoutproof(proof: string) { return notImpl('verifytxoutproof', proof); }
    async preciousblock(blockhash: string) { return notImpl('preciousblock', blockhash); }
    async invalidateblock(blockhash: string) { return notImpl('invalidateblock', blockhash); }
    async reconsiderblock(blockhash: string) { return notImpl('reconsiderblock', blockhash); }
    async savemempool() { return notImpl('savemempool'); }

    // Mempool
    async getmempoolinfo() { return notImpl('getmempoolinfo'); }
    async getrawmempool(verbose?: boolean) { return notImpl('getrawmempool', verbose); }

    // Network / peers
    async getnetworkinfo() { return notImpl('getnetworkinfo'); }
    async getconnectioncount() { return notImpl('getconnectioncount'); }
    async getpeerinfo() { return notImpl('getpeerinfo'); }
    async ping() { return notImpl('ping'); }
    async addnode(node: string, command: 'add' | 'remove' | 'onetry') { return notImpl('addnode', node, command); }
    async disconnectnode(address?: string, nodeid?: number) { return notImpl('disconnectnode', address, nodeid); }
    async setban(subnet: string, command: 'add' | 'remove', bantime?: number, absolute?: boolean) {
        return notImpl('setban', subnet, command, bantime, absolute);
    }
    async listbanned() { return notImpl('listbanned'); }
    async clearbanned() { return notImpl('clearbanned'); }
    async getnettotals() { return notImpl('getnettotals'); }
    async uptime() { return notImpl('uptime'); }

    // Raw tx / PSBT
    async createrawtransaction(
        inputs: Array<{ txid: string; vout: number; sequence?: number }>,
        outputs: Record<string, number | string>,
        locktime?: number,
        replaceable?: boolean
    ) {
        return notImpl('createrawtransaction', inputs, outputs, locktime, replaceable);
    }

    async decoderawtransaction(hexstring: string, is_witness?: boolean) {
        return notImpl('decoderawtransaction', hexstring, is_witness);
    }

    async decodescript(hexstring: string) { return notImpl('decodescript', hexstring); }

    async sendrawtransaction(hexstring: string, maxfeerate?: number | string) {
        return notImpl('sendrawtransaction', hexstring, maxfeerate);
    }

    async signrawtransactionwithkey(
        hexstring: string,
        privkeys: string[],
        prevtxs?: Array<{ txid: string; vout: number; scriptPubKey: string; amount?: number | string }>,
        sighashtype?: string
    ) {
        return notImpl('signrawtransactionwithkey', hexstring, privkeys, prevtxs, sighashtype);
    }

    async signrawtransactionwithwallet(
        hexstring: string,
        prevtxs?: Array<{ txid: string; vout: number; scriptPubKey: string; amount?: number | string }>,
        sighashtype?: string
    ) {
        return notImpl('signrawtransactionwithwallet', hexstring, prevtxs, sighashtype);
    }

    async combinerawtransaction(hexstrings: string[]) {
        return notImpl('combinerawtransaction', hexstrings);
    }

    async getrawtransaction(txid: string, verbose?: boolean, blockhash?: string) {
        return notImpl('getrawtransaction', txid, verbose, blockhash);
    }

    async createpsbt(
        inputs: Array<{ txid: string; vout: number; sequence?: number }>,
        outputs: Record<string, number | string>,
        locktime?: number,
        replaceable?: boolean
    ) {
        return notImpl('createpsbt', inputs, outputs, locktime, replaceable);
    }

    async walletcreatefundedpsbt(
        inputs: Array<{ txid: string; vout: number; sequence?: number }> | null,
        outputs: Record<string, number | string>,
        locktime?: number,
        options?: Record<string, unknown>,
        bip32derivs?: boolean
    ) {
        return notImpl('walletcreatefundedpsbt', inputs, outputs, locktime, options, bip32derivs);
    }

    async walletprocesspsbt(
        psbt: string,
        sign?: boolean,
        sighashtype?: string,
        bip32derivs?: boolean,
        finalize?: boolean
    ) {
        return notImpl('walletprocesspsbt', psbt, sign, sighashtype, bip32derivs, finalize);
    }

    async finalizepsbt(psbt: string, extract?: boolean) {
        return notImpl('finalizepsbt', psbt, extract);
    }

    async utxoupdatepsbt(psbt: string, descriptors?: Array<Record<string, unknown>>) {
        return notImpl('utxoupdatepsbt', psbt, descriptors);
    }

    async joinpsbt(psbts: string[]) { return notImpl('joinpsbt', psbts); }
    async combinepsbt(psbts: string[]) { return notImpl('combinepsbt', psbts); }
    async analyzepsbt(psbt: string) { return notImpl('analyzepsbt', psbt); }

    // Fees
    async estimatesmartfee(conf_target: number, estimate_mode?: 'UNSET' | 'ECONOMICAL' | 'CONSERVATIVE') {
        return notImpl('estimatesmartfee', conf_target, estimate_mode);
    }

    // Mining
    async getmininginfo() { return notImpl('getmininginfo'); }
    async getblocktemplate(template_request?: Record<string, unknown>) {
        return notImpl('getblocktemplate', template_request);
    }
    async submitblock(hexdata: string, dummy?: string) { return notImpl('submitblock', hexdata, dummy); }

    // Wallet
    async getwalletinfo() { return notImpl('getwalletinfo'); }
    async listwallets() { return notImpl('listwallets'); }
    async listwalletdir() { return notImpl('listwalletdir'); }
    async createwallet(
        wallet_name: string,
        disable_private_keys?: boolean,
        blank?: boolean,
        passphrase?: string,
        avoid_reuse?: boolean,
        descriptors?: boolean,
        load_on_startup?: boolean,
        external_signer?: boolean
    ) {
        return notImpl(
            'createwallet',
            wallet_name,
            disable_private_keys,
            blank,
            passphrase,
            avoid_reuse,
            descriptors,
            load_on_startup,
            external_signer
        );
    }
    async loadwallet(filename: string, load_on_startup?: boolean) {
        return notImpl('loadwallet', filename, load_on_startup);
    }
    async unloadwallet(wallet_name?: string, load_on_startup?: boolean) {
        return notImpl('unloadwallet', wallet_name, load_on_startup);
    }

    async getbalance(
        dummy?: string | string[],
        minconf?: number,
        include_watchonly?: boolean
    ) {
        const argvRaw: Array<string | number | boolean | undefined> = Array.isArray(dummy)
            ? dummy
            : [dummy, minconf, include_watchonly];

        const tokens: string[] = [];
        for (const item of argvRaw) {
            if (item === undefined || item === null) continue;
            const value = String(item);
            if (!value) continue;
            if (value.startsWith('--') && value.includes('=')) {
                const [flag, flagValue] = value.split('=');
                tokens.push(flag);
                if (flagValue) tokens.push(flagValue);
            } else {
                tokens.push(value);
            }
        }

        const { positional, options } = parseArgs(tokens);

        if (positional.length > 0) {
            printError('getbalance aggregates wallet balances. Use listunspent for per-address balances.');
            return;
        }

        const requestedAsset = options.get('asset');
        const normalizedAsset = (requestedAsset ? requestedAsset.toUpperCase() : AssetId.SBRIT) as string;

        if (requestedAsset === 'true') {
            printError('Asset flag requires a value, e.g. --asset SBRIT');
            return;
        }

        if (!Object.values(AssetId).includes(normalizedAsset as AssetId)) {
            printError(`Unsupported asset '${requestedAsset ?? normalizedAsset}'. Supported assets: ${Object.values(AssetId).join(', ')}`);
            return;
        }

        const asset = normalizedAsset as AssetId;

        try {
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            const wallet = await getAuthorizedWallet();
            const { totals, addresses } = await wallet.aggregateBalances();

            const total = totals.get(asset) ?? '0';
            const normalizedTotal = dec(total).toString();

            logger.debug('getbalance command completed', {
                asset,
                addressCount: addresses.length
            });

            printLine(normalizedTotal);
        } catch (error) {
            resetWalletAuthorization();
            logger.error('getbalance command failed', { error });
            printError(`getbalance failed: ${toErrorMessage(error)}`);
        }
    }

    async getbalances() { return notImpl('getbalances'); }

    async getnewaddress(label?: string, address_type?: 'legacy' | 'p2sh-segwit' | 'bech32' | 'bech32m') {
        return notImpl('getnewaddress', label, address_type);
    }
    async getrawchangeaddress(address_type?: 'legacy' | 'p2sh-segwit' | 'bech32' | 'bech32m') {
        return notImpl('getrawchangeaddress', address_type);
    }
    async getreceivedbyaddress(address: string, minconf?: number) {
        return notImpl('getreceivedbyaddress', address, minconf);
    }

    async gettransaction(txid: string, include_watchonly?: boolean, verbose?: boolean) {
        return notImpl('gettransaction', txid, include_watchonly, verbose);
    }

    async listtransactions(label?: string, count?: number, skip?: number, include_watchonly?: boolean) {
        return notImpl('listtransactions', label, count, skip, include_watchonly);
    }

    async listunspent(
        minconf?: number,
        maxconf?: number,
        addresses?: string[],
        include_unsafe?: boolean,
        query_options: Record<string, unknown> = {}
    ) {
        return notImpl('listunspent', minconf, maxconf, addresses, include_unsafe, query_options);
    }

    async sendmany(
        dummy: string,
        amounts: Record<string, number | string>,
        minconf?: number,
        comment?: string,
        subtractfeefrom?: string[],
        replaceable?: boolean,
        conf_target?: number,
        estimate_mode?: 'UNSET' | 'ECONOMICAL' | 'CONSERVATIVE'
    ) {
        return notImpl(
            'sendmany',
            dummy,
            amounts,
            minconf,
            comment,
            subtractfeefrom,
            replaceable,
            conf_target,
            estimate_mode
        );
    }

    async fundrawtransaction(hexstring: string, options?: Record<string, unknown>, iswitness?: boolean) {
        return notImpl('fundrawtransaction', hexstring, options, iswitness);
    }

    // Import/export
    async importaddress(address: string, label?: string, rescan?: boolean, p2sh?: boolean) {
        return notImpl('importaddress', address, label, rescan, p2sh);
    }
    async importprivkey(privkey: string, label?: string, rescan?: boolean) {
        return notImpl('importprivkey', privkey, label, rescan);
    }
    async importmulti(requests: Array<Record<string, unknown>>, options?: Record<string, unknown>) {
        return notImpl('importmulti', requests, options);
    }
    async dumpprivkey(address: string) { return notImpl('dumpprivkey', address); }
    async importwallet(filename: string) { return notImpl('importwallet', filename); }
    async dumpwallet(filename: string) { return notImpl('dumpwallet', filename); }

    // Addresses / keys
    async validateaddress(address: string) { return notImpl('validateaddress', address); }
    async getaddressinfo(address: string) { return notImpl('getaddressinfo', address); }
    async addmultisigaddress(nrequired: number, keys: string[], label?: string, address_type?: string) {
        return notImpl('addmultisigaddress', nrequired, keys, label, address_type);
    }
    async createmultisig(nrequired: number, keys: string[], address_type?: string) {
        return notImpl('createmultisig', nrequired, keys, address_type);
    }

    // Scan UTXO set
    async scantxoutset(action: 'start' | 'abort' | 'status', scanobjects?: Array<string | Record<string, unknown>>) {
        return notImpl('scantxoutset', action, scanobjects);
    }
}

export const btcCompatibleCLI = new BTCCLIImpl(); // singleton

export function __resetBTCCLIAuthorizationForTests(): void {
    resetWalletAuthorization();
}
