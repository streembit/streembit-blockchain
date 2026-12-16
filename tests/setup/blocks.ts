// tests/setup/blocks.ts
// Helpers for tests that hand a block to an engine the way a peer does.

import type { Block, DetachedSignatures, SetAttestation, Transaction, TransactionSubmission, TxSignParam } from 'streembit-bc-types';
import { computeTxId, mergeDetached } from 'streembit-bc-sdk';
import type { InboundBlockEnvelope } from '../../node/src/consensus/engine/Engine';
import { computeBlockHash, createApprovedBlock } from '../../node/src/core/block/Block';
import { resolveTransactions } from '../../node/src/core/transaction/Transaction';

/** A block with the public keys and signatures its envelopes name, those of its transactions and the two of its header */
export interface SignedBlock {
    block: Block;
    detached: DetachedSignatures;
}

/** The transactions of a set as the engines hold them: compact, their ids, their one detached collection and their resolved copies */
export interface TestSet {
    transactions: Transaction[];
    txids: string[];
    detached: DetachedSignatures;
    resolved: Transaction[];
}

/** The set of signed transactions as signTransaction gives them, each with its detached part */
export function testSet(submissions: TransactionSubmission[]): TestSet {
    const transactions = submissions.map(s => s.transaction);
    const detached = mergeDetached(...submissions.map(s => s.detached));
    return { transactions, txids: transactions.map(tx => computeTxId(tx)), detached, resolved: resolveTransactions(transactions, detached) };
}

/**
 * The block the creator builds from a set and its attestation, with the block's one detached collection: the
 * parts of its transactions, of the attestation (as Validator.signSet gives it) and of the creator approval.
 */
export async function approvedBlock(set: { transactions: Transaction[]; detached: DetachedSignatures }, creatorId: string, creatorKey: TxSignParam, parentHash: string, attested: { attestation: SetAttestation; detached: DetachedSignatures }): Promise<SignedBlock> {
    const signed = await createApprovedBlock(set.transactions, creatorId, creatorKey, parentHash, attested.attestation);
    return { block: signed.block, detached: mergeDetached(set.detached, attested.detached, signed.detached) };
}

/**
 * The envelope a peer sends with a block: the cursor with the block's height, its hash and the creator's state
 * hash (left out to build an envelope without one), the parent hash, and the block and its detached collection as
 * they arrive over HTTP, plain JSON.
 */
export function inboundEnvelope(signed: SignedBlock, height: number, stateHash?: string): InboundBlockEnvelope {
    const hash = computeBlockHash(signed.block);
    const cursor = stateHash === undefined ? { height, hash } : { height, hash, stateHash };
    return { cursor, parentHash: signed.block.header.parentHash, block: JSON.parse(JSON.stringify(signed.block)) as Block, detached: JSON.parse(JSON.stringify(signed.detached)) as DetachedSignatures };
}
