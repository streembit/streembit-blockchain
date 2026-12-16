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
    SignerPublicKey,
    TransactionSubmission,
    ContractFiles
} from 'streembit-bc-types';

// The SDK builds, signs and checks; this base class adapts the node's key-pair parameters to it
import { generateSalt as sdkGenerateSalt, isKeyPair, getTxSignatures as sdkGetTxSignatures, signTransaction as sdkSignTransaction, publicKeyOwnsAddress } from 'streembit-bc-sdk';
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
    signer?: TxSignParam;   // the key pair that signs; a multisig transaction has none, its signatures are collected
    asset: string;
    // Contract deploy fields
    codeHash?: string;
    initParamsHash?: string;
    data?: string;
    // Contract call fields
    method?: string;
}


export abstract class TxCreator {

    // Abstract method each creator must implement
    // The signed transaction in its compact form, with the public keys and signatures of its signers beside it
    abstract createTx(params: CreateTxParams): Promise<TransactionSubmission>;

    /**
     * Generate a unique salt for the transaction
     * Follows existing pattern from createTransaction
     */
    protected generateSalt(from: string): string {
        return sdkGenerateSalt(from);
    }

    /**
     * Validate a key pair: the secret belongs to the public key
     */
    protected validateKeyPair(signer: TxSignParam | undefined): asserts signer is TxSignParam {
        if (!signer || !isKeyPair(signer)) {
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

        // The signing key pair is required: a transaction built here is signed at once (fail fast)
        if (!params.signer || !Array.isArray(params.signer.publickey) || params.signer.publickey.length === 0) {
            throw new Error('Invalid or missing publickey field');
        }
        if (!params.signer.keysecret) {
            throw new Error('Invalid or missing privatekey field');
        }
    }

   
    /**
     * Sign a transaction with the SDK, as a wallet does: the transaction gets its compact signature envelopes and
     * the public keys and signatures of the signers are returned beside it.
     */
    protected async signTransaction<T extends Transaction>(tx: T, signParams: TxSignParam[]): Promise<TransactionSubmission & { transaction: T }> {
        return sdkSignTransaction(tx, signParams);
    }

    /**
     * The full signature envelopes over the transaction's signing preimage, one per key pair: a single signer's
     * signature for a multisig transaction, whose signatures are collected and put in by combineTxWithSigs.
     */
    protected async getTxSignatures(tx: Transaction, signParams: TxSignParam[]): Promise<TransactionSignature[]> {
        return sdkGetTxSignatures(tx, signParams);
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
    protected validatePublicKeyOwnsFromAddress(from: string, publickey: SignerPublicKey): void {
        if (!publicKeyOwnsAddress(from, publickey)) {
            throw new AppError(ErrorCode.ERR_UNAUTHORIZED, 'Signer does not control the from address', { from });
        }
    }
}