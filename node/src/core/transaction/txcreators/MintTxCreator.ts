/**
 * Mint transaction creator
 * Creates system mint transactions for scheduled token issuance
 */

import { TxCreator, CreateTxParams } from './TxCreator';
import {
    MintTx, TxType, SYSTEM_MINT_ADDRESS,
    MintReward, AssetId, NSkey,
    TransactionSignature,
    TxSignParam, MintRuleset
} from 'streembit-bc-types';
import { ChainId, Version, GetNodeIdentity } from '../../../common/services/config';
import { get } from '../../../storage';
import { dec } from '../../../common/services/decimal';
import { logger } from '../../../common/util/logger';
import { decodeDeterministic, decodeDeterministicJSON, createUserAddress } from 'streembit-bc-sdk';
import { getGenesisTimestamp, getLatestEndedSlot, getMintSlot, isIssuanceEnded, computeMintDistribution, loadMintRecipients } from '../../mint/util';


export class MintTxCreator extends TxCreator {

    /**
     * Create a mint transaction
     * System transaction - no user signature required
     */
    async createTx(params: CreateTxParams): Promise<MintTx> {

        const rulesVersion = await get(NSkey.governanceCurrentMintRules());
        const versionText = rulesVersion ? decodeDeterministic(rulesVersion) : '0';
        const version: number = parseInt(versionText, 10);
        const rulesData = await get(NSkey.governanceMintRules(version));

        if (!rulesData) {
            throw Error(`Mint rules not found for policy version ${version}`);
        }
        const rules = decodeDeterministicJSON<MintRuleset>(rulesData);

        // Validate key pair
        this.validateKeyPair(params.publickey as string, params.privatekey as string);

        // Slot grid counted from genesis: mint the latest slot that has ended at the current time.
        // Missed slots are not caught up; the epochId monotonic check skips them.
        const timestamp = Date.now();
        const genesisTimestamp = await getGenesisTimestamp();
        const epochId = getLatestEndedSlot(rules, timestamp - genesisTimestamp);
        if (epochId < 1) {
            throw Error('No mint slot has ended yet');
        }

        const lastEpochData = await get(NSkey.mintLastProcessedEpoch());
        const lastEpoch = lastEpochData ? parseInt(decodeDeterministic(lastEpochData), 10) : 0;
        if (epochId <= lastEpoch) {
            throw Error(`Mint slot ${epochId} already processed (last processed: ${lastEpoch})`);
        }

        const slot = getMintSlot(rules, epochId);
        if (isIssuanceEnded(slot)) {
            throw Error(`SBRIT issuance has ended: slot ${epochId} ends after the issuance limit counted from genesis`);
        }

        // Compute allocations from chain state
        const { allocations, issuedTotal } = await this.computeAllocations(rules, version);

        // Get chainId from config
        const chainId = ChainId();

        // Generate salt
        const salt = this.generateSalt(SYSTEM_MINT_ADDRESS);

        const txSignature = [
            {
                publickey: '',
                signature: ''
            } as TransactionSignature
        ];

        const mintTx: MintTx = {
            version: Version(),
            chainId,
            type: TxType.SBRIT_MINT,
            from: SYSTEM_MINT_ADDRESS,
            to: SYSTEM_MINT_ADDRESS,
            amount:'0',
            asset: AssetId.SBRIT,
            sequence: 0,
            timestamp,
            salt,
            // Scheduled mints are fee-free (spec)
            fee: null,
            policyVersion: version,
            epochId: epochId,
            issuedTotal: issuedTotal,
            allocations,
            signature: txSignature
        };

        const signParam: TxSignParam = {
            publickey: params.publickey as string,
            privatekey: params.privatekey as string
        };
        // Sign the transaction and return it
        const signedTx = await this.signTransaction(mintTx, [signParam]) as MintTx;

        return signedTx;
    }

    /**
     * Compute allocations for mint transaction
     * This is the SINGLE SOURCE OF TRUTH for mint allocation logic
     * Both TX creation and state replay use this transaction's allocations
     */
    private async computeAllocations(
        rules: MintRuleset,
        policyVersion: number
    ): Promise<{ allocations: Array<{ address: string; amount: string; reason: MintReward }>; issuedTotal: string }> {
        const allocations: Array<{ address: string; amount: string; reason: MintReward }> = [];

        // ACTIVE participants, the same set the validators and the state builder verify the mint against
        const recipients = await loadMintRecipients();

        // Deterministic per-participant pieces; what is not allocated is not minted
        const distribution = computeMintDistribution(rules, recipients.accountableNodes.length, recipients.validators.length);

        if (dec(distribution.validatorPiece).gt('0')) {
            for (const validator of recipients.validators) {
                allocations.push({ address: validator.address, amount: distribution.validatorPiece, reason: MintReward.VALIDATOR });
            }
        }

        if (dec(distribution.accountableNodePiece).gt('0')) {
            // This node names its own reward address: identity.rewardAddress, else the address of its identity key;
            // it must belong to one of the node's registered keys. Any other Accountable Node is paid at the address
            // it registered from.
            const identity = GetNodeIdentity();
            for (const node of recipients.accountableNodes) {
                let address = node.address;
                if (node.id === identity.nodeId) {
                    address = identity.rewardAddress ?? createUserAddress(identity.publicKey);
                    if (!node.addresses.includes(address)) {
                        throw Error(`The mint reward address ${address} of Accountable Node ${node.id} belongs to none of its registered keys`);
                    }
                }
                allocations.push({ address, amount: distribution.accountableNodePiece, reason: MintReward.CREATOR });
            }
        }

        // Sort lexicographically by address for deterministic ordering
        allocations.sort((a, b) => a.address.localeCompare(b.address));

        logger.debug('[MintTxCreator] Computed allocations', { policyVersion, issuedTotal: distribution.issuedTotal, validators: recipients.validators.length, accountableNodes: recipients.accountableNodes.length, allocations: allocations.length });

        return { allocations, issuedTotal: distribution.issuedTotal };
    }
}
