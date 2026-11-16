/**
 * Contract call transaction creator
 * Creates and signs contract call transactions
 * Supports both single-signer (regular calls) and multi-signer (governance) transactions
 */

import { TxCreator, CreateTxParams } from './TxCreator';

// Import types - all verified to exist
import {
    ContractCallTransaction,
    BootstrapCallTx,
    TxType,
    TransactionSignature,
    ContractLocation,
    TxSignParam
} from 'streembit-bc-types';

import { AssetId } from 'streembit-bc-types';


// Import services - all verified to exist
import { dec } from '../../../common/services/decimal';
import { ChainId, Version } from '../../../common/services/config';
import { buildContractCallTx, combineTxWithSigs as sdkCombineTxWithSigs, getPublicKey } from 'streembit-bc-sdk';
import { getSequence, getAccountMeta } from '../../account/Account';
import { AccountType } from 'streembit-bc-types';


// Extended params interface for multi-sig support
export interface ContractCallParams extends CreateTxParams {
    signers?: TxSignParam[];  // Optional array of signers for multi-sig
    // data and method are already in CreateTxParams as optional
    data?: any;  // Override to accept objects
}

export class ContractCallTxCreator extends TxCreator {

    /**
     * Create an unsigned ContractCallTransaction and its signature
     * Returns both the unsigned transaction and the signature separately
     * @param params - Transaction parameters including mandatory privatekey
     * @returns Object containing unsigned transaction and signature
     */
    async createTxAndSig(params: {
        from: string;
        to: string;
        method: string;
        data: any;  
        amount?: string;
        privatekey: string; 
    }): Promise<{
        tx: Omit<ContractCallTransaction, 'signature'>;
        signature: TransactionSignature;
    }> {
        // Base validation
        if (!params.from || !params.to) {
            throw new Error('From and to addresses are required');
        }
        if (!params.privatekey) {
            throw new Error('Private key is required');
        }
        if (!params.data || (typeof params.data === 'object' && Object.keys(params.data).length === 0)) {
            throw new Error('Contract call data is required and cannot be empty');
        }

        // Validate contract call specific fields - pass as CreateTxParams for type compatibility
        const validateParams = {
            ...params,
            publickey: '',
            privatekey: params.privatekey,
            asset: AssetId.SBRIT,
            type: TxType.CONTRACT_CALL
        } as CreateTxParams;
        this.validateContractCallParams(validateParams);

        // Get chain ID from config service
        const chainid = ChainId();

        // Resolve contract metadata (code hash, sandbox hash, location)
        const { codeHash, sandboxHash, location } = await this.resolveContractMetadata(params.to);

        // Validate we received valid hashes
        if (!codeHash || codeHash.trim().length === 0) {
            throw new Error(`Invalid or missing codeHash for contract at address: ${params.to}`);
        }
        if (!sandboxHash || sandboxHash.trim().length === 0) {
            throw new Error(`Invalid or missing sandboxHash for contract at address: ${params.to}`);
        }

        // Fetch current sequence from blockchain state and increment
        const currentSequence = await getSequence(params.from);

        // The SDK assembles the call; the unsigned object returned here carries no fee or signature
        const { fee: _fee, signature: _signature, ...unsignedTx } = buildContractCallTx({
            chainId: chainid,
            version: Version(),
            from: params.from,
            to: params.to,
            method: params.method,
            data: params.data,
            codeHash,
            sandboxHash,
            location,
            amount: params.amount,
            sequence: currentSequence + 1,
            salt: this.generateSalt(params.from)
        });

        // Sign: the preimage of the object without fee, signature and attestations is the same signing preimage
        const publicKey = getPublicKey(params.privatekey);
        const [signature] = await this.getTxSignatures(unsignedTx as ContractCallTransaction, [{ publickey: publicKey, privatekey: params.privatekey }]);

        return { tx: unsignedTx, signature };
    }

   
    /** Put collected signatures into an unsigned contract call or bootstrap call; the checks are the SDK's. */
    async combineTxWithSigs<T extends ContractCallTransaction | BootstrapCallTx>(tx: T, signatures: TransactionSignature[]): Promise<T> {
        return sdkCombineTxWithSigs(tx, signatures);
    }
    

    /**
     * Get a signature for an existing contract call transaction
     * @param tx - Transaction object to sign
     * @param privateKey - Private key to sign with
     * @returns JSON string of the TransactionSignature
     */
    async getRawTxSignatures(tx: ContractCallTransaction | BootstrapCallTx, signParams: TxSignParam[]): Promise<TransactionSignature[]> {
        // Validate it's a contract call or bootstrap call transaction
        if (tx.type !== TxType.CONTRACT_CALL && tx.type !== TxType.BOOTSTRAP_CALL) {
            throw new Error('Transaction is not a contract call transaction');
        }

        // Validate required fields are present
        if (!tx.from || typeof tx.from !== 'string') {
            throw new Error('Invalid or missing from address');
        }
        if (!tx.to || typeof tx.to !== 'string') {
            throw new Error('Invalid or missing to address');
        }
        if (!tx.method || typeof tx.method !== 'string') {
            throw new Error('Invalid or missing method');
        }
        if (!tx.data || typeof tx.data !== 'string') {
            throw new Error('Invalid or missing data');
        }
        if (tx.sequence === undefined || typeof tx.sequence !== 'number') {
            throw new Error('Invalid or missing sequence');
        }
        if (!tx.timestamp || typeof tx.timestamp !== 'number') {
            throw new Error('Invalid or missing timestamp');
        }
        if (!tx.salt || typeof tx.salt !== 'string') {
            throw new Error('Invalid or missing salt');
        }
        if (!tx.cid || typeof tx.cid !== 'string') {
            throw new Error('Invalid or missing contract ID');
        }
        if (!tx.location) {
            throw new Error('Invalid or missing location');
        }

        // The base class signs through the SDK and returns the collection of signatures
        const signatures: TransactionSignature[] = await this.getTxSignatures(tx, signParams);
        return signatures;
    }

    /**
     * Create a contract call transaction
     * Supports both single-signer and multi-signer transactions
     */
    async createTx(params: ContractCallParams): Promise<ContractCallTransaction> {
        // Base validation
        this.validateBaseParams(params);

        // Validate contract call specific fields
        this.validateContractCallParams(params);

        if (params.isMultisig) {
            // Multisig flow: build an unsigned transaction and return immediately.
            // Signatures are collected externally, through the pending store.
            return this.createUnsignedTx(params);
        }

        // Validate key pair(s)
        if (params.signers && params.signers.length > 0) {
            // Multi-sig case with explicit signer list - validate all signers
            for (const signer of params.signers) {
                this.validateKeyPair(signer.publickey, signer.privatekey);
            }
            // Validate at least one signer owns from address (any order allowed)
            let fromOwnerFound = false;
            const failedSigners: Array<{ publickey: string, derivedAddress?: string, error: string }> = [];

            for (const signer of params.signers) {
                try {
                    this.validatePublicKeyOwnsFromAddress(params.from, signer.publickey);
                    fromOwnerFound = true;
                    break;
                } catch (e) {
                    const error = e as Error;
                    failedSigners.push({
                        publickey: signer.publickey,
                        derivedAddress: (e as any).context?.derivedAddress || (e as any).context?.signerAddress,
                        error: error.message
                    });
                }
            }
            if (!fromOwnerFound) {
                const details = failedSigners.map(s => `  - Public key: ${s.publickey.substring(0, 16)}... (derived address: ${s.derivedAddress || 'unknown'})`).join('\n');
                throw new Error(
                    `None of the ${params.signers.length} signers control the from address: ${params.from}\n` +
                    `Failed signers:\n${details}`
                );
            }
        } else {
            // Single signer case
            this.validateKeyPair(params.publickey as string, params.privatekey as string);
            // Validate signer owns from address
            this.validatePublicKeyOwnsFromAddress(params.from, params.publickey as string);
        }

        // Get chain ID from config service
        const chainid = ChainId();

        // Resolve contract metadata (code hash, sandbox hash, location)
        const { codeHash, sandboxHash, location } = await this.resolveContractMetadata(params.to);

        // Validate we received valid hashes
        if (!codeHash || codeHash.trim().length === 0) {
            throw new Error(`Invalid or missing codeHash for contract at address: ${params.to}`);
        }
        if (!sandboxHash || sandboxHash.trim().length === 0) {
            throw new Error(`Invalid or missing sandboxHash for contract at address: ${params.to}`);
        }

        // Fetch current sequence from blockchain state and increment
        const currentSequence = await getSequence(params.from);

        // The SDK assembles the call; chain id, version, sequence and the contract metadata come from the node's state
        const transaction = buildContractCallTx({
            chainId: chainid,
            version: Version(),
            from: params.from,
            to: params.to,
            method: params.method!,  // ! is correct - validated above
            data: params.data,
            codeHash,
            sandboxHash,
            location,
            amount: params.amount,
            sequence: currentSequence + 1,
            salt: this.generateSalt(params.from)
        });

        // Prepare signers
        let signers: TxSignParam[];
        if (params.signers && params.signers.length > 0) {
            // Multi-sig case (e.g., governance contract calls)
            signers = params.signers;
        } else {
            // Single signer case (regular contract calls)
            signers = [{
                publickey: params.publickey as string,
                privatekey: params.privatekey as string
            }];
        }

        // Sign the transaction and return it
        const signedTx = await this.signTransaction(transaction, signers) as ContractCallTransaction;

        return signedTx;
    }

    /**
    * Create a contract call transaction
    * Supports both single-signer and multi-signer transactions
    */
    async createUnsignedTx(params: ContractCallParams): Promise<ContractCallTransaction> {

        // Don't call base validation as the public/private key validation NOT needed due to the TX might be a multisig one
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

        // Validate contract call specific fields
        this.validateContractCallParams(params);

        // Get chain ID from config service
        const chainid = ChainId();

        // Resolve contract metadata (code hash, sandbox hash, location)
        const { codeHash, sandboxHash, location } = await this.resolveContractMetadata(params.to);

        // Validate we received valid hashes
        if (!codeHash || codeHash.trim().length === 0) {
            throw new Error(`Invalid or missing codeHash for contract at address: ${params.to}`);
        }
        if (!sandboxHash || sandboxHash.trim().length === 0) {
            throw new Error(`Invalid or missing sandboxHash for contract at address: ${params.to}`);
        }

        // Fetch current sequence from blockchain state and increment
        const currentSequence = await getSequence(params.from);

        // The SDK assembles the unsigned call; signatures are collected separately
        return buildContractCallTx({
            chainId: chainid,
            version: Version(),
            from: params.from,
            to: params.to,
            method: params.method!,  // ! is correct - validated above
            data: params.data,
            codeHash,
            sandboxHash,
            location,
            amount: params.amount,
            sequence: currentSequence + 1,
            salt: this.generateSalt(params.from)
        });
    }

    /**
     * Validate contract call specific parameters
     * Contract calls can have non-zero amounts (for payable methods)
     */
    private validateContractCallParams(params: CreateTxParams): void {
        // Validate method name (REQUIRED)
        if (!params.method || params.method.trim().length === 0) {
            throw new Error('Contract method name is required');
        }

        // Validate data field (MUST be object if present)
        if (params.data !== undefined && params.data !== null) {
            if (typeof params.data === 'string') {
                throw new Error('Contract call data must be a plain object with field names');
            }
        }
        // data can be undefined for methods that don't need parameters

        // Validate amount (can be zero or non-zero for contract calls)
        // Contract calls allow 0 amount (non-payable methods) or positive amounts (payable methods)
        if (params.amount !== undefined && params.amount !== null && params.amount !== '') {

            try {
                const callAmount = dec(params.amount);

                // Only reject negative amounts - zero is OK for contract calls
                if (callAmount.lt('0')) {
                    throw new Error('Amount cannot be negative');
                }
                // dec() will throw if the amount is not a valid number format
            } catch (error) {
                // dec() will throw if the amount is not a valid number
                if ((error as Error).message === 'Amount cannot be negative') {
                    throw error;
                }
                throw new Error('Invalid amount format');
            }
        }
    }

    private async resolveContractMetadata(address: string): Promise<{ codeHash: string; sandboxHash: string; location: ContractLocation }> {
        const meta = await getAccountMeta(address);
        if (!meta || meta.type !== AccountType.CONTRACT) {
            throw new Error(`Contract metadata not found for address: ${address}`);
        }
        if (!meta.codeHash) {
            throw new Error(`Contract metadata missing codeHash for address: ${address}`);
        }
        if (!(meta as any).sandboxHash) {
            throw new Error(`Contract metadata missing sandboxHash for address: ${address}`);
        }

        const rawLocation = (meta as { location?: string }).location;
        const location = rawLocation === ContractLocation.VM ? ContractLocation.VM : ContractLocation.FS;

        return {
            codeHash: meta.codeHash,
            sandboxHash: (meta as any).sandboxHash,
            location
        };
    }
}
