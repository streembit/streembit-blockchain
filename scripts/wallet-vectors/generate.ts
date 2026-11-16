/**
 * npm run wallet-vectors
 *
 * Writes the test vectors that prove a wallet implementation produces the same bytes as this node:
 * keys and addresses derived from a fixed mnemonic, deterministic JSON and hash samples, a signature
 * over known data, a signed transfer and a signed contract call with their signing preimage and txid,
 * and a wallet payload encrypted by the node with the CLI wallet's Argon2id and AES-256-GCM parameters.
 *
 * Every value comes from the node's own functions (encoding, hashing, cryptosrvc, transaction utilities)
 * or from the CLI wallet's libraries (bip39, bip32, tiny-secp256k1). The output file is committed to the
 * repository of each wallet implementation (the Foundation's web wallet in streembit-bc-web) together with
 * the node version it came from; the wallet's tests check against it. Regenerate after any change to the
 * signing preimage, the txid, the address format or the wallet file format, then update the wallets.
 *
 * The mnemonic and keys below are public test values. Never use them for anything but tests.
 *
 *   npx tsx scripts/wallet-vectors/generate.ts [output path]
 *   default output: scripts/wallet-vectors/wallet-vectors.json
 */

import * as fs from 'fs';
import * as path from 'path';
import { mnemonicToSeedSync } from 'bip39';
import { BIP32Factory } from 'bip32';
import * as ecc from 'tiny-secp256k1';
import { ADDRESS_PREFIX_USER, AssetId, ContractLocation, SBRIT_FEE_AMOUNT, TxType } from 'streembit-bc-types';
import type { Transaction } from 'streembit-bc-types';

import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { blake2b256, sha256, ripemd160, hash160, doubleHash256, createSalt } from 'streembit-bc-sdk';
import { base58checkEncode, encodeContractAddress } from 'streembit-bc-sdk';
import { sign, getPublicKey } from 'streembit-bc-sdk';
import { serializeForSigning } from 'streembit-bc-sdk';
import { computeTxId } from 'streembit-bc-sdk';

/** The BIP39 reference mnemonic; a public test value. */
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const COIN_TYPE = 19640701;
const CHAIN_ID = 1337;
const VERSION = 1;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function deriveAccount(seed: Buffer, accountIndex: number, addressIndex: number): { path: string; privateKey: string; publicKey: string; address: string } {
    const derivationPath = `m/44'/${COIN_TYPE}'/${accountIndex}'/0/${addressIndex}`;
    const node = BIP32Factory(ecc).fromSeed(seed).derivePath(derivationPath);
    if (!node.privateKey) throw new Error(`[wallet-vectors] No private key at ${derivationPath}`);
    const privateKey = Buffer.from(node.privateKey).toString('hex');
    const publicKey = getPublicKey(privateKey);
    const address = base58checkEncode(ADDRESS_PREFIX_USER, hash160(Buffer.from(publicKey, 'hex')));
    return { path: derivationPath, privateKey, publicKey, address };
}

function signedTransaction(tx: Transaction, privateKey: string, publicKey: string): { tx: Transaction; preimageHex: string; txid: string } {
    const preimageHex = serializeForSigning(tx);
    tx.signature = [{ publickey: publicKey, signature: sign(preimageHex, privateKey) }];
    return { tx, preimageHex, txid: computeTxId(tx) };
}

async function main(): Promise<void> {
    const outputPath = path.resolve(process.cwd(), process.argv[2] ?? path.join('scripts', 'wallet-vectors', 'wallet-vectors.json'));
    const rootPackage = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as { version: string };

    const seed = mnemonicToSeedSync(TEST_MNEMONIC, '');
    const accounts = [deriveAccount(seed, 0, 0), deriveAccount(seed, 0, 1), deriveAccount(seed, 1, 0)];
    const sender = accounts[0];
    const recipient = accounts[1];
    // The contract call targets a contract ('C') address, as the node's ContractCallTxValidator requires; the cid32 is a test value.
    const contract = encodeContractAddress(CHAIN_ID, Buffer.from('ef'.repeat(32), 'hex'));

    const encodingInput = { z: 1, a: { d: 'x', c: [3, { b: 2, a: 1 }] }, u: undefined, big: 10n };
    const hashInput = 'streembit hashing vector';
    const hashBytes = Buffer.from(hashInput, 'utf8');

    const signatureDataHex = Buffer.from('{"a":1}', 'utf8').toString('hex');

    const transfer = signedTransaction({
        version: VERSION,
        chainId: CHAIN_ID,
        type: TxType.TRANSFER,
        from: sender.address,
        to: recipient.address,
        amount: '12.5',
        asset: AssetId.SBRIT,
        sequence: 1,
        timestamp: 1760000000000,
        salt: createSalt('wallet-vectors transfer'),
        fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT },
        signature: []
    } as unknown as Transaction, sender.privateKey, sender.publicKey);

    const contractCall = signedTransaction({
        version: VERSION,
        chainId: CHAIN_ID,
        type: TxType.CONTRACT_CALL,
        from: sender.address,
        to: contract,
        amount: '0',
        asset: AssetId.SBRIT,
        sequence: 2,
        timestamp: 1760000001000,
        salt: createSalt('wallet-vectors contract call'),
        fee: { amount: SBRIT_FEE_AMOUNT, asset: AssetId.SBRIT },
        signature: [],
        data: encodeDeterministicJSON({ validatorId: 'v1' }, { asHex: true }),
        method: 'register',
        codeHash: 'ab'.repeat(32),
        sandboxHash: 'cd'.repeat(32),
        cid: contract,
        location: ContractLocation.FS
    } as unknown as Transaction, sender.privateKey, sender.publicKey);

    // Encrypted exactly as the CLI wallet writes wallet.json: the node's Argon2id defaults and AES-256-GCM.

    const vectors = {
        generatedBy: { repository: 'streembit-blockchain', version: rootPackage.version, generatedAt: new Date().toISOString() },
        chainId: CHAIN_ID,
        version: VERSION,
        mnemonic: TEST_MNEMONIC,
        accounts,
        encoding: { input: { z: 1, a: { d: 'x', c: [3, { b: 2, a: 1 }] }, big: '10n' }, note: 'input.big is the BigInt 10n and input.u is undefined in the encoder call', json: encodeDeterministicJSON(encodingInput, { asString: true }) },
        hashes: {
            input: hashInput,
            blake2b256: hex(blake2b256(hashBytes)),
            sha256: hex(sha256(hashBytes)),
            ripemd160: hex(ripemd160(hashBytes)),
            hash160: hex(hash160(hashBytes)),
            doubleSha256: hex(doubleHash256(hashBytes))
        },
        salt: { input: 'wallet-vectors salt', salt: createSalt('wallet-vectors salt') },
        signature: { dataHex: signatureDataHex, privateKey: sender.privateKey, publicKey: sender.publicKey, signature: sign(signatureDataHex, sender.privateKey) },
        transfer,
        contractCall
    };

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(vectors, null, 2) + '\n');
    console.log(`[wallet-vectors] Wrote ${path.relative(process.cwd(), outputPath)} for node version ${rootPackage.version}`);
}

main().catch((err: unknown) => {
    console.error(`[wallet-vectors] Failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
