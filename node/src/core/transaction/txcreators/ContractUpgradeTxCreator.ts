/**
 * Contract upgrade transaction creator
 * Creates and signs contract upgrade transactions (TxType.CONTRACT_UPGRADE)
 *
 * Upgrades require M-of-N signatures from genesis keys (foundation multisig)
 * Maintains same CID while updating contract code
 */

import { TxCreator, CreateTxParams } from './TxCreator';

// Import types
import {
    ContractUpgradeTx,
    TxType,
    TxSignParam,
    ContractMetadata
} from 'streembit-bc-types';

import { AssetId } from 'streembit-bc-types';
import { SBRIT_FEE_AMOUNT } from 'streembit-bc-types';

// Import services
import { ChainId } from '../../../common/services/config';
import { bytesToHex, blake2b256 } from 'streembit-bc-sdk';
import { encodeDeterministic } from 'streembit-bc-sdk';
import { getSequence } from '../../account/Account';
import { get as storageGet } from '../../../storage/index';
import { NSkey } from 'streembit-bc-types';
import * as fs from 'fs';
import * as path from 'path';

// Extended params interface for contract upgrade
export interface ContractUpgradeParams extends CreateTxParams {
    contractCID: string;            // Contract CID to upgrade
    contractCodePath: string;       // Path to new contract code file
    sandboxCodePath: string;        // Path to new sandbox code file
    version: number;                // New version number
    publickeys: string[];           // Genesis public keys (M-of-N)
    privatekeys: string[];          // Genesis private keys (M-of-N)
}

export class ContractUpgradeTxCreator extends TxCreator {

    /**
     * Create a contract upgrade transaction
     * Requires M-of-N genesis signatures for authorization
     */
    async createTx(params: ContractUpgradeParams): Promise<ContractUpgradeTx> {
        // Validate upgrade specific fields
        this.validateUpgradeParams(params);

        // Validate genesis keys
        await this.validateSignerKeys(params.publickeys, params.privatekeys);

        // Validate at least one signer owns from address (any order allowed for multi-sig)
        let fromOwnerFound = false;
        const failedSigners: Array<{ publickey: string, derivedAddress?: string, error: string }> = [];

        for (const publickey of params.publickeys) {
            try {
                this.validatePublicKeyOwnsFromAddress(params.from, publickey);
                fromOwnerFound = true;
                break;
            } catch (e) {
                const error = e as Error;
                failedSigners.push({
                    publickey: publickey,
                    derivedAddress: (e as any).context?.derivedAddress || (e as any).context?.signerAddress,
                    error: error.message
                });
            }
        }
        if (!fromOwnerFound) {
            const details = failedSigners.map(s => `  - Public key: ${s.publickey.substring(0, 16)}... (derived address: ${s.derivedAddress || 'unknown'})`).join('\n');
            throw new Error(
                `None of the ${params.publickeys.length} genesis signers control the from address: ${params.from}\n` +
                `Failed signers:\n${details}`
            );
        }

        // Get chain ID from config service
        const chainid = ChainId();

        // Read new contract code files
        let newContractCode: string;
        let newSandboxCode: string;

        try {
            // Resolve absolute paths
            const contractCodeFullPath = path.isAbsolute(params.contractCodePath)
                ? params.contractCodePath
                : path.join(process.cwd(), params.contractCodePath);

            const sandboxCodeFullPath = path.isAbsolute(params.sandboxCodePath)
                ? params.sandboxCodePath
                : path.join(process.cwd(), params.sandboxCodePath);

            // Read files as UTF-8 strings
            newContractCode = fs.readFileSync(contractCodeFullPath, 'utf-8');
            newSandboxCode = fs.readFileSync(sandboxCodeFullPath, 'utf-8');
        } catch (error) {
            throw new Error(`Failed to read new contract files: ${(error as Error).message}`);
        }

        // Encode deterministically
        const encodedCode = encodeDeterministic(newContractCode);
        const encodedSandbox = encodeDeterministic(newSandboxCode);

        // Hash the encoded version
        const newCodeHash = bytesToHex(blake2b256(encodedCode));
        const newSandboxHash = bytesToHex(blake2b256(encodedSandbox));

        // Convert to hex for storage in transaction
        const codeHex = Buffer.from(encodedCode).toString('hex');
        const sandboxHex = Buffer.from(encodedSandbox).toString('hex');

        // Verify contract exists, validate version increment, and validate filePath
        const currentActiveVersion = await this.verifyUpgrade(params.contractCID, params.contractCodePath);

        // CRITICAL: Version must be incremented by EXACTLY 1
        if (params.version !== currentActiveVersion + 1) {
            throw new Error(
                `Version must increment by 1: new version=${params.version}, current=${currentActiveVersion}, expected=${currentActiveVersion + 1}`
            );
        }

        // Generate timestamp and salt
        const timestamp = Date.now();
        const salt = this.generateSalt(params.from);

        // Fetch current sequence from blockchain state and increment
        const currentSequence = await getSequence(params.from);
        const sequence = currentSequence + 1;

        // Create the upgrade transaction object
        const transaction: ContractUpgradeTx = {
            version: params.version,            // Contract version number (v2, v3, etc.) - shadows TransactionBase.version
            chainId: chainid,
            type: TxType.CONTRACT_UPGRADE,
            from: params.from,                  // Can be any genesis key holder
            to: params.contractCID,             // Contract CID to upgrade
            amount: '0',                        // No value transfer
            asset: AssetId.SBRIT,
            sequence: sequence,
            timestamp: timestamp,
            salt: salt,
            // The fixed protocol fee; it goes to the attester named in the block header
            fee: {
                amount: SBRIT_FEE_AMOUNT,
                asset: AssetId.SBRIT
            },
            signature: [],                      // Will be filled with M-of-N signatures
            // Upgrade-specific fields
            codeHash: newCodeHash,
            sandboxHash: newSandboxHash,
            code: codeHex,
            sandbox: sandboxHex
        } as any;  // Cast needed because version field shadows TransactionBase.version

        // Sign with M-of-N genesis keys
        const signParams: TxSignParam[] = params.publickeys.map((pubkey, index) => ({
            publickey: pubkey,
            privatekey: params.privatekeys[index]
        }));

        const signedTx = await this.signTransaction(transaction, signParams) as ContractUpgradeTx;

        return signedTx;
    }

    /**
     * Validate upgrade specific parameters
     */
    private validateUpgradeParams(params: ContractUpgradeParams): void {
        // Validate contract CID
        if (!params.contractCID || params.contractCID.trim().length === 0) {
            throw new Error('Contract CID is required');
        }

        // Validate contract code path
        if (!params.contractCodePath || params.contractCodePath.trim().length === 0) {
            throw new Error('Contract code path is required');
        }

        // Validate sandbox code path
        if (!params.sandboxCodePath || params.sandboxCodePath.trim().length === 0) {
            throw new Error('Sandbox code path is required');
        }

        // Validate version
        if (!params.version || !Number.isInteger(params.version) || params.version < 2) {
            throw new Error('Version must be an integer >= 2 (v1 is initial deployment)');
        }

        // Validate genesis keys arrays
        if (!params.publickeys || !Array.isArray(params.publickeys) || params.publickeys.length === 0) {
            throw new Error('Genesis public keys array is required');
        }

        if (!params.privatekeys || !Array.isArray(params.privatekeys) || params.privatekeys.length === 0) {
            throw new Error('Genesis private keys array is required');
        }

        if (params.publickeys.length !== params.privatekeys.length) {
            throw new Error('Public keys and private keys arrays must have same length');
        }

        // Amount must be '0'
        if (params.amount && params.amount !== '0') {
            throw new Error('Contract upgrade amount must be 0');
        }

        // Asset must be SBRIT
        if (params.asset && params.asset !== AssetId.SBRIT) {
            throw new Error('Contract upgrade must use SBRIT asset');
        }
    }

    /**
     * Validate the signer key pairs: no duplicates, and each public key matches its private key
     */
    private async validateSignerKeys(publickeys: string[], privatekeys: string[]): Promise<void> {

        // Check for duplicates
        const uniqueKeys = new Set(publickeys);
        if (uniqueKeys.size !== publickeys.length) {
            throw new Error('Duplicate public keys provided');
        }

        // Verify key pairs match (basic check)
        for (let i = 0; i < publickeys.length; i++) {
            this.validateKeyPair(publickeys[i], privatekeys[i]);
        }
    }

    /**
     * Verify contract exists on blockchain and return current active version number
     * Also validates that the upgrade is for the same contract file path
     * @param contractCID - Contract ID to upgrade
     * @param contractCodePath - File path for the upgrade (must match original deployment)
     * @returns Current active version number
     */
    private async verifyUpgrade(contractCID: string, contractCodePath: string): Promise<number> {
        const metaKey = NSkey.accountMeta(contractCID);
        const metaBytes = await storageGet(metaKey);

        if (!metaBytes) {
            throw new Error(`Contract not found at CID: ${contractCID}`);
        }

        // Parse metadata to verify it's a contract
        const metadata: ContractMetadata = JSON.parse(new TextDecoder().decode(metaBytes));
        if (metadata.type !== 'contract') {
            throw new Error(`Address ${contractCID} is not a contract (type: ${metadata.type})`);
        }

        // SECURITY: Validate filePath matches original deployment
        // This prevents upgrading a contract with code from a different contract file
        if (!metadata.filePath) {
            throw new Error(`Contract ${contractCID} has no filePath in metadata`);
        }

        if (metadata.filePath !== contractCodePath) {
            throw new Error(
                `Contract upgrade path mismatch: contract was deployed from '${metadata.filePath}' but upgrade is from '${contractCodePath}'`
            );
        }

        // Verify contract has version history
        if (!metadata.versions || !Array.isArray(metadata.versions)) {
            throw new Error(`Contract ${contractCID} has invalid version history`);
        }

        // Find current active version
        const activeVersion = metadata.versions.find((v) => v.active === true);
        if (!activeVersion) {
            throw new Error(`Contract ${contractCID} has no active version`);
        }

        // Return current active version number
        const currentVersion = typeof activeVersion.version === 'number'
            ? activeVersion.version
            : parseInt(activeVersion.version, 10);

        if (!Number.isInteger(currentVersion) || currentVersion < 1) {
            throw new Error(`Contract ${contractCID} has invalid active version: ${activeVersion.version}`);
        }

        return currentVersion;
    }
}
