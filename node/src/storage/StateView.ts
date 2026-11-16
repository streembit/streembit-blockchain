/**
 * StateView - the in-block state overlay
 *
 * One layer of key to value (or delete) over a parent: the committed store under the block layer, the block
 * layer under a transaction's savepoint (child). A read tries the layer, then the parent. Every key the view
 * reads or writes is recorded at first touch with the value the parent held: the read cache, since the parent
 * never changes while the view is in use (one pass at a time, one child at a time), and on a child the
 * before-values of the state diff.
 *
 * While a pass runs, every state write goes through the view (the storage facade refuses direct writes inside
 * a pass); the commit turns the block layer into one batch after the pass, the block's published marker
 * included: a committed block is final, nothing is ever rolled back. Fees are accumulated per asset and
 * credited to the block's attester once at commit, so no verdict depends on who attests.
 */

import type { BatchOp } from 'streembit-bc-types';
import { dec } from '../common/services/decimal';

export interface StateReader {
    get(key: string): Promise<Uint8Array | undefined>;
}

/** One key a transaction wrote: the value before the transaction and after it (undefined = absent) */
export interface StateLogEntry {
    key: string;
    before: Uint8Array | undefined;
    after: Uint8Array | undefined;
}

/** One fee a transaction pays, accumulated for the attester */
export interface FeeEntry {
    asset: string;
    amount: string;
}

export interface MergeResult {
    entries: StateLogEntry[];
    fees: FeeEntry[];
}

export class StateView implements StateReader {
    // The layer: undefined marks a delete
    private readonly layer = new Map<string, Uint8Array | undefined>();
    // The parent's value at first touch, for every key read or written through this view
    private readonly touched = new Map<string, Uint8Array | undefined>();
    private readonly fees: FeeEntry[] = [];

    constructor(private readonly parent: StateReader) {
    }

    /** The value in the layer, else the parent's value at first touch */
    public async get(key: string): Promise<Uint8Array | undefined> {
        if (this.layer.has(key)) {
            return this.layer.get(key);
        }
        return this.touch(key);
    }

    public async has(key: string): Promise<boolean> {
        return (await this.get(key)) !== undefined;
    }

    public async put(key: string, value: Uint8Array): Promise<void> {
        await this.touch(key);
        this.layer.set(key, value);
    }

    public async del(key: string): Promise<void> {
        await this.touch(key);
        this.layer.set(key, undefined);
    }

    /** Apply batch operations to the layer, in order */
    public async applyOps(ops: BatchOp[]): Promise<void> {
        for (const op of ops) {
            if (op.type === 'put') {
                if (!op.value) {
                    throw new Error(`StateView: put without a value for key ${op.key}`);
                }
                await this.put(op.key, op.value);
            } else if (op.type === 'del') {
                await this.del(op.key);
            } else {
                throw new Error(`StateView: unknown batch operation ${(op as BatchOp).type}`);
            }
        }
    }

    /** Record a fee the current transaction pays; credited to the attester at commit */
    public addFee(asset: string, amount: string): void {
        this.fees.push({ asset, amount });
    }

    /** A savepoint over this view, for one transaction */
    public child(): StateView {
        return new StateView(this);
    }

    /**
     * Take a child's writes and fees into this layer. Returns one entry per key the child wrote, with the value
     * this view held before (the child's first-touch value) and the value after, and the child's fees.
     */
    public merge(child: StateView): MergeResult {
        const entries: StateLogEntry[] = [];
        for (const [key, after] of child.layer) {
            const before = child.touched.get(key);
            this.layer.set(key, after);
            entries.push({ key, before, after });
        }
        const fees = [...child.fees];
        this.fees.push(...fees);
        return { entries, fees };
    }

    /** The fees accumulated so far, summed per asset */
    public feeTotals(): Map<string, string> {
        const totals = new Map<string, string>();
        for (const fee of this.fees) {
            const current = totals.get(fee.asset) ?? '0';
            totals.set(fee.asset, dec(current).plus(fee.amount).toString());
        }
        return totals;
    }

    /** The batch that commits the layer */
    public toBatchOps(): BatchOp[] {
        const ops: BatchOp[] = [];
        for (const [key, value] of this.layer) {
            ops.push(value === undefined ? { type: 'del', key } : { type: 'put', key, value });
        }
        return ops;
    }

    /** Keys written in the layer */
    public size(): number {
        return this.layer.size;
    }

    private async touch(key: string): Promise<Uint8Array | undefined> {
        if (this.touched.has(key)) {
            return this.touched.get(key);
        }
        const value = await this.parent.get(key);
        this.touched.set(key, value);
        return value;
    }
}
