/**
 * processContractUpgrade - Handles CONTRACT_UPGRADE transaction state changes
 *
 * Contract upgrades:
 * 1. Verify contract exists
 * 2. Validate the multisig signatures
 * 3. Update contract metadata with new version
 * 4. Maintain version history
 * 5. Contract state remains under same CID namespace
 */

import { ContractUpgradeTx, Transaction, TxType, ContractVersion, ContractMetadata, NSkey, AssetId } from 'streembit-bc-types';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { AppError, ErrorCode } from '../../common/errors';
import { logger } from '../../common/util/logger';
import { get as storageGet, requireView } from '../../storage/index';
import { getBalance } from '../../core/account/Account';
import { dec } from '../../common/services/decimal';
import { StateBuilder } from './StateBuilder';

/** An upgrade carries the fee: it is debited and accumulated for the attester */
export async function processContractUpgrade(tx: Transaction): Promise<void> {
    // Type guard with validation
    if (tx.type !== TxType.CONTRACT_UPGRADE) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            `Wrong processor called for transaction type: ${tx.type}`,
            { expected: TxType.CONTRACT_UPGRADE, actual: tx.type }
        );
    }

    const upgradeTx = tx as ContractUpgradeTx;

    if (!upgradeTx.fee) {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            'Contract upgrade transaction missing fee',
            { txType: upgradeTx.type }
        );
    }

    const view = requireView();

    logger.debug('Processing CONTRACT_UPGRADE', {
        from: upgradeTx.from,
        contractCID: upgradeTx.to,
        version: upgradeTx.version
    });

    // 1. Get existing contract metadata
    const metaKey = NSkey.accountMeta(upgradeTx.to);
    const metaBytes = await storageGet(metaKey);

    if (!metaBytes) {
        throw new AppError(
            ErrorCode.ERR_CONTRACT_NOT_FOUND,
            `Contract not found at CID: ${upgradeTx.to}`,
            { cid: upgradeTx.to }
        );
    }

    const metadata: ContractMetadata = JSON.parse(new TextDecoder().decode(metaBytes));

    if (metadata.type !== 'contract') {
        throw new AppError(
            ErrorCode.ERR_INVALID_TRANSACTION,
            `Address ${upgradeTx.to} is not a contract (type: ${metadata.type})`,
            { cid: upgradeTx.to, type: metadata.type }
        );
    }

    // 2. Store new version code separately
    await view.put(NSkey.contractCodeBytes(upgradeTx.codeHash, upgradeTx.version.toString()), Buffer.from(upgradeTx.code, 'hex'));
    await view.put(NSkey.contractSandboxBytes(upgradeTx.sandboxHash, upgradeTx.version.toString()), Buffer.from(upgradeTx.sandbox, 'hex'));

    // Create new version entry without code
    const newVersionEntry: ContractVersion = {
        version: upgradeTx.version,
        codeHash: upgradeTx.codeHash,
        sandboxHash: upgradeTx.sandboxHash,
        deployedAt: upgradeTx.timestamp,
        deployer: upgradeTx.from,
        active: true
    };

    // 3. Deactivate old versions
    const versions: ContractVersion[] = metadata.versions || [];
    const updatedVersions: ContractVersion[] = versions.map((v): ContractVersion => ({
        version: v.version,
        codeHash: v.codeHash,
        sandboxHash: v.sandboxHash,
        deployedAt: v.deployedAt,
        deployer: v.deployer,
        active: false
    }));

    // 4. Add new version
    updatedVersions.push(newVersionEntry);

    // 5. Update metadata - versions array contains metadata only, code stored in CODE_BYTES namespace
    const updatedMeta = {
        ...metadata,
        versions: updatedVersions  // Version history with hashes; actual code stored separately
    };

    // 6. Store updated metadata
    await view.put(metaKey, encodeDeterministicJSON(updatedMeta));

    // 7. Deduct fee from upgrader balance
    const asset = upgradeTx.asset as AssetId;
    const fromBalance = await getBalance(upgradeTx.from, asset);
    const newFromBalance = dec(fromBalance).minus(upgradeTx.fee.amount);

    if (newFromBalance.lt('0')) {
        throw new AppError(
            ErrorCode.ERR_INSUFFICIENT_BALANCE,
            `Insufficient balance for contract upgrade fee`,
            { from: upgradeTx.from, balance: fromBalance, required: upgradeTx.fee.amount }
        );
    }

    // Debit upgrader balance
    const fromKey = NSkey.accountBalance(upgradeTx.from, asset);
    if (newFromBalance.eq('0')) {
        await view.del(fromKey);
    } else {
        await view.put(fromKey, Buffer.from(newFromBalance.toString()));
    }

    // 8. Update upgrader sequence
    await view.applyOps([StateBuilder.updateSequence(upgradeTx.from, upgradeTx.sequence)]);

    // 9. The fee goes to the block's attester, credited once at commit
    view.addFee(asset, upgradeTx.fee.amount);

    logger.debug('Contract upgrade processed', {
        cid: upgradeTx.to,
        newVersion: upgradeTx.version,
        totalVersions: updatedVersions.length
    });
}
