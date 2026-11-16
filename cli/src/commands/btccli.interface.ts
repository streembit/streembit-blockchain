// Master interface for Bitcoin-compatible CLI commands.
// Each method is a *command handler*: it receives already-split argv tokens
// (no DI, implementations import singletons from the node layer directly).


export interface BTCCompatibleCLI {

    // ---- Blockchain / chainstate----
    getblockchaininfo(): Promise<void> | void;
    getbestblockhash(): Promise<void> | void;
    getdifficulty(): Promise<void> | void;
    getblockhash(index: number): Promise<void> | void;
    getblock(blockhash: string, verbosity?: number): Promise<void> | void; // 0=hex,1=object,2=with tx
    getblockheader(blockhash: string, verbose?: boolean): Promise<void> | void;
    getchaintips(): Promise<void> | void;
    getdeploymentinfo(blockhash?: string): Promise<void> | void; // since v23: optional blockhash
    gettxout(txid: string, vout: number, include_mempool?: boolean): Promise<void> | void;
    gettxoutproof(txids: string[], blockhash?: string): Promise<void> | void;
    verifytxoutproof(proof: string): Promise<void> | void;
    preciousblock(blockhash: string): Promise<void> | void;
    invalidateblock(blockhash: string): Promise<void> | void;
    reconsiderblock(blockhash: string): Promise<void> | void;
    savemempool(): Promise<void> | void;

    // ---- Mempool ----
    getmempoolinfo(): Promise<void> | void;
    getrawmempool(verbose?: boolean): Promise<void> | void;

    // ---- Network / peers ----
    getnetworkinfo(): Promise<void> | void;
    getconnectioncount(): Promise<void> | void;
    getpeerinfo(): Promise<void> | void;
    ping(): Promise<void> | void;
    addnode(node: string, command: 'add' | 'remove' | 'onetry'): Promise<void> | void;
    disconnectnode(address?: string, nodeid?: number): Promise<void> | void; // one of them usually
    setban(
        subnet: string,
        command: 'add' | 'remove',
        bantime?: number,
        absolute?: boolean
    ): Promise<void> | void;
    listbanned(): Promise<void> | void;
    clearbanned(): Promise<void> | void;
    getnettotals(): Promise<void> | void;
    uptime(): Promise<void> | void;

    // ---- Raw transactions / PSBT ----
    createrawtransaction(
        inputs: Array<{ txid: string; vout: number; sequence?: number }>,
        outputs: Record<string, number | string>, // address->amount or "data":hex
        locktime?: number,
        replaceable?: boolean
    ): Promise<void> | void;

    decoderawtransaction(hexstring: string, is_witness?: boolean): Promise<void> | void;
    decodescript(hexstring: string): Promise<void> | void;

    sendrawtransaction(
        hexstring: string,
        maxfeerate?: number | string // BTC uses "fee rate in BTC/kvB" as string sometimes
    ): Promise<void> | void;

    signrawtransactionwithkey(
        hexstring: string,
        privkeys: string[],
        prevtxs?: Array<{ txid: string; vout: number; scriptPubKey: string; amount?: number | string }>,
        sighashtype?: string
    ): Promise<void> | void;

    signrawtransactionwithwallet(
        hexstring: string,
        prevtxs?: Array<{ txid: string; vout: number; scriptPubKey: string; amount?: number | string }>,
        sighashtype?: string
    ): Promise<void> | void;

    combinerawtransaction(hexstrings: string[]): Promise<void> | void;

    getrawtransaction(
        txid: string,
        verbose?: boolean,
        blockhash?: string
    ): Promise<void> | void;

    createpsbt(
        inputs: Array<{ txid: string; vout: number; sequence?: number }>,
        outputs: Record<string, number | string>,
        locktime?: number,
        replaceable?: boolean
    ): Promise<void> | void;

    walletcreatefundedpsbt(
        inputs: Array<{ txid: string; vout: number; sequence?: number }> | null,
        outputs: Record<string, number | string>,
        locktime?: number,
        options?: Record<string, unknown>,
        bip32derivs?: boolean
    ): Promise<void> | void;

    walletprocesspsbt(
        psbt: string,
        sign?: boolean,
        sighashtype?: string,
        bip32derivs?: boolean,
        finalize?: boolean
    ): Promise<void> | void;

    finalizepsbt(psbt: string, extract?: boolean): Promise<void> | void;
    utxoupdatepsbt(psbt: string, descriptors?: Array<Record<string, unknown>>): Promise<void> | void;
    joinpsbt(psbts: string[]): Promise<void> | void;
    combinepsbt(psbts: string[]): Promise<void> | void;
    analyzepsbt(psbt: string): Promise<void> | void;

    // ---- Fees / estimation ----
    estimatesmartfee(conf_target: number, estimate_mode?: 'UNSET' | 'ECONOMICAL' | 'CONSERVATIVE'): Promise<void> | void;

    // ---- Mining ----
    getmininginfo(): Promise<void> | void;
    getblocktemplate(template_request?: Record<string, unknown>): Promise<void> | void;
    submitblock(hexdata: string, dummy?: string): Promise<void> | void;

    // ---- Wallet ----
    getwalletinfo(): Promise<void> | void;
    listwallets(): Promise<void> | void;
    listwalletdir(): Promise<void> | void;
    createwallet(
        wallet_name: string,
        disable_private_keys?: boolean,
        blank?: boolean,
        passphrase?: string,
        avoid_reuse?: boolean,
        descriptors?: boolean,
        load_on_startup?: boolean,
        external_signer?: boolean
    ): Promise<void> | void;
    loadwallet(filename: string, load_on_startup?: boolean): Promise<void> | void;
    unloadwallet(wallet_name?: string, load_on_startup?: boolean): Promise<void> | void;

    getbalance(dummy?: string, minconf?: number, include_watchonly?: boolean): Promise<void> | void;
    getbalances(): Promise<void> | void;

    getnewaddress(label?: string, address_type?: 'legacy' | 'p2sh-segwit' | 'bech32' | 'bech32m'): Promise<void> | void;
    getrawchangeaddress(address_type?: 'legacy' | 'p2sh-segwit' | 'bech32' | 'bech32m'): Promise<void> | void;
    getreceivedbyaddress(address: string, minconf?: number): Promise<void> | void;

    gettransaction(txid: string, include_watchonly?: boolean, verbose?: boolean): Promise<void> | void;

    listtransactions(label?: string, count?: number, skip?: number, include_watchonly?: boolean): Promise<void> | void;

    listunspent(
        minconf?: number,
        maxconf?: number,
        addresses?: string[],
        include_unsafe?: boolean,
        query_options?: Record<string, unknown>
    ): Promise<void> | void;

    sendmany(
        dummy: string,
        amounts: Record<string, number | string>,
        minconf?: number,
        comment?: string,
        subtractfeefrom?: string[],
        replaceable?: boolean,
        conf_target?: number,
        estimate_mode?: 'UNSET' | 'ECONOMICAL' | 'CONSERVATIVE'
    ): Promise<void> | void;

    fundrawtransaction(
        hexstring: string,
        options?: Record<string, unknown>,
        iswitness?: boolean
    ): Promise<void> | void;

    // ---- Import/export ----
    importaddress(address: string, label?: string, rescan?: boolean, p2sh?: boolean): Promise<void> | void;
    importprivkey(privkey: string, label?: string, rescan?: boolean): Promise<void> | void;
    importmulti(requests: Array<Record<string, unknown>>, options?: Record<string, unknown>): Promise<void> | void;
    dumpprivkey(address: string): Promise<void> | void;
    importwallet(filename: string): Promise<void> | void;
    dumpwallet(filename: string): Promise<void> | void;

    // ---- Addresses / keys ----
    validateaddress(address: string): Promise<void> | void;
    getaddressinfo(address: string): Promise<void> | void;
    addmultisigaddress(nrequired: number, keys: string[], label?: string, address_type?: string): Promise<void> | void;
    createmultisig(nrequired: number, keys: string[], address_type?: string): Promise<void> | void;

    // ---- Scan UTXO set ----
    scantxoutset(action: 'start' | 'abort' | 'status', scanobjects?: Array<string | Record<string, unknown>>): Promise<void> | void;

}
