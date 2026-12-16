/**
 * processContractDeploy - Handles CONTRACT (deployment) transaction state changes
 */

import { ContractTx, Transaction, TxType, ContractMetadata, NSkey, AssetId, type BootstrapDeployTx, type TransactionFee } from 'streembit-bc-types';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { get as storageGet, requireView } from '../../storage/index';
import { getBalance } from '../../core/account/Account';
import { dec } from '../../common/services/decimal';
import { StateBuilder } from './StateBuilder';

/** A deployment carries the fee: it is debited and accumulated for the attester */
export async function processContractDeploy(tx: Transaction): Promise<void> {
    // Type guard with validation
    if (tx.type !== TxType.CONTRACT) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            `Wrong processor called for transaction type: ${tx.type}`,
            { expected: TxType.CONTRACT, actual: tx.type }
        );
    }

    const contractTx = tx as ContractTx;

    if (!contractTx.fee) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            'Contract deploy transaction missing fee',
            { txType: contractTx.type }
        );
    }

    await applyContractDeploy(contractTx, contractTx.fee);
}

/** A system contract deployment during the bootstrap: fee-free by type */
export async function processBootstrapDeploy(tx: Transaction): Promise<void> {
    if (tx.type !== TxType.BOOTSTRAP_DEPLOY) {
        throw new AppError(ErrorCode.ERR_INVALID_TRANSACTION, `Wrong processor called for transaction type: ${tx.type}`, { expected: TxType.BOOTSTRAP_DEPLOY, actual: tx.type });
    }
    await applyContractDeploy(tx as BootstrapDeployTx, null);
}

/**
 * The deployment's state changes, shared by the ordinary and the bootstrap deployment. With no fee (a bootstrap
 * deployment) the deployer's balance is not touched and nothing is credited to the attester.
 */
export async function applyContractDeploy(contractTx: ContractTx | BootstrapDeployTx, fee: TransactionFee | null): Promise<void> {
    const view = requireView();

    logger.debug('Processing CONTRACT deployment', {
        from: contractTx.from,
        to: contractTx.to,
        cid: contractTx.cid,
        filePath: (contractTx as any).filePath
    });

    // 1. Verify contract doesn't already exist
    const metaKey = NSkey.accountMeta(contractTx.to);
    const existingMeta = await storageGet(metaKey);

    if (existingMeta) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            `Contract already exists at CID: ${contractTx.to}`,
            { cid: contractTx.to }
        );
    }

    // 2. Store contract metadata with multi-version structure
    const contractMeta: ContractMetadata = {
        type: 'contract',
        cid: contractTx.cid,
        filePath: (contractTx as any).filePath,
        deployer: contractTx.from,
        location: contractTx.location,
        codeHash: contractTx.codeHash,
        sandboxHash: contractTx.sandboxHash,
        versions: contractTx.contractVersion  // Array with v1 as first entry
    };

    await view.put(metaKey, encodeDeterministicJSON(contractMeta));

    // Store code bytes separately - use version from transaction, not hard-coded
    const deployVersion = contractTx.contractVersion[0].version.toString();

    await view.put(NSkey.contractCodeBytes(contractTx.codeHash, deployVersion), Buffer.from(contractTx.code, 'hex'));
    await view.put(NSkey.contractSandboxBytes(contractTx.sandboxHash, deployVersion), Buffer.from(contractTx.sandbox, 'hex'));

    // 3. Register contract by name for discovery
    const filePath = (contractTx as any).filePath;
    if (!filePath) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            'Contract deployment missing required filePath',
            { cid: contractTx.cid }
        );
    }

    // Extract contract name from filePath
    // Example: 'dist/node/smart-contracts/governance/governance_v1.js' -> 'governance_v1'
    const pathParts = filePath.split('/');
    const filename = pathParts[pathParts.length - 1];
    const contractName = filename.replace('.js', '');

    await view.put(NSkey.contractByName(contractName), Buffer.from(contractTx.to));

    logger.debug('Contract registered by name', {
        name: contractName,
        address: contractTx.to,
        cid: contractTx.cid
    });

    // 4. Initialize contract sequence (new contract account)
    await view.put(NSkey.accountSequence(contractTx.to), Buffer.from('0'));

    // 5. Deduct fee from deployer balance (untouched when the deployment has no fee)
    const asset = contractTx.asset as AssetId;
    if (fee) {
        const fromBalance = await getBalance(contractTx.from, asset);
        const newFromBalance = dec(fromBalance).minus(fee.amount);

        if (newFromBalance.lt('0')) {
            throw new AppError(
                ErrorCode.ERR_INSUFFICIENT_BALANCE,
                `Insufficient balance for contract deployment fee`,
                { from: contractTx.from, balance: fromBalance, required: fee.amount }
            );
        }

        // Debit deployer balance
        const fromKey = NSkey.accountBalance(contractTx.from, asset);
        if (newFromBalance.eq('0')) {
            await view.del(fromKey);
        } else {
            await view.put(fromKey, Buffer.from(newFromBalance.toString()));
        }
    }

    // 6. Update deployer sequence
    await view.applyOps([StateBuilder.updateSequence(contractTx.from, contractTx.sequence)]);

    // 7. The fee goes to the block's attester, credited once at commit
    if (fee) {
        view.addFee(asset, fee.amount);
    }

    logger.debug('Contract deployment processed', {
        cid: contractTx.cid,
        deployer: contractTx.from,
        version: contractTx.contractVersion[0].version
    });
}
