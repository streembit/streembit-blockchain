/**
 * Validator - checks a transaction set on this node's state and signs the verdicts
 *
 * Pure checking and signing logic with no network or provider concerns.
 * Used by the validator node (ValidatorNode).
 */

import { Transaction, SetAttestation, SetVerdict, SignerPublicKey, TxSignParam } from "streembit-bc-types";
import type { DetachedSignatures } from "streembit-bc-types";
import { createUserAddress, signDetached, computeTxId } from 'streembit-bc-sdk';
import { computeSetAttestationHash } from '../../core/block/Block';
import { newBlockView } from '../../storage';
import { checkAndApply } from '../engine/BlockPass';
import type { SignatureCheck } from '../../common/services/verifypool';
import { createHash } from "crypto";

/**
 * Validator class - verdicts on a set and one signature per set
 */
export class Validator {
    validatorId: string;
    publicKey: SignerPublicKey;
    keysecret: string;
    address: string;
    idHash: Buffer;

    /** key: the validator's key pair, its public key and the secret of it */
    constructor(id: string, key: TxSignParam) {
        if (!id || !key || !Array.isArray(key.publickey)) {
            throw new Error(`Invalid parameters at Validator() constructor - id and key required`);
        }
        this.validatorId = id;
        this.publicKey = { keysource: key.keysource, publickey: key.publickey, scheme: key.scheme };
        this.keysecret = key.keysecret;
        this.address = createUserAddress(this.publicKey);
        this.idHash = createHash("md5").update(id).digest();
    }

    /**
     * One signature per set over the set number, the parent block hash and the ordered verdicts; the
     * attestation the block header carries, in its compact form, with the detached part that holds this
     * validator's public key and the signatures.
     */
    public async signSet(setNumber: number, parentHash: string, verdicts: SetVerdict[]): Promise<{ attestation: SetAttestation; detached: DetachedSignatures }> {
        if (!this.keysecret || this.keysecret.length === 0) {
            throw new Error('Cannot sign - no secret of the key available for this validator');
        }
        const { envelope, detached } = await signDetached(computeSetAttestationHash(setNumber, parentHash, verdicts), { ...this.publicKey, keysecret: this.keysecret });
        const attestation: SetAttestation = {
            ...envelope,
            setNumber,
            parentHash,
            validatorId: this.validatorId,
            verdicts
        };
        return { attestation, detached };
    }

    /**
     * The pass over the set on a view of this node's committed state, the same pass the creator runs: every
     * transaction checked (structure, signatures, the creator's deposit, sequence and balance) and applied in
     * set order, so a transaction sees the earlier ones of the set. The view is discarded; only the verdicts
     * are signed. The reasons of the invalid transactions, by txid, travel next to the attestation, unsigned,
     * for the creator's mismatch alarm. transactions are in their compact form; resolved are their resolved
     * copies and detached the set's collection they were resolved from. signatureChecks are the verify pool's
     * results, one per transaction in order; without them the pass verifies the signatures itself.
     */
    public async checkSet(setNumber: number, parentHash: string, transactions: Transaction[], resolved: Transaction[], detached: DetachedSignatures, creatorId: string, signatureChecks?: SignatureCheck[]): Promise<SetCheck> {
        const txids = transactions.map(tx => computeTxId(tx));
        const view = newBlockView();
        const result = await checkAndApply(view, transactions, resolved, detached, txids, creatorId, { label: `set ${setNumber}`, signatureChecks });
        const reasons: Record<string, string> = {};
        for (const verdict of result.verdicts) {
            if (!verdict.valid && verdict.reason) {
                reasons[verdict.txid] = verdict.reason;
            }
        }
        const signed = await this.signSet(setNumber, parentHash, result.verdicts.map(v => ({ txid: v.txid, valid: v.valid })));
        return { attestation: signed.attestation, detached: signed.detached, reasons };
    }
}

/**
 * The outcome of a set check: the signed attestation in its compact form, the detached part with the validator's
 * public key and signatures, and, unsigned, the reason of each invalid transaction by txid
 */
export interface SetCheck {
    attestation: SetAttestation;
    detached: DetachedSignatures;
    reasons: Record<string, string>;
}
