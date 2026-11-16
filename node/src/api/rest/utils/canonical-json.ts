import { encodeDeterministicJSON, bytesToUtf8, utf8ToBytes } from 'streembit-bc-sdk';

export function canonicalBuffer(value: unknown): Uint8Array {
    return encodeDeterministicJSON(value);
}

export function parseAndValidateCanonicalJson(raw: Buffer): { value: any; canonical: string } {
    if (!raw || raw.length === 0) {
        return { value: {}, canonical: encodeDeterministicJSON({}, { asString: true }) };
    }

    const text = bytesToUtf8(new Uint8Array(raw));
    let parsed: any;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error('ERR_INVALID_JSON');
    }

    const canonical = encodeDeterministicJSON(parsed, { asString: true });
    if (canonical !== text) {
        throw new Error('ERR_NONCANONICAL_JSON');
    }

    return { value: parsed, canonical };
}

export function emptyCanonicalBody(): { value: any; canonical: string } {
    const emptyObject = {};
    return { value: emptyObject, canonical: encodeDeterministicJSON(emptyObject, { asString: true }) };
}

export function stringToBuffer(value: string): Uint8Array {
    return utf8ToBytes(value);
}
