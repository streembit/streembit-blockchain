/**
 * Contract deployment transaction creator
 * Creates and signs contract deployment transactions (TxType.CONTRACT)
 *
 * NOTE: This is for deploying NEW contracts post-genesis, not genesis contracts.
 * Genesis contracts use TxType.CONTRACT_GENESIS.
 */

import { TxCreator, CreateTxParams } from './TxCreator';

// Import types
import {
    ContractTx,
    TxType,
    TransactionSignature,
    ContractLocation,
    TxSignParam,
    ContractVersion,
    ContractFiles
} from 'streembit-bc-types';

import { AssetId } from 'streembit-bc-types';
import { SBRIT_FEE_AMOUNT } from 'streembit-bc-types';

// Import services
import { ChainId, Version } from '../../../common/services/config';
import { getSequence } from '../../account/Account';
import { createContractAddress } from 'streembit-bc-sdk';

// Extended params interface for contract deployment
export interface ContractDeployParams extends CreateTxParams {
    contractCodePath: string;   // Path to contract code file (e.g., 'dist/node/smart-contracts/validators/validator_v1.js')
    sandboxCodePath: string;    // Path to sandbox code file (e.g., 'dist/node/smart-contracts/sandbox.js')
    init?: any;                 // Initialization parameters
    location?: ContractLocation; // Defaults to FS
}

export class ContractTxCreator extends TxCreator {

    /**
     * Create a contract deployment transaction
     * Deploys a new contract to the blockchain
     * Follows Genesis.ts pattern for contract code handling
     */
    async createTx(params: ContractDeployParams): Promise<ContractTx> {

        // Make sure the defaults are set, asset exists and SBRIT
        params.asset = AssetId.SBRIT;
        params.location = ContractLocation.FS

        // Base validation
        this.validateBaseParams(params);

        // Validate contract deployment specific fields
        this.validateContractDeployParams(params);

        // Validate key pair
        this.validateKeyPair(params.publickey as string, params.privatekey as string);

        // Validate signer owns from address (fail fast before expensive operations)
        this.validatePublicKeyOwnsFromAddress(params.from, params.publickey as string);

        // Get chain ID from config service
        const chainid = ChainId();

        // The contract code and the static sandbox, encoded and hashed
        const { codeHash, sandboxHash, codeHex, sandboxHex } = this.readContractCode(params.contractCodePath);

        // Generate timestamp and salt
        const timestamp = Date.now();
        const salt = this.generateSalt(params.from);

        // Fetch current sequence from blockchain state and increment
        const currentSequence = await getSequence(params.from);
        const sequence = currentSequence + 1;

        // User provides contractCodePath (e.g., dist/node/smart-contracts/validators/validator_v1.js)
        const filePath = params.contractCodePath;
  
        // Validate prefix (createContractAddress will also validate, but fail fast here)
        if (!filePath.startsWith('dist/node/smart-contracts/')) {
            throw new Error( `Contract path must start with dist/node/smart-contracts/ - got: ${filePath}`);
        }

        if (!this.isValidContractFile(filePath)) {
            throw new Error(`Contract file path must match a ContractFiles enum. File path: ${filePath} is not valid`);
        }

        // Extract deployer public key
        const deployerPubKey = params.publickey as string;

        // Create path-based CID (enables upgrades while keeping same CID)
        const contractAddress = createContractAddress(filePath, deployerPubKey, chainid);

        // Initialize empty signature array
        const txSignature: TransactionSignature[] = [];

        // Determine location (default to FS)
        const location = params.location || ContractLocation.FS;

        // Create initial version entry (v1)
        const initialVersion: ContractVersion = {
            version: 1,
            codeHash: codeHash,
            sandboxHash: sandboxHash,
            deployedAt: timestamp,
            deployer: params.from,
            active: true
        };

        // Create the transaction object
        const transaction: ContractTx = {
            version: Version(),
            chainId: chainid,
            type: TxType.CONTRACT,
            from: params.from,
            to: contractAddress,  // Contract address derived from filePath
            amount: '0',  // Contract deployment has no transfer amount
            asset: AssetId.SBRIT,  // Always SBRIT
            sequence: sequence,
            timestamp: timestamp,
            salt: salt,
            // The fixed protocol fee; it goes to the attester named in the block header
            fee: {
                amount: SBRIT_FEE_AMOUNT,
                asset: AssetId.SBRIT
            },
            signature: txSignature,
            // Contract-specific fields
            codeHash: codeHash,
            sandboxHash: sandboxHash,
            cid: contractAddress,  // Contract ID is the derived address
            location: location,
            code: codeHex,
            sandbox: sandboxHex,
            contractVersion: [initialVersion]  // Version history starts with v1
        };

        // Add filePath (not in types but needed for metadata)
        (transaction as any).filePath = filePath;

        // Sign the transaction
        const signParam: TxSignParam = {
            publickey: params.publickey as string,
            privatekey: params.privatekey as string
        };

        const signedTx = await this.signTransaction(transaction, [signParam]) as ContractTx;

        return signedTx;
    }

    private isValidContractFile(value: string): value is ContractFiles {
        return Object.values(ContractFiles).includes(value as ContractFiles);
    }

    /**
     * Validate contract deployment specific parameters
     */
    private validateContractDeployParams(params: ContractDeployParams): void {
        // Validate contractCodePath field (REQUIRED)
        if (!params.contractCodePath || params.contractCodePath.trim().length === 0) {
            throw new Error('Contract code path is required');
        }

        // Validate location if provided
        if (params.location !== undefined) {
            if (params.location !== ContractLocation.FS && params.location !== ContractLocation.VM) {
                throw new Error(`Invalid location: ${params.location}. Must be '${ContractLocation.FS}' or '${ContractLocation.VM}'`);
            }
        }

        // Amount must be '0' or empty for contract deployment
        if (params.amount && params.amount !== '0') {
            throw new Error('Contract deployment amount must be 0');
        }

        // Asset must be SBRIT
        if (params.asset && params.asset !== AssetId.SBRIT) {
            throw new Error('Contract deployment must use SBRIT asset');
        }
    }

}
