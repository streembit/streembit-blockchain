/**
 * Streembit key pair generator
 *
 * Generates one key pair per run, of the signature scheme of the protocol, and prints the secret string, the
 * public key string and the Streembit user address. The key is the same kind on every network. The two strings are what a person keeps: each carries its scheme and
 * a checksum. Each pair is verified by signing and verifying a test message before it is printed.
 *
 * The script is standalone: it boots no node, opens no storage, loads no environment file and
 * writes nothing to disk. Where the private key is stored and which environment variable or
 * configuration entry references it are deployment steps outside this script.
 *
 * Usage:
 *   npx tsx scripts/foundation/generate-keys.ts
 *   npx tsx scripts/foundation/generate-keys.ts --derive <secret string>
 *   npx tsx scripts/foundation/generate-keys.ts --parse <public key string or secret string>
 *
 * The scheme of the new key pair is the one the protocol version accepts; no scheme and no network is named here.
 * --derive prints the public key string and address of an existing secret string without generating a new one.
 * --parse prints every field of a key string with its offset, size and value, as a sanity check of the string. The layout of
 * the fields is written here a second time on purpose: it is a reading independent of the SDK's, and the two must agree or the
 * script ends with an error. That layout is for this script only; the node reads a key string through the SDK alone.
 * Put the secret strings in /etc/streembit/<node>.env, owned by root, mode 0600, referenced by EnvironmentFile= in the unit. 
 * systemd reads that file as root and injects the variables into the service process, so the service user never has read access to the file itself, 
 * and nothing in the repository or data directory contains a key. 
 * 
 * Do not place a .env in the working directory on the server. It is excluded from git already, 
 * but its presence would silently override nothing and confuse everyone later. The environment file in /etc is the single source.

 */

import { walletSchemeOf, createKeyPair, keyPairOf, decodeSecret, encodeSecret, encodePublicKey, decodePublicKey, sign, verify } from 'streembit-bc-sdk';
import { base32ToBytes, bytesToBase32, bytesToHex, bytesToUtf8, sha256 } from 'streembit-bc-sdk';
import { createUserAddress } from 'streembit-bc-sdk';
import type { TxSignParam, SignerPublicKey } from 'streembit-bc-types';

function print(line: string): void {
    process.stdout.write(`${line}
`);
}

function fail(message: string): never {
    process.stderr.write(`Error: ${message}
`);
    process.exit(1);
}

function parseArgs(argv: string[]): { derive?: string; parse?: string } {
    const result: { derive?: string; parse?: string } = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--derive') {
            const value = argv[i + 1];
            if (!value) {
                fail('--derive requires a secret string');
            }
            result.derive = value.trim();
            i++;
        } else if (argv[i] === '--parse') {
            const value = argv[i + 1];
            if (!value) {
                fail('--parse requires a public key string or a secret string');
            }
            result.parse = value.trim();
            i++;
        } else {
            fail(`Unknown argument: ${argv[i]}`);
        }
    }
    if (result.derive !== undefined && result.parse !== undefined) {
        fail('--derive and --parse cannot be used together');
    }
    return result;
}

// The layout of a key string, read here independently of the SDK (see the header). The string is the Base32 of:
//   kind 1 byte (0x78 public key, 0x90 secret), format version 1 byte, scheme name length 1 byte, scheme name,
//   body, checksum 4 bytes (the first four bytes of the double SHA-256 of every byte before it).
//   Body of format version 1: key length 2 bytes big-endian, key bytes.
//   Body of format version 2: entry count 1 byte, then for each entry: length 2 bytes big-endian, entry bytes.
const KIND_PUBLIC_KEY = 0x78;
const KIND_SECRET = 0x90;
const CHECKSUM_SIZE = 4;
const LENGTH_SIZE = 2;

interface ParsedField {
    name: string;
    offset: number;
    size: number;
    value: string;
}

interface ParsedKeyString {
    kind: number;
    fields: ParsedField[];
    entries: Uint8Array[];
    byteLength: number;
}

function parseKeyString(text: string): ParsedKeyString {
    const bytes = base32ToBytes(text);
    const end = bytes.length - CHECKSUM_SIZE;
    const fields: ParsedField[] = [];
    const entries: Uint8Array[] = [];
    let offset = 0;
    const take = (name: string, size: number, show: (part: Uint8Array) => string): Uint8Array => {
        if (size < 1 || offset + size > end) {
            throw new Error(`the field "${name}" (${size} bytes at offset ${offset}) does not fit before the checksum at offset ${end}`);
        }
        const part = bytes.subarray(offset, offset + size);
        fields.push({ name, offset, size, value: show(part) });
        offset += size;
        return part;
    };
    const number = (part: Uint8Array): number => part.reduce((value, byte) => value * 256 + byte, 0);
    const asNumber = (part: Uint8Array): string => String(number(part));

    const kind = take('kind of the string', 1, part => `0x${bytesToHex(part)} (${part[0] === KIND_PUBLIC_KEY ? 'public key' : part[0] === KIND_SECRET ? 'secret' : 'unknown'})`)[0];
    if (kind !== KIND_PUBLIC_KEY && kind !== KIND_SECRET) {
        throw new Error(`unknown kind 0x${kind.toString(16)}`);
    }
    // what a key of this string is called: the public key or the secret
    const what = kind === KIND_PUBLIC_KEY ? 'public key' : 'secret';
    const version = take('format version', 1, part => `${part[0]} (${part[0] === 1 ? 'one key of a single scheme' : part[0] === 2 ? 'one key for each part of a hybrid scheme' : 'unknown'})`)[0];
    const nameLength = take('length of the scheme name', 1, part => `${part[0]} bytes`)[0];
    const scheme = bytesToUtf8(take('scheme name', nameLength, bytesToUtf8));
    if (version === 1) {
        const keyLength = number(take(`length of the ${scheme} ${what}`, LENGTH_SIZE, part => `${number(part)} bytes`));
        entries.push(take(`${scheme} ${what}`, keyLength, bytesToHex));
    } else if (version === 2) {
        // the keys follow one another in the order of the parts in the scheme name
        const parts = scheme.split('+');
        const count = take(`number of keys in the ${what}`, 1, asNumber)[0];
        for (let i = 0; i < count; i++) {
            const part = parts[i] ?? `part ${i + 1}`;
            const entryLength = number(take(`length of the ${part} ${what}`, LENGTH_SIZE, bytes => `${number(bytes)} bytes`));
            entries.push(take(`${part} ${what}`, entryLength, bytesToHex));
        }
    } else {
        throw new Error(`unknown format version ${version}`);
    }
    if (offset !== end) {
        throw new Error(`${end - offset} bytes are left between the last field and the checksum`);
    }
    const given = bytes.subarray(end);
    const computed = sha256(sha256(bytes.subarray(0, end))).subarray(0, CHECKSUM_SIZE);
    const matches = bytesToHex(given) === bytesToHex(computed);
    fields.push({ name: 'checksum of all bytes before it', offset: end, size: CHECKSUM_SIZE, value: `${bytesToHex(given)} (${matches ? 'matches' : `does not match, computed ${bytesToHex(computed)}`})` });
    if (!matches) {
        printFields(text, bytes.length, fields);
        throw new Error('the checksum does not match: the string is incomplete or changed');
    }
    return { kind, fields, entries, byteLength: bytes.length };
}

function printFields(text: string, byteLength: number, fields: ParsedField[]): void {
    print(`String length: ${text.length} characters`);
    print(`Byte length:   ${byteLength} bytes`);
    const width = Math.max(...fields.map(field => field.name.length)) + 2;
    print(`${'offset'.padEnd(8)}${'bytes'.padEnd(7)}${'what it is'.padEnd(width)}value`);
    for (const field of fields) {
        print(`${String(field.offset).padEnd(8)}${String(field.size).padEnd(7)}${field.name.padEnd(width)}${field.value}`);
    }
}

function printParsed(text: string): void {
    let parsed: ParsedKeyString;
    try {
        parsed = parseKeyString(text);
    } catch (error) {
        fail(`--parse cannot read the string: ${error instanceof Error ? error.message : String(error)}`);
    }
    printFields(text, parsed.byteLength, parsed.fields);

    // The SDK reads the same string; the two readings must agree
    try {
        if (parsed.kind === KIND_PUBLIC_KEY) {
            const key = decodePublicKey(text);
            if (key.publickey.length !== parsed.entries.length || !key.publickey.every((part, index) => part === bytesToBase32(parsed.entries[index]))) {
                fail('The fields read here are not the public key the SDK reads from the same string');
            }
            print('SDK reading:   the same public key');
            printKey(key, false);
        } else {
            const secret = decodeSecret(text);
            print('SDK reading:   accepted as a secret string');
            printKey(keyPairOf(secret.keysecret, secret.scheme), false);
        }
    } catch (error) {
        fail(`The fields were read here, but the SDK refuses the string: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function verifyKeyPair(key: TxSignParam): Promise<void> {
    const testMessage = `streembit key check ${new Date().toISOString()}`;
    const testMessageHex = Buffer.from(testMessage, 'utf8').toString('hex');
    if (!verify(testMessageHex, await sign(testMessageHex, key))) {
        fail('Key pair verification failed: signature does not verify with the derived public key');
    }
}

function printKey(key: SignerPublicKey | TxSignParam, includePrivate: boolean): void {
    if (includePrivate && 'keysecret' in key) {
        print(`Private key: ${encodeSecret(key)}`);
    }
    print(`Public key:  ${encodePublicKey(key)}`);
    print(`Address:     ${createUserAddress(key)}`);
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));

    if (args.parse !== undefined) {
        printParsed(args.parse);
        return;
    }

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

    const key = createKeyPair(walletSchemeOf());
    await verifyKeyPair(key);
    printKey(key, true);
}

main().catch(error => fail(error instanceof Error ? error.message : String(error)));
