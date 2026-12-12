

// APPNOTE: Contracts can be either:
// 1. Event-driven contracts using the global event bus
// 2. Plain JavaScript with dependency injection (-di.js files)
// 3. Compiled from TypeScript (.ts -> .js) for import-based contracts

/**
 * ContractEngine.ts
 * Calls contracts and returns their operations
 *
 * Event bus for contract service calls is now managed centrally by EventBus service.
 */

import * as path from 'path';
import { pathToFileURL } from 'url';
import * as fs from 'fs';
import { ContractCallTransaction, ContractMetadata, NSkey, ContractExecutionResult, ContractMethodResult, type BootstrapCallTx } from 'streembit-bc-types';
import { get } from '../../storage/index';
import * as storage from '../../storage/index';
import { logger } from '../../common/util/logger';
import { getBalance } from '../account/Account';
import { dec } from '../../common/services/decimal';
import { verify, isPublicKey, encodePublicKey, decodePublicKey, isBitcoinAddress, publicKeyOwnsAddress, createUserAddress, type BitcoinNetwork } from 'streembit-bc-sdk';
import { encodeDeterministicJSON, decodeDeterministic } from 'streembit-bc-sdk';
import { blake2b256, bytesToHex } from 'streembit-bc-sdk';
import * as sdk from 'streembit-bc-sdk';
import * as registry from '../../common/services/registry';
import { verifyANSignature, accountableNodeIdOfAddress, accountableNodeKeyOfAddress, activeValidatorKeys, validatorKeyOfAddress, isActiveAccountableNodeKey } from '../../common/services/registry';
import type {
    ContractStorageGetPayload,
    ContractCryptoVerifyPayload,
    ContractCryptoHashPayload,
    ContractAccountGetBalancePayload,
    ContractMathDecimalPayload,
    ContractMathBinaryPayload,
    ContractEncodingToJsonPayload,
    ContractTXValidateSigPayload,
    ContractAddressIsBitcoinAddressPayload,
    ContractAddressOwnsAddressPayload,
    ContractRegistryVerifyANSignaturePayload,
    ContractRegistryAccountableNodeIdOfAddressPayload,
    ContractRegistryValidatorKeyOfAddressPayload,
    ContractRegistryIsActiveAccountableNodeKeyPayload,
    ContractAddressOfPublicKeyPayload,
    ContractCryptoIsPublicKeyPayload,
    ContractCryptoPublicKeyStringPayload,
    ContractCryptoPublicKeyOfStringPayload,
    ContractHostCallPayload,
    ContractRegistryAccountableNodeKeyOfAddressPayload,
    ContractRegistryActiveValidatorKeysPayload
} from 'streembit-bc-events';


/** The modules whose functions a contract may call by name through contract:host.call, by the first part of the name */
const contractModules: Record<string, Record<string, unknown>> = { sdk, registry };

export async function Execute(tx: ContractCallTransaction | BootstrapCallTx): Promise<ContractExecutionResult> {
    try {
        // 1. Get contract metadata
        const metaKey = NSkey.accountMeta(tx.to);
        const metaBytes = await get(metaKey);
        if (!metaBytes) {
            throw new Error(`Contract not found at address: ${tx.to}`);
        }

        const metadata: ContractMetadata = JSON.parse(new TextDecoder().decode(metaBytes));
        const { cid, versions, filePath } = metadata;

        // Find active version
        const activeVersion = versions.find((v) => v.active === true);
        if (!activeVersion) {
            throw new Error(`No active version for contract ${cid}`);
        }

        const { version, codeHash, sandboxHash } = activeVersion;

        logger.debug(`Fetched contract metadata for ${tx.to} cid: ${cid} version: ${version} from ${filePath}`);
        logger.debug(`Metadata codeHash: ${codeHash})`);
        logger.debug(`Metadata sandboxHash: ${sandboxHash}`);

        // 2. Load code from CODE_BYTES namespace
        const codeBytes = await get(NSkey.contractCodeBytes(codeHash, version.toString()));
        const sandboxBytes = await get(NSkey.contractSandboxBytes(sandboxHash, version.toString()));

        if (!codeBytes) {
            throw new Error(`Code not found for contract ${cid} version ${version} hash ${codeHash}`);
        }

        if (!sandboxBytes) {
            throw new Error( `Sandbox not found for contract ${cid} version ${version} hash ${sandboxHash}`);
        }

        const codeBuffer = Buffer.from(codeBytes);
        const sandboxBuffer = Buffer.from(sandboxBytes);

        // 3. Decode deterministic encoding
        const contractCode = decodeDeterministic(codeBuffer);
        const sandboxCode = decodeDeterministic(sandboxBuffer);

        // 4. Verify integrity
        const actualCodeHash = bytesToHex(blake2b256(Buffer.from(contractCode)));
        logger.debug(`Actual contract code hash: ${actualCodeHash}`);

        const actualSandboxHash = bytesToHex(blake2b256(Buffer.from(sandboxCode)));
        logger.debug(`Actual sandbox code hash: ${actualSandboxHash}`);

        if (actualCodeHash !== codeHash) {
            throw new Error(`Contract code integrity violation for code hash: expected ${codeHash}, got ${actualCodeHash}`);
        }

        if (actualSandboxHash !== sandboxHash) {
            throw new Error(`Sandbox code integrity violation for sandbox hash: expected ${sandboxHash}, got ${actualSandboxHash}`);
        }

        // 5. Write to temporary files for dynamic import. Node caches a module by its path, so both files are
        //    named by their hash: the sandbox under .temp/<sandboxHash>/sandbox.js and the contract under
        //    .temp/<sandboxHash>/contracts/contract-<codeHash>.js, where its import of '../sandbox' resolves
        //    to the sandbox it was deployed with. A contract upgraded to a new sandbox then runs the new
        //    sandbox on every node, whether the node loaded the old one before or not. A file whose name
        //    carries the hash of its verified content is written once.
        const sandboxDir = path.join(process.cwd(), '.temp', sandboxHash);
        const tempDir = path.join(sandboxDir, 'contracts');
        fs.mkdirSync(tempDir, { recursive: true });

        const contractPath = path.join(tempDir, `contract-${codeHash}.js`);
        const sandboxPath = path.join(sandboxDir, 'sandbox.js');

        if (!fs.existsSync(sandboxPath)) {
            fs.writeFileSync(sandboxPath, sandboxCode, 'utf-8');
        }
        if (!fs.existsSync(contractPath)) {
            fs.writeFileSync(contractPath, contractCode, 'utf-8');
        }

        // 6. Dynamic import
        const contractUrl = pathToFileURL(contractPath).href;

        logger.debug(`Executing contract at ${tx.to} method: ${tx.method} (cid: ${cid}, codeHash: ${codeHash})`);

        let contractModule: any;
        contractModule = await import(contractUrl);

        // 7. Decode params
        const params = JSON.parse(Buffer.from(tx.data, 'hex').toString('utf-8'));

        // 8. Execute contract method
        const method = contractModule[tx.method];
        if (!method || typeof method !== 'function') {
            throw new Error(`Method '${tx.method}' not found in contract`);
        }

        const contractResult: ContractMethodResult = await method(tx, params, cid);

        // A contract reports failure by returning success: false rather than throwing.
        if (!contractResult || contractResult.success !== true) {
            const reason = contractResult?.error ?? 'Contract method reported failure';
            logger.error(`Contract ${tx.to}.${tx.method} failed: ${reason}`);
            return { ops: [], balanceChanges: [], result: null, success: false, error: reason };
        }

        if (!Array.isArray(contractResult.ops) || !Array.isArray(contractResult.balanceChanges)) {
            throw new Error(`Contract ${tx.to}.${tx.method} returned a malformed result`);
        }

        logger.debug(`Contract ${tx.to}.${tx.method} executed successfully`, {
            ops: contractResult.ops.length
        });

        return {
            ops: contractResult.ops,
            balanceChanges: contractResult.balanceChanges,
            result: contractResult.result,
            success: true
        };

    } catch (error: any) {
        logger.error(`Contract execution error: ${error.message}`);
        return {
            ops: [],
            balanceChanges: [],
            result: null,
            success: false,
            error: error.message
        };
    }
}

/**
 * Initialize contract service handlers
 * These handlers respond to smart contract service requests via the event bus
 */
export function initializeContractServiceHandlers(): void {
    const eventBus = require('streembit-bc-events').default;
    const { EVENTS } = require('streembit-bc-events');
    const { validateTransactionSignatures } = require('../transaction/validators/signatureValidator');
    const { blake2b256 } = require('streembit-bc-sdk');

    // Storage handlers
    eventBus.on(EVENTS.CONTRACT_STORAGE_GET, async ({ requestId, key }: ContractStorageGetPayload) => {
        try {
            const value = await storage.get(key);
            eventBus.emit(`response.${requestId}`, {
                success: true,
                data: value ? new TextDecoder().decode(value) : null
            });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    // Crypto handlers
    eventBus.on(EVENTS.CONTRACT_CRYPTO_VERIFY, async ({ requestId, data, signature, publicKey }: ContractCryptoVerifyPayload) => {
        try {
            // The envelope the SDK verifies: the contract's key and signatures, both carried themselves
            const result = verify(data, { keysource: publicKey.keysource, publickey: publicKey.publickey, scheme: publicKey.scheme, signature, signaturesource: 'signature' });
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_CRYPTO_HASH, async ({ requestId, data }: ContractCryptoHashPayload) => {
        try {
            const dataBuffer = typeof data === 'string' ? Buffer.from(data) : data;
            const result = blake2b256(dataBuffer);
            const resultHex = Buffer.from(result).toString('hex');
            eventBus.emit(`response.${requestId}`, { success: true, data: resultHex });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    // Account handlers
    eventBus.on(EVENTS.CONTRACT_ACCOUNT_GETBALANCE, async ({ requestId, address, asset }: ContractAccountGetBalancePayload) => {
        try {
            const balance = await getBalance(address, asset as any);
            eventBus.emit(`response.${requestId}`, { success: true, data: balance });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    // Math/Decimal handlers
    eventBus.on(EVENTS.CONTRACT_MATH_DECIMAL, async ({ requestId, value }: ContractMathDecimalPayload) => {
        try {
            const result = dec(value).toString();
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_MATH_ADD, async ({ requestId, a, b }: ContractMathBinaryPayload) => {
        try {
            const result = dec(a).plus(b).toString();
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_MATH_SUBTRACT, async ({ requestId, a, b }: ContractMathBinaryPayload) => {
        try {
            const result = dec(a).minus(b).toString();
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_MATH_MULTIPLY, async ({ requestId, a, b }: ContractMathBinaryPayload) => {
        try {
            const result = dec(a).mul(b).toString();
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_MATH_DIVIDE, async ({ requestId, a, b }: ContractMathBinaryPayload) => {
        try {
            const result = dec(a).div(b).toString();
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_MATH_COMPARE, async ({ requestId, a, b }: ContractMathBinaryPayload) => {
        try {
            const decA = dec(a);
            const decB = dec(b);
            let result = 0;
            if (decA.gt(decB)) result = 1;
            else if (decA.lt(decB)) result = -1;
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    // Encoding handlers
    eventBus.on(EVENTS.CONTRACT_ENCODING_TOJSON, async ({ requestId, data }: ContractEncodingToJsonPayload) => {
        try {
            const resultString = encodeDeterministicJSON(data, { asString: true });
            eventBus.emit(`response.${requestId}`, { success: true, data: resultString });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_ENCODING_ENCODEDETERMINISTIC, async ({ requestId, data }: any) => {
        try {
            const { encodeDeterministic } = require('streembit-bc-sdk');
            const result = encodeDeterministic(data);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    eventBus.on(EVENTS.CONTRACT_ENCODING_DECODEDETERMINISTIC, async ({ requestId, data }: any) => {
        try {
            const { decodeDeterministic } = require('streembit-bc-sdk');
            const result = decodeDeterministic(data);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    // Transaction validation handlers
    eventBus.on(EVENTS.CONTRACT_TRANSACTION_VALIDATESIGNATURES, async ({ requestId, transaction }: ContractTXValidateSigPayload) => {
        try {
            logger.debug('[ContractEngine] Validating transaction signatures for contract service');
            const result = validateTransactionSignatures(transaction);
            logger.debug(`[ContractEngine] Signature validation result: valid=${result.valid}`);

            // Standard pattern: return direct value (true) or throw error
            if (!result.valid) {
                throw new Error(result.error?.message || 'Signature validation failed');
            }

            eventBus.emit(`response.${requestId}`, {
                success: true,
                data: true
            });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    // Address handlers - the format of a payment address on another chain, syntax only, answered by the SDK
    eventBus.on(EVENTS.CONTRACT_ADDRESS_ISBITCOINADDRESS, async ({ requestId, address, network }: ContractAddressIsBitcoinAddressPayload) => {
        try {
            const result = isBitcoinAddress(address, network as BitcoinNetwork);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, {
                success: false,
                error: error.message
            });
        }
    });

    // The SBRIT address of a public key: true when the key derives to the address, answered by the SDK
    eventBus.on(EVENTS.CONTRACT_ADDRESS_OWNSADDRESS, async ({ requestId, address, publicKey }: ContractAddressOwnsAddressPayload) => {
        try {
            const result = publicKeyOwnsAddress(address, publicKey);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error.message });
        }
    });

    // The Accountable Node signature check, answered by the registry: the one place that resolves the Accountable Node key
    eventBus.on(EVENTS.CONTRACT_REGISTRY_VERIFYANSIGNATURE, async ({ requestId, transaction }: ContractRegistryVerifyANSignaturePayload) => {
        try {
            await verifyANSignature(transaction);
            eventBus.emit(`response.${requestId}`, { success: true, data: true });
        } catch (error: any) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error.message });
        }
    });

    // The lookups of the Accountable Node keys and of the ACTIVE validators, answered by the registry's functions of the same name
    eventBus.on(EVENTS.CONTRACT_REGISTRY_ACCOUNTABLENODEIDOFADDRESS, async ({ requestId, address }: ContractRegistryAccountableNodeIdOfAddressPayload) => {
        try {
            const result = await accountableNodeIdOfAddress(address);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    eventBus.on(EVENTS.CONTRACT_REGISTRY_ACCOUNTABLENODEKEYOFADDRESS, async ({ requestId, nodeId, address }: ContractRegistryAccountableNodeKeyOfAddressPayload) => {
        try {
            const result = await accountableNodeKeyOfAddress(nodeId, address);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    eventBus.on(EVENTS.CONTRACT_REGISTRY_ACTIVEVALIDATORKEYS, async ({ requestId }: ContractRegistryActiveValidatorKeysPayload) => {
        try {
            const result = await activeValidatorKeys();
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    eventBus.on(EVENTS.CONTRACT_REGISTRY_VALIDATORKEYOFADDRESS, async ({ requestId, validatorId, address }: ContractRegistryValidatorKeyOfAddressPayload) => {
        try {
            const result = await validatorKeyOfAddress(validatorId, address);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    eventBus.on(EVENTS.CONTRACT_REGISTRY_ISACTIVEACCOUNTABLENODEKEY, async ({ requestId, publicKey }: ContractRegistryIsActiveAccountableNodeKeyPayload) => {
        try {
            const result = await isActiveAccountableNodeKey(publicKey);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    // The SBRIT address of a public key, answered by the SDK
    eventBus.on(EVENTS.CONTRACT_ADDRESS_OFPUBLICKEY, async ({ requestId, publicKey }: ContractAddressOfPublicKeyPayload) => {
        try {
            const result = createUserAddress(publicKey);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    // A public key is carried itself and well formed for its scheme, answered by the SDK
    eventBus.on(EVENTS.CONTRACT_CRYPTO_ISPUBLICKEY, async ({ requestId, publicKey }: ContractCryptoIsPublicKeyPayload) => {
        try {
            const result = isPublicKey(publicKey);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    // The one string of a public key, answered by the SDK; a key that is not well formed fails
    eventBus.on(EVENTS.CONTRACT_CRYPTO_PUBLICKEYSTRING, async ({ requestId, publicKey }: ContractCryptoPublicKeyStringPayload) => {
        try {
            const result = encodePublicKey(publicKey);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    // The public key of its public key string, answered by the SDK; a string that is cut off, changed or not a public key string fails
    eventBus.on(EVENTS.CONTRACT_CRYPTO_PUBLICKEYOFSTRING, async ({ requestId, publicKeyString }: ContractCryptoPublicKeyOfStringPayload) => {
        try {
            const result = decodePublicKey(publicKeyString);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    // A host function called by its name, <module>.<function>, with the arguments in their order; an unknown name fails
    eventBus.on(EVENTS.CONTRACT_HOST_CALL, async ({ requestId, name, args }: ContractHostCallPayload) => {
        try {
            const [moduleName, functionName] = name.split('.');
            const fn = contractModules[moduleName]?.[functionName];
            if (typeof fn !== 'function') {
                throw new Error(`Unknown host function: ${name}`);
            }
            const result = await fn(...args);
            eventBus.emit(`response.${requestId}`, { success: true, data: result });
        } catch (error) {
            eventBus.emit(`response.${requestId}`, { success: false, error: error instanceof Error ? error.message : String(error) });
        }
    });

    logger.debug('Contract service handlers initialized');
}
