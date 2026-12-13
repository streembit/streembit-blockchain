/**
 * Shared utilities for ALL smart contracts
 * Uses centralized vendor event bus for communication with host
 */

import eventBus from 'streembit-bc-events';
import { NSkey } from 'streembit-bc-types';
import type { SignerPublicKey } from 'streembit-bc-types';

/**
 * Core service caller - handles all event-based communication
 */
async function callService(service: string, operation: string, data: any, timeoutMs: number = 5000): Promise<any> {
    const requestId = `${Date.now()}_${Math.random().toString(36).substring(7)}`;

    return new Promise((resolve, reject) => {
        let handler: ((response: any) => void) | undefined;

        const timeout = setTimeout(() => {
            if (handler) {
                (eventBus.off as any)(`response.${requestId}`, handler);
            }
            reject(new Error(`Timeout: ${service}.${operation}`));
        }, timeoutMs);

        handler = (response: any) => {
            clearTimeout(timeout);
            if (response.success) {
                resolve(response.data);
            } else {
                reject(new Error(response.error || `${service}.${operation} failed`));
            }
        };

        (eventBus.once as any)(`response.${requestId}`, handler);
        (eventBus.emit as any)(`contract:${service}.${operation}`, { requestId, ...data });
    });
}

/**
 * Call a host function by its name, <module>.<function>, with its arguments in their order. The contract engine
 * calls the named function and answers with its result; an unknown name fails.
 */
async function call<T>(name: string, ...args: unknown[]): Promise<T> {
    return callService('host', 'call', { name, args });
}

/**
 * Make a namespaced request ID if needed for debugging
 * Note: contractId and contractMethod would need to be injected or passed
 */
function makeRequestId(contractId: string, contractMethod: string): string {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(7);
    return `${contractId}:${contractMethod}:${timestamp}:${random}`;
}

/**
 * Storage service facade
 * Smart contracts can only READ from storage, not write
 */
export const storage = {
    get: (key: string): Promise<string | null> => callService('storage', 'get', { key })
};

/**
 * Crypto service facade
 * Smart contracts can verify signatures and hash data, but cannot sign (no private keys in contracts).
 * A public key is the key object (the scheme and its keys); a signature is the list of the scheme's signatures.
 */
export const crypto = {
    verify: (data: any, signature: string[], publicKey: SignerPublicKey): Promise<boolean> =>
        callService('crypto', 'verify', { data, signature, publicKey }),
    hash: (data: any): Promise<string> => callService('crypto', 'hash', { data }),
    /** True when the public key is carried itself and is well formed for its scheme */
    isPublicKey: (publicKey: SignerPublicKey): Promise<boolean> =>
        callService('crypto', 'isPublicKey', { publicKey }),
    /** The public key as its one string, which carries its scheme: equal strings are the same key. Fails for a key that is not well formed. */
    publicKeyString: (publicKey: SignerPublicKey): Promise<string> =>
        callService('crypto', 'publicKeyString', { publicKey }),
    /** The public key of its public key string, the one string a person handles. Fails for a string that is cut off, changed or not a public key string. */
    publicKeyOfString: (publicKeyString: string): Promise<SignerPublicKey> =>
        callService('crypto', 'publicKeyOfString', { publicKeyString })
};

/**
 * Account service facade
 * Smart contracts can query account balances (read-only)
 */
export const account = {
    getBalance: (address: string, asset: string): Promise<string> =>
        callService('account', 'getBalance', { address, asset })
};

/**
 * Math/Decimal service facade
 * Provides deterministic decimal arithmetic for financial calculations
 */
export const math = {
    decimal: (value: string): Promise<string> => callService('math', 'decimal', { value }),
    add: (a: string, b: string): Promise<string> => callService('math', 'add', { a, b }),
    subtract: (a: string, b: string): Promise<string> => callService('math', 'subtract', { a, b }),
    multiply: (a: string, b: string): Promise<string> => callService('math', 'multiply', { a, b }),
    divide: (a: string, b: string): Promise<string> => callService('math', 'divide', { a, b }),
    compare: (a: string, b: string): Promise<number> => callService('math', 'compare', { a, b })
};

/**
 * Encoding utilities
 * Smart contracts can serialize data to deterministic JSON and encode/decode strings deterministically
 */
export const encoding = {
    toJSON: (data: any): Promise<string> => callService('encoding', 'toJSON', { data }),
    encodeDeterministic: (data: string): Promise<Uint8Array> => callService('encoding', 'encodedeterministic', { data }),
    decodeDeterministic: (data: Uint8Array): Promise<string> => callService('encoding', 'decodedeterministic', { data })
};

/**
 * Transaction validation utilities
 * Smart contracts can validate transaction signatures
 */
export const transaction = {
    validateSignatures: (tx: any): Promise<boolean> => callService('transaction', 'validateSignatures', { transaction: tx })
};

/**
 * Address service facade
 * A contract that settles against a payment on another chain checks the payment address format here, and a
 * contract that credits an address named in a signed statement checks that the signer's key owns it; both
 * checks are deterministic, answered by the SDK
 */
export const address = {
    isBitcoinAddress: (value: string, network: string): Promise<boolean> =>
        callService('address', 'isBitcoinAddress', { address: value, network }),
    ownsAddress: (value: string, publicKey: SignerPublicKey): Promise<boolean> =>
        callService('address', 'ownsAddress', { address: value, publicKey }),
    /** True when the value is a valid SBRIT address */
    isAddress: (value: string): Promise<boolean> =>
        call<boolean>('sdk.validateAddress', value),
    /** The SBRIT address of a public key */
    ofPublicKey: (publicKey: SignerPublicKey): Promise<string> =>
        callService('address', 'ofPublicKey', { publicKey })
};


/**
 * NSKey utilities for key generation
 * Uses typed namespace key builders from streembit-bc-types package
 */
export const keys = {
    accountBalance: NSkey.accountBalance,
    accountSequence: NSkey.accountSequence,
    accountMeta: NSkey.accountMeta,
    contractState: NSkey.contractState,
    contractPolicy: (cid: string, param: string): string => NSkey.contractState(cid, `policy/${param}`)
};

/**
 * Export main utility function for custom service calls
 */
export { callService, call, makeRequestId };

/**
 * Registry service facade: the Accountable Node signature check, answered by the node's registry
 * (one signature, by the ACTIVE Accountable Node's key, or by the bootstrap policy's Accountable Node on a
 * BOOTSTRAP_CALL; the signature verified). Throws on failure.
 */
export async function verifyANSignature(tx: any): Promise<void> {
    await callService('registry', 'verifyANSignature', { transaction: tx });
}

/**
 * Registry service facade: the lookups of the Accountable Node keys and of the ACTIVE validators, answered by
 * the node's registry (the one implementation the node itself uses). A contract never reads another
 * participant's keys from storage; it asks here.
 */
export const registry = {
    /** The ID of the ACTIVE Accountable Node that has a registered key owning the address; null when none */
    accountableNodeIdOfAddress: (address: string): Promise<string | null> =>
        callService('registry', 'accountableNodeIdOfAddress', { address }),
    /** The registered key of the Accountable Node that owns the address; null when the node or such a key does not exist */
    accountableNodeKeyOfAddress: (nodeId: string, address: string): Promise<SignerPublicKey | null> =>
        callService('registry', 'accountableNodeKeyOfAddress', { nodeId, address }),
    /** The public keys of the ACTIVE validators */
    activeValidatorKeys: (): Promise<SignerPublicKey[]> =>
        callService('registry', 'activeValidatorKeys', {}),
    /** The registered key of the validator that owns the address; null when the validator or such a key does not exist */
    validatorKeyOfAddress: (validatorId: string, address: string): Promise<SignerPublicKey | null> =>
        callService('registry', 'validatorKeyOfAddress', { validatorId, address }),
    /** True when the public key is a registered key of an ACTIVE Accountable Node */
    isActiveAccountableNodeKey: (publicKey: SignerPublicKey): Promise<boolean> =>
        callService('registry', 'isActiveAccountableNodeKey', { publicKey })
};
