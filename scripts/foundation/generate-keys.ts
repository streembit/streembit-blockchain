/**
 * Streembit key pair generator
 *
 * Generates one secp256k1 key pair per run and prints the private key, the compressed public key
 * and the Streembit user address. Each pair is verified by signing and verifying a test message
 * before it is printed.
 *
 * The script is standalone: it boots no node, opens no storage, loads no environment file and
 * writes nothing to disk. Where the private key is stored and which environment variable or
 * configuration entry references it are deployment steps outside this script.
 *
 * Usage:
 *   npx tsx scripts/foundation/generate-keys.ts
 *   npx tsx scripts/foundation/generate-keys.ts --derive <private-key-hex>
 *
 * --derive prints the public key and address of an existing private key without generating a new one.
 * Put the private keys in /etc/streembit/<node>.env, owned by root, mode 0600, referenced by EnvironmentFile= in the unit. 
 * systemd reads that file as root and injects the variables into the service process, so the service user never has read access to the file itself, 
 * and nothing in the repository or data directory contains a key. 
 * 
 * Do not place a .env in the working directory on the server. It is excluded from git already, 
 * but its presence would silently override nothing and confuse everyone later. The environment file in /etc is the single source.

 */

import { generateKeyPair, getPublicKey, sign, verify } from 'streembit-bc-sdk';
import { createUserAddress } from 'streembit-bc-sdk';

const PRIVATE_KEY_HEX_LENGTH = 64;

function print(line: string): void {
    process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
    process.stderr.write(`Error: ${message}\n`);
    process.exit(1);
}

function parseArgs(argv: string[]): { derive?: string } {
    const result: { derive?: string } = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--derive') {
            const value = argv[i + 1];
            if (!value) {
                fail('--derive requires a private key in hex');
            }
            result.derive = value.trim();
            i++;
        } else {
            fail(`Unknown argument: ${argv[i]}`);
        }
    }
    return result;
}

function verifyKeyPair(privateKeyHex: string, publicKeyHex: string): void {
    const testMessage = `streembit key check ${new Date().toISOString()}`;
    const testMessageHex = Buffer.from(testMessage, 'utf8').toString('hex');
    const signatureHex = sign(testMessageHex, privateKeyHex);
    if (!verify(testMessageHex, signatureHex, publicKeyHex)) {
        fail('Key pair verification failed: signature does not verify with the derived public key');
    }
}

function printKey(privateKeyHex: string, publicKeyHex: string, includePrivate: boolean): void {
    const address = createUserAddress(Buffer.from(publicKeyHex, 'hex'));
    if (includePrivate) {
        print(`Private key: ${privateKeyHex}`);
    }
    print(`Public key:  ${publicKeyHex}`);
    print(`Address:     ${address}`);
}

function main(): void {
    const args = parseArgs(process.argv.slice(2));

    if (args.derive !== undefined) {
        const privateKeyHex = args.derive.toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(privateKeyHex)) {
            fail(`Private key must be ${PRIVATE_KEY_HEX_LENGTH} hexadecimal characters`);
        }
        const publicKeyHex = getPublicKey(privateKeyHex);
        verifyKeyPair(privateKeyHex, publicKeyHex);
        printKey(privateKeyHex, publicKeyHex, false);
        return;
    }

    const keyPair = generateKeyPair();
    verifyKeyPair(keyPair.privateKey, keyPair.publicKey);
    printKey(keyPair.privateKey, keyPair.publicKey, true);
}

main();
