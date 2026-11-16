/**
 * Transfer transaction creator
 * Creates and signs transfer transactions
 */

import { TxCreator, CreateTxParams } from './TxCreator';

// Import types - all verified to exist
import {
    TransferTransaction,
    TxSignParam
} from 'streembit-bc-types';

import { AssetId } from 'streembit-bc-types';

// Import services - all verified to exist
import { validateAmount, buildTransferTx } from 'streembit-bc-sdk';
import { dec } from '../../../common/services/decimal';
import { ChainId, Version } from '../../../common/services/config';
import { getSequence } from '../../account/Account';


export class TransferTxCreator extends TxCreator {

    /**
     * Create a transfer transaction
     * Follows existing createTransaction pattern for transfer type
     */
    async createTx(params: CreateTxParams): Promise<TransferTransaction> {
     
        // Validate transfer-specific fields
        this.validateTransferParams(params);

        // Validate key pair
        this.validateKeyPair(params.publickey as string, params.privatekey as string);

        // Validate signer owns from address (fail fast before expensive operations)
        this.validatePublicKeyOwnsFromAddress(params.from, params.publickey as string);

        // Fetch current sequence from blockchain state and increment
        const currentSequence = await getSequence(params.from);

        // The SDK assembles the transfer; chain id, version and sequence come from the node's state
        const transaction = buildTransferTx({
            chainId: ChainId(),
            version: Version(),
            from: params.from,
            to: params.to,
            amount: params.amount,
            asset: params.asset as AssetId,
            sequence: currentSequence + 1,
            salt: this.generateSalt(params.from)
        });

        const signParam: TxSignParam = {
            publickey: params.publickey as string,
            privatekey: params.privatekey as string
        };
        // Sign the transaction and return it
        const signedTx = await this.signTransaction(transaction, [signParam]) as TransferTransaction;

        return signedTx;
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