/**
 * Bootstrap deployment transaction creator
 * Creates and signs BOOTSTRAP_DEPLOY transactions: the system contracts (governance, Accountable Node,
 * validator) deployed during the bootstrap by the bootstrap policy's Accountable Node. Fee-free by type:
 * no SBRIT exists while the bootstrap is open.
 */

import { TxCreator, CreateTxParams } from './TxCreator';

import {
    BootstrapDeployTx,
    TxType,
    ContractLocation,
    ContractVersion,
    ContractFiles
} from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';

import { ChainId, Version, GetBootstrapPolicy } from '../../../common/services/config';
import { createContractAddress } from 'streembit-bc-sdk';
import { getSequence } from '../../account/Account';

// The system contracts the bootstrap deploys
const SYSTEM_CONTRACT_FILES: readonly string[] = [ContractFiles.GOVERNANCE, ContractFiles.ACCOUNTABLE_NODE, ContractFiles.VALIDATOR];

export interface BootstrapDeployParams extends CreateTxParams {
    contractCodePath: string;   // One of the system contract files, e.g. 'dist/node/smart-contracts/governance/governance_v1.js'
}

export class BootstrapDeployTxCreator extends TxCreator {

    async createTx(params: BootstrapDeployParams): Promise<BootstrapDeployTx> {
        params.asset = AssetId.SBRIT;

        this.validateBaseParams(params);
        this.validateKeyPair(params.publickey as string, params.privatekey as string);
        this.validatePublicKeyOwnsFromAddress(params.from, params.publickey as string);

        // The deployer is the bootstrap policy's Accountable Node
        const deployerPubKey = params.publickey as string;
        if (deployerPubKey !== GetBootstrapPolicy().accountableNode.publicKey) {
            throw new Error(`A bootstrap deployment is signed by the bootstrap policy Accountable Node key; ${deployerPubKey} is not that key`);
        }

        // System contracts only
        const filePath = params.contractCodePath;
        if (!SYSTEM_CONTRACT_FILES.includes(filePath)) {
            throw new Error(`A bootstrap deployment deploys a system contract only, got ${filePath}`);
        }

        const { codeHash, sandboxHash, codeHex, sandboxHex } = this.readContractCode(filePath);

        const chainid = ChainId();
        const timestamp = Date.now();
        const sequence = (await getSequence(params.from)) + 1;
        const contractAddress = createContractAddress(filePath, deployerPubKey, chainid);

        const initialVersion: ContractVersion = {
            version: 1,
            codeHash,
            sandboxHash,
            deployedAt: timestamp,
            deployer: params.from,
            active: true
        };

        const transaction: BootstrapDeployTx = {
            version: Version(),
            chainId: chainid,
            type: TxType.BOOTSTRAP_DEPLOY,
            from: params.from,
            to: contractAddress,
            amount: '0',
            asset: AssetId.SBRIT,
            sequence,
            timestamp,
            salt: this.generateSalt(params.from),
            fee: null,
            signature: [],
            codeHash,
            sandboxHash,
            cid: contractAddress,
            location: ContractLocation.FS,
            code: codeHex,
            sandbox: sandboxHex,
            contractVersion: [initialVersion]
        };

        // Add filePath (not in types but needed for metadata), as for an ordinary deployment
        (transaction as any).filePath = filePath;

        transaction.signature = await this.getTxSignatures(transaction, [{ publickey: deployerPubKey, privatekey: params.privatekey as string }]);
        return transaction;
    }
}
