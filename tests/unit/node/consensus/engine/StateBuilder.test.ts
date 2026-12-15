// tests/unit/node/consensus/engine/StateBuilder.test.ts
// The transaction index of the public API (one tx/<txid> key per transaction, no per-address index) and the fee
// credit at commit: the fees a pass accumulated are credited to the attester once per asset on top of the
// balance the view holds.

import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import * as Store from '../../../../../node/src/storage/index';
import { StateBuilder } from '../../../../../node/src/consensus/engine/StateBuilder';
import { encodeDeterministic, decodeDeterministic, computeTxId } from 'streembit-bc-sdk';
import { createUserAddress } from 'streembit-bc-sdk';
import { createKeyPair } from 'streembit-bc-sdk';
import { NSkey, AssetId, SBRIT_FEE_AMOUNT, SCHEME_ED25519_MLDSA65, CHAIN_ID } from 'streembit-bc-types';
import type { BatchOp } from 'streembit-bc-types';

const ATTESTOR = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
const OTHER = createUserAddress(createKeyPair(SCHEME_ED25519_MLDSA65));
const ATTESTOR_KEY = NSkey.accountBalance(ATTESTOR, AssetId.SBRIT);

function valueOf(op: BatchOp): string {
    return decodeDeterministic(op.value as Uint8Array);
}

describe('StateBuilder.creditFees', () => {
    beforeAll(async () => {
        setupTests('state-builder');
        const db = await Store.makeStorage('memory', { type: 'memory' });
        Store.configureStorage(db);
        await Store.put(ATTESTOR_KEY, encodeDeterministic('100'));
    });

    afterAll(() => {
        cleanupTestEnvironment('state-builder');
    });

    it('credits the accumulated fees once per asset on top of the balance the view holds', async () => {
        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            // Three transactions paid SBRIT fees, one paid a fee in a second asset; one of them also paid the attestor 5
            view.addFee(AssetId.SBRIT, SBRIT_FEE_AMOUNT);
            view.addFee(AssetId.SBRIT, SBRIT_FEE_AMOUNT);
            await view.put(ATTESTOR_KEY, encodeDeterministic('105'));
            view.addFee(AssetId.SBRIT, SBRIT_FEE_AMOUNT);
            view.addFee('OTHER', '0.01');
            await StateBuilder.creditFees(ATTESTOR);
        });

        const ops = view.toBatchOps();
        expect(ops.filter(op => op.key === ATTESTOR_KEY)).toHaveLength(1);
        expect(valueOf(ops.find(op => op.key === ATTESTOR_KEY)!)).toBe('105.03');
        expect(valueOf(ops.find(op => op.key === NSkey.accountBalance(ATTESTOR, 'OTHER'))!)).toBe('0.01');
    });

    it('credits nothing when no fee was accumulated', async () => {
        const view = Store.newBlockView();
        await Store.runPass(view, async () => {
            await StateBuilder.creditFees(ATTESTOR);
        });
        expect(view.toBatchOps()).toEqual([]);
    });
});

// The transaction index of the public API: tx/<txid> holds the block hash, one key per transaction of the block.
describe('StateBuilder.addTransactionIndex', () => {
    const BLOCK_HASH = 'ab'.repeat(32);

    function transfer(from: string, to: string, sequence: number): any {
        return { type: 'transfer', from, to, amount: '1', asset: AssetId.SBRIT, sequence, timestamp: 1760700000000, salt: 'cd'.repeat(16), chainId: CHAIN_ID.DEVNET_1, version: 1, signature: [] };
    }

    it('writes one txid entry per transaction of the block and nothing per address', () => {
        const txs = [transfer(ATTESTOR, OTHER, 1), transfer(OTHER, ATTESTOR, 1), transfer(ATTESTOR, OTHER, 2)];
        const txIds = txs.map(tx => computeTxId(tx));
        const ops = StateBuilder.addTransactionIndex({ header: {} as any, transactions: txs }, BLOCK_HASH, txIds);

        expect(ops).toHaveLength(3);
        expect(ops.every(op => op.type === 'put' && valueOf(op) === BLOCK_HASH)).toBe(true);
        expect(ops.map(op => op.key)).toEqual(txIds.map(txid => NSkey.txIndex(txid)));
    });
});
