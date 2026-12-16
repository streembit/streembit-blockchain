/**
 * Bootstrap call transaction creator
 * Creates BOOTSTRAP_CALL transactions: the bootstrap methods called during the bootstrap by the bootstrap
 * policy's Accountable Node or a policy validator. Fee-free by type: no SBRIT exists while the bootstrap is open.
 * createTx signs with one key and gives the call with the signer's public key and signatures beside it;
 * createUnsignedTx builds the unsigned call whose signatures are collected separately (approveApplication,
 * signed by the policy validators).
 */

import { TxCreator, CreateTxParams } from './TxCreator';

import { BootstrapCallTx, TransactionSubmission, ContractMetadata, ContractLocation, NSkey } from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';

import { buildBootstrapCallTx } from 'streembit-bc-sdk';
import { getSequence } from '../../account/Account';
import { get } from '../../../storage';

export interface BootstrapCallParams extends CreateTxParams {
    data?: any;     // The method's parameters as a plain object
}

export class BootstrapCallTxCreator extends TxCreator {

    /** A signed bootstrap call; the unsigned call of a multisig is createUnsignedTx */
    async createTx(params: BootstrapCallParams): Promise<TransactionSubmission & { transaction: BootstrapCallTx }> {
        params.asset = AssetId.SBRIT;
        this.validateBaseParams(params);

        this.validateKeyPair(params.signer);
        this.validatePublicKeyOwnsFromAddress(params.from, params.signer);

        const transaction = await this.createUnsignedTx(params);
        return this.signTransaction(transaction, [params.signer]);
    }

    /** The unsigned bootstrap call; signatures are collected separately */
    async createUnsignedTx(params: BootstrapCallParams): Promise<BootstrapCallTx> {
        if (!params.from || !params.to) {
            throw new Error('Invalid or missing from or to field');
        }
        if (!params.method || params.method.trim().length === 0) {
            throw new Error('Contract method name is required');
        }

        // The target contract's code hash, sandbox hash and location, from its metadata in state
        const raw = await get(NSkey.accountMeta(params.to));
        if (!raw) {
            throw new Error(`Contract metadata not found for address: ${params.to}`);
        }
        const meta: ContractMetadata = JSON.parse(Buffer.from(raw).toString());
        if (meta.type !== 'contract' || !meta.codeHash || !meta.sandboxHash) {
            throw new Error(`Contract metadata incomplete for address: ${params.to}`);
        }

        return buildBootstrapCallTx({
            from: params.from,
            to: params.to,
            method: params.method,
            data: params.data,
            codeHash: meta.codeHash,
            sandboxHash: meta.sandboxHash,
            location: meta.location === ContractLocation.VM ? ContractLocation.VM : ContractLocation.FS,
            sequence: (await getSequence(params.from)) + 1,
            salt: this.generateSalt(params.from)
        });
    }
}
