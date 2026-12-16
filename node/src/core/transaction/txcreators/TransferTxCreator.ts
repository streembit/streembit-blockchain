/**
 * Transfer transaction creator
 * Creates and signs transfer transactions
 */

import { TxCreator, CreateTxParams } from './TxCreator';

// Import types - all verified to exist
import {
    TransferTransaction,
    TransactionSubmission,
    TxSignParam
} from 'streembit-bc-types';

import { AssetId } from 'streembit-bc-types';

// Import services - all verified to exist
import { validateAmount, buildTransferTx } from 'streembit-bc-sdk';
import { dec } from '../../../common/services/decimal';
import { getSequence } from '../../account/Account';


export class TransferTxCreator extends TxCreator {

    /**
     * Create a transfer transaction
     * Follows existing createTransaction pattern for transfer type
     */
    async createTx(params: CreateTxParams): Promise<TransactionSubmission & { transaction: TransferTransaction }> {
     
        // Validate transfer-specific fields
        this.validateTransferParams(params);

        // Validate key pair
        this.validateKeyPair(params.signer);

        // Validate signer owns from address (fail fast before expensive operations)
        this.validatePublicKeyOwnsFromAddress(params.from, params.signer);

        // Fetch current sequence from blockchain state and increment
        const currentSequence = await getSequence(params.from);

        // The SDK assembles the transfer with the chain id and the version of the registered network; the sequence comes from the node's state
        const transaction = buildTransferTx({
            from: params.from,
            to: params.to,
            amount: params.amount,
            asset: params.asset as AssetId,
            sequence: currentSequence + 1,
            salt: this.generateSalt(params.from)
        });

        const signParam: TxSignParam = params.signer;
        // Sign the transaction and return it with the signer's public key and signatures
        return this.signTransaction(transaction, [signParam]);
    }

    /**
     * Validate transfer-specific parameters
     * Follows existing validation from createTransaction
     */
    private validateTransferParams(params: CreateTxParams): void {

        // Base validation
        this.validateBaseParams(params);

        // Validate amount existence
        if (params.amount === undefined || params.amount === null || params.amount.length === 0) {
            throw new Error('Invalid or missing amount field');
        }

        // Validate amount format using decimal service
        if (validateAmount(params.amount) === false) {
            throw new Error('Amount must be a positive number in string format');
        }

        // Use decimal comparison to handle "0", "0.0", "0.00" etc
        const transferAmount = dec(params.amount);
        if (transferAmount.lte('0')) {
            throw new Error('Transfer amount must be greater than 0');
        }
    }
}