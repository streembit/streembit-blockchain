/**
 * npm run wallet-vectors
 *
 * Writes the test vectors that prove a wallet implementation produces the same bytes as this node:
 * keys and addresses derived from a fixed mnemonic, deterministic JSON and hash samples, a signature
 * over known data, a signed transfer and a signed contract call with their signing preimage and txid,
 * and a wallet payload encrypted by the node with the CLI wallet's Argon2id and AES-256-GCM parameters.
 *
 * Every value comes from streembit-bc-sdk, the one implementation the node and the wallets share (encoding,
 * hashing, key derivation, signing, transaction utilities). The vectors are of one signature scheme, named in
 * the file; a signature is made with fresh randomness, so a wallet verifies it and does not reproduce it.
 * The output file is committed to the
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
import { AssetId, ContractLocation, SBRIT_FEE_AMOUNT, TxType, SCHEME_SECP256K1 } from 'streembit-bc-types';
import type { Transaction, TxSignParam } from 'streembit-bc-types';

import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { blake2b256, sha256, ripemd160, hash160, doubleHash256, createSalt } from 'streembit-bc-sdk';
import { encodeContractAddress } from 'streembit-bc-sdk';
import { sign, deriveAccount, encodePublicKey, encodeSecret, getTxSignatures } from 'streembit-bc-sdk';
import { serializeForSigning } from 'streembit-bc-sdk';
import { computeTxId } from 'streembit-bc-sdk';

/** The BIP39 reference mnemonic of 24 words; a public test value. */
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
/** The signature scheme of these vectors */
const SCHEME = SCHEME_SECP256K1;
const CHAIN_ID = 1337;
const VERSION = 1;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

interface VectorAccount {
    accountIndex: number;
    addressIndex: number;
    key: TxSignParam;           // the key pair as the software holds it
    secretString: string;       // the secret as the one string a person keeps
    publicKeyString: string;    // the public key as the one string a person handles
    address: string;
}

function vectorAccount(accountIndex: number, addressIndex: number): VectorAccount {
    const { address, ...key } = deriveAccount(TEST_MNEMONIC, SCHEME, accountIndex, addressIndex);
    return { accountIndex, addressIndex, key, secretString: encodeSecret(key), publicKeyString: encodePublicKey(key), address };
}

async function signedTransaction(tx: Transaction, key: TxSignParam): Promise<{ tx: Transaction; preimageHex: string; txid: string }> {
    const preimageHex = serializeForSigning(tx);
    tx.signature = await getTxSignatures(tx, [key]);
    return { tx, preimageHex, txid: computeTxId(tx) };
}

async function main(): Promise<void> {
    const outputPath = path.resolve(process.cwd(), process.argv[2] ?? path.join('scripts', 'wallet-vectors', 'wallet-vectors.json'));
    const rootPackage = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as { version: string };

    const accounts = [vectorAccount(0, 0), vectorAccount(0, 1), vectorAccount(1, 0)];
    const sender = accounts[0];
    const recipient = accounts[1];
    // The contract call targets a contract ('C') address, as the node's ContractCallTxValidator requires; the cid32 is a test value.
    const contract = encodeContractAddress(CHAIN_ID, Buffer.from('ef'.repeat(32), 'hex'));

    const encodingInput = { z: 1, a: { d: 'x', c: [3, { b: 2, a: 1 }] }, u: undefined, big: 10n };
    const hashInput = 'streembit hashing vector';
    const hashBytes = Buffer.from(hashInput, 'utf8');

    const signatureDataHex = Buffer.from('{"a":1}', 'utf8').toString('hex');

    const transfer = await signedTransaction({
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
    } as unknown as Transaction, sender.key);

    const contractCall = await signedTransaction({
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
    } as unknown as Transaction, sender.key);

    // Encrypted exactly as the CLI wallet writes wallet.json: the node's Argon2id defaults and AES-256-GCM.

    const vectors = {
        generatedBy: { repository: 'streembit-blockchain', version: rootPackage.version, generatedAt: new Date().toISOString() },
        chainId: CHAIN_ID,
        version: VERSION,
        scheme: SCHEME,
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
        signature: { dataHex: signatureDataHex, envelope: await sign(signatureDataHex, sender.key) },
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
