/**
 * Base abstract class for transaction creators
 * Provides common functionality for all transaction types
 */

// Import types - all verified to exist
import {
    Transaction,
    TxType,
    TransactionSignature,
    TxSignParam,
    ContractFiles
} from 'streembit-bc-types';

// The SDK builds, signs and checks; this base class adapts the node's key-pair parameters to it
import { generateSalt as sdkGenerateSalt, validateKeyPair as sdkValidateKeyPair, getTxSignatures as sdkGetTxSignatures, SoftwareSigner, publicKeyOwnsAddress } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../../common/errors';
import { encodeDeterministic, bytesToHex, blake2b256 } from 'streembit-bc-sdk';
import * as fs from 'fs';
import * as path from 'path';

/** A contract's code and the static sandbox, deterministically encoded, as a deployment carries them */
export interface ContractCode {
    codeHash: string;
    sandboxHash: string;
    codeHex: string;
    sandboxHex: string;
}

// Transaction creation parameters - matches existing createTransaction params
export interface CreateTxParams {
    type: string;
    from: string;
    to: string;
    amount: string;
    publickey?: string;     // multisig contracts could have empty publickey as the TX will collect multiple signatures
    privatekey?: string;    // multisig contracts could have empty private key as the TX will collect multiple signatures
    asset: string;
    // Contract deploy fields
    codeHash?: string;
    initParamsHash?: string;
    data?: string;
    // Contract call fields
    method?: string;
    isMultisig?: boolean;
}


export abstract class TxCreator {

    // Abstract method each creator must implement
    abstract createTx(params: CreateTxParams): Promise<Transaction>;

    /**
     * Generate a unique salt for the transaction
     * Follows existing pattern from createTransaction
     */
    protected generateSalt(from: string): string {
        return sdkGenerateSalt(from);
    }

    /**
     * Validate public/private key pair
     * Follows existing pattern from createTransaction
     */
    protected validateKeyPair(publicKey: string, privateKey: string): void {
        let isValid: boolean;
        try {
            isValid = sdkValidateKeyPair(publicKey, privateKey);
        } catch (error) {
            throw new Error(`Invalid public or private keys, ${error as Error}`);
        }
        if (!isValid) {
            throw new Error('Invalid public or private keys, Error:  key validation failed');
        }
    }

    /**
     * Base validation that all transaction types need
     * Follows existing validation pattern from createTransaction
     */
    protected validateBaseParams(params: CreateTxParams): void {
        // Validate transaction type
        const isValidType = Object.values(TxType).includes(params.type as TxType);
        if (isValidType === false) {
            throw new Error('Invalid or missing transaction type');
        }

        // Validate asset
        if (params.asset === undefined || params.asset !== 'SBRIT') {
            throw new Error('Invalid or missing asset');
        }

        // Validate from address
        if (params.from === undefined || params.from === null || params.from.length === 0) {
            throw new Error('Invalid or missing from field');
        }

        // Validate to address
        if (params.to === undefined || params.to === null || params.to.length === 0) {
            throw new Error('Invalid or missing to field');
        }

        // Key validation logic:
        // - Multi-sig transactions: keys validated per-signer in ContractCallTxCreator
        // - Single-sig transactions: keys required in params for immediate signing (fail fast)
        if (!params.isMultisig) {
            // Validate public key
            if (params.publickey === undefined || params.publickey === null || params.publickey.length === 0) {
                throw new Error('Invalid or missing publickey field');
            }

            // Validate private key
            if (params.privatekey === undefined || params.privatekey === null || params.privatekey.length === 0) {
                throw new Error('Invalid or missing privatekey field');
            }
        }
    }

   
    /**
     * Sign a transaction
     * Follows existing signTX pattern
     */
    protected async signTransaction(tx: Transaction, signParams: TxSignParam[]): Promise<Transaction> {
        tx.signature = await this.getTxSignatures(tx, signParams);
        return tx;
    }

    /**
     * Detached signatures over the transaction's signing preimage, one per key pair.
     * The SDK signs through Signer objects, so each key pair is wrapped in a SoftwareSigner for the
     * duration of the call and disposed afterwards. Ownership of tx.from is checked by the creators
     * before signing, where it applies; the mint transaction has no owner of from by protocol.
     */
    protected async getTxSignatures(tx: Transaction, signParams: TxSignParam[]): Promise<TransactionSignature[]> {
        const signers = signParams.map(signer => new SoftwareSigner(signer.privatekey));
        try {
            return await sdkGetTxSignatures(tx, signers);
        } finally {
            for (const signer of signers) {
                signer.dispose();
            }
        }
    }

    /**
     * Read a contract file and the static sandbox, encode both deterministically (normalizes newlines, unicode)
     * and hash the encoded bytes, so the hashes match when the node decodes and hashes them during execution.
     * Shared by the deployment creators.
     */
    protected readContractCode(contractCodePath: string): ContractCode {
        const sandboxCodePath: string = ContractFiles.SANDBOX;
        let contractCode: string;
        let sandboxCode: string;
        try {
            const contractCodeFullPath = path.isAbsolute(contractCodePath) ? contractCodePath : path.join(process.cwd(), contractCodePath);
            const sandboxCodeFullPath = path.isAbsolute(sandboxCodePath) ? sandboxCodePath : path.join(process.cwd(), sandboxCodePath);
            contractCode = fs.readFileSync(contractCodeFullPath, 'utf-8');
            sandboxCode = fs.readFileSync(sandboxCodeFullPath, 'utf-8');
        } catch (error) {
            throw new Error(`Failed to read contract files: ${(error as Error).message}`);
        }

        const encodedCode = encodeDeterministic(contractCode);
        const encodedSandbox = encodeDeterministic(sandboxCode);
        return {
            codeHash: bytesToHex(blake2b256(encodedCode)),
            sandboxHash: bytesToHex(blake2b256(encodedSandbox)),
            codeHex: Buffer.from(encodedCode).toString('hex'),
            sandboxHex: Buffer.from(encodedSandbox).toString('hex')
        };
    }

    /**
     * Validate that public key controls the from address
     * Called BEFORE signing to fail fast if signer doesn't own the address
     * This prevents unauthorized parties from creating transactions that debit other users' accounts
     */
    protected validatePublicKeyOwnsFromAddress(from: string, publickey: string): void {
        if (!publicKeyOwnsAddress(from, publickey)) {
            throw new AppError(ErrorCode.ERR_UNAUTHORIZED, 'Signer does not control the from address', { from });
        }
    }
}