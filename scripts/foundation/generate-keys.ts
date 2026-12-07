/**
 * Streembit key pair generator
 *
 * Generates one key pair of the named signature scheme per run and prints the secret string, the public key
 * string and the Streembit user address. The two strings are what a person keeps: each carries its scheme and
 * a checksum. Each pair is verified by signing and verifying a test message before it is printed.
 *
 * The script is standalone: it boots no node, opens no storage, loads no environment file and
 * writes nothing to disk. Where the private key is stored and which environment variable or
 * configuration entry references it are deployment steps outside this script.
 *
 * Usage:
 *   npx tsx scripts/foundation/generate-keys.ts --scheme <signature scheme>
 *   npx tsx scripts/foundation/generate-keys.ts --derive <secret string>
 *
 * --scheme names the signature scheme of the new key pair, for example secp256k1.
 * --derive prints the public key string and address of an existing secret string without generating a new one.
 * Put the secret strings in /etc/streembit/<node>.env, owned by root, mode 0600, referenced by EnvironmentFile= in the unit. 
 * systemd reads that file as root and injects the variables into the service process, so the service user never has read access to the file itself, 
 * and nothing in the repository or data directory contains a key. 
 * 
 * Do not place a .env in the working directory on the server. It is excluded from git already, 
 * but its presence would silently override nothing and confuse everyone later. The environment file in /etc is the single source.

 */

import { createKeyPair, keyPairOf, decodeSecret, encodeSecret, encodePublicKey, isSchemeImplemented, sign, verify } from 'streembit-bc-sdk';
import { createUserAddress } from 'streembit-bc-sdk';
import type { SignatureScheme, TxSignParam } from 'streembit-bc-types';

function print(line: string): void {
    process.stdout.write(`${line}
`);
}

function fail(message: string): never {
    process.stderr.write(`Error: ${message}
`);
    process.exit(1);
}

function parseArgs(argv: string[]): { derive?: string; scheme?: string } {
    const result: { derive?: string; scheme?: string } = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--derive') {
            const value = argv[i + 1];
            if (!value) {
                fail('--derive requires a secret string');
            }
            result.derive = value.trim();
            i++;
        } else if (argv[i] === '--scheme') {
            const value = argv[i + 1];
            if (!value) {
                fail('--scheme requires the name of a signature scheme');
            }
            result.scheme = value.trim();
            i++;
        } else {
            fail(`Unknown argument: ${argv[i]}`);
        }
    }
    return result;
}

async function verifyKeyPair(key: TxSignParam): Promise<void> {
    const testMessage = `streembit key check ${new Date().toISOString()}`;
    const testMessageHex = Buffer.from(testMessage, 'utf8').toString('hex');
    if (!verify(testMessageHex, await sign(testMessageHex, key))) {
        fail('Key pair verification failed: signature does not verify with the derived public key');
    }
}

function printKey(key: TxSignParam, includePrivate: boolean): void {
    if (includePrivate) {
        print(`Private key: ${encodeSecret(key)}`);
    }
    print(`Public key:  ${encodePublicKey(key)}`);
    print(`Address:     ${createUserAddress(key)}`);
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));

    if (args.derive !== undefined) {
        let key: TxSignParam;
        try {
            const secret = decodeSecret(args.derive);
            key = keyPairOf(secret.keysecret, secret.scheme);
        } catch (error) {
            fail(`--derive is not a valid secret string: ${error instanceof Error ? error.message : String(error)}`);
        }
        await verifyKeyPair(key);
        printKey(key, false);
        return;
    }

    if (!args.scheme) {
        fail('--scheme <signature scheme> is required to generate a key pair');
    }
    if (!isSchemeImplemented(args.scheme as SignatureScheme)) {
        fail(`The signature scheme "${args.scheme}" is not implemented`);
    }
    const key = createKeyPair(args.scheme as SignatureScheme);
    await verifyKeyPair(key);
    printKey(key, true);
}

main().catch(error => fail(error instanceof Error ? error.message : String(error)));
