import * as Store from '../../storage/index';
import { NSkey, BatchOp } from 'streembit-bc-types';
import { logger } from '../../common/util/logger';
import { ChainId, Version, GetBootstrapPolicy } from '../../common/services/config';
import { computeTxId } from 'streembit-bc-sdk';

import {
    TxType,
    GENESIS_FROM,
    GENESIS_TX_SIGNATURE,
    GENESIS_SALT,
    type BootstrapPolicy,
    type GenesisPolicyTx,
    type Transaction
} from 'streembit-bc-types';

import { AssetId } from 'streembit-bc-types';

import { GenesisBlock } from 'streembit-bc-types';
import {
    createGenesisBlock,
    createBlockIndex,
    serializeBlock,
    computeBlockHash
} from '../../core/block/Block';

import {
    buildGenesisPolicyStates,
    buildGenesisBlockStates
} from '../utils/genesis_helper';

import * as Synchronizer from '../../consensus/integration/Synchronizer';
import { StateBuilder } from '../../consensus/engine/StateBuilder';

/**
 * Main genesis initialization function
 * Idempotent - safe to call multiple times
 */
export async function CreateGenesis(): Promise<void> {
    try {
        // Check if genesis already processed (idempotent)
        const isProcessed = await Store.get(NSkey.genesisProcessed());
        if (isProcessed) {
            throw new Error('duplicated Genesis is not allowed, Genesis exists already.');
        }

        logger.debug('Starting genesis initialization', { chainId: ChainId() });

        // Genesis timestamp: captured once, recorded in the genesis block and chain state
        const genesisTimestamp = Date.now();

        logger.debug(`Genesis timestamp: ${genesisTimestamp}`);

        //  Create genesis transactions
        const transactions = await createGenesisTransactions(genesisTimestamp);

        // Create te block containing genesis transactions
        const block: GenesisBlock = createGenesisBlock(transactions, genesisTimestamp);

        // persist genesis state atomically
        await persistGenesis(block);
    }
    catch (error) {
        throw error;
    }
}

/**
 * Genesis summary for the CLI: chain id, timestamp, the recorded bootstrap policy, the genesis transactions and block
 */
export async function GetGenesisInfo(): Promise<string> {
    const decoder = new TextDecoder();

    const response: any = {
        error: null,
        isExists: false,
        config: {
            chainId: null,
            timestamp: null
        },
        policy: null,
        transactions: null,
        block: null
    };

    const returnWithError = (message: string): string => {
        response.error = message;
        return JSON.stringify(response);
    };

    const processedFlag = await Store.get(NSkey.genesisProcessed());
    if (!processedFlag) {
        return JSON.stringify(response);
    }

    response.isExists = true;

    const chainIdRaw = await Store.get(NSkey.genesisConfig('chain_id'));
    if (!chainIdRaw) {
        return returnWithError('Invalid Genesis data: chainId is missing');
    }
    response.config.chainId = decoder.decode(chainIdRaw);

    const timestampRaw = await Store.get(NSkey.genesisTimestamp());
    if (!timestampRaw) {
        return returnWithError('Invalid Genesis data: timestamp is missing');
    }
    response.config.timestamp = decoder.decode(timestampRaw);

    const policyRaw = await Store.get(NSkey.bootstrapPolicy());
    if (!policyRaw) {
        return returnWithError('Invalid Genesis data: bootstrap policy is missing');
    }
    try {
        response.policy = JSON.parse(decoder.decode(policyRaw)) as BootstrapPolicy;
    } catch {
        return returnWithError('Invalid Genesis data: bootstrap policy payload is malformed');
    }

    const transactionsRaw = await Store.get(NSkey.genesisConfig('transactions'));
    if (!transactionsRaw) {
        return returnWithError('Invalid Genesis data: transactions list is missing');
    }
    try {
        response.transactions = JSON.parse(decoder.decode(transactionsRaw)) as Transaction[];
    } catch {
        return returnWithError('Invalid Genesis data: transactions payload is malformed');
    }

    const blockRaw = await Store.get(NSkey.genesisBlock());
    if (!blockRaw) {
        return returnWithError('Invalid Genesis data: genesis block is missing');
    }
    try {
        response.block = JSON.parse(decoder.decode(blockRaw)) as GenesisBlock;
    } catch {
        return returnWithError('Invalid Genesis data: genesis block payload is malformed');
    }

    return JSON.stringify(response);
}

async function persistGenesis(block: GenesisBlock): Promise<void> {

    // The genesis block has its own pass: the bootstrap policy state from the shared helper, one savepoint per
    // transaction in block order so the state diff is the one Engine.SubmitBlock builds
    const view = Store.newBlockView();
    const genesisHash = computeBlockHash(block);
    await Store.runPass(view, async () => {
        const txLogs: Store.StateLogEntry[][] = [];
        for (const tx of block.transactions) {
            let ops: BatchOp[] = [];
            if (tx.type === TxType.GENESIS) {
                ops = buildGenesisPolicyStates(tx as GenesisPolicyTx);
            }
            const savepoint = view.child();
            await savepoint.applyOps(ops);
            txLogs.push(view.merge(savepoint).entries);
        }

        // Block data (blk/<hash>), index (bidx/<hash>) with blockCount 1, reverse index (bcnt/1), tip, count and
        // the published marker, in the block's own batch
        await view.applyOps([
            { type: 'put', key: NSkey.blockData(genesisHash), value: serializeBlock(block) },
            { type: 'put', key: NSkey.blockIndex(genesisHash), value: Buffer.from(JSON.stringify(createBlockIndex(block, 1, genesisHash))) },
            { type: 'put', key: NSkey.blockCountIndex(1), value: Buffer.from(genesisHash) },
            { type: 'put', key: NSkey.metaTip(), value: Buffer.from(genesisHash) },
            { type: 'put', key: NSkey.metaBlockCount(), value: Buffer.from('1') },
            StateBuilder.addPublishedMarker(genesisHash)
        ]);

        // Genesis block states from the helper
        await view.applyOps(buildGenesisBlockStates(block));

        // State diff of block 1 for the read mirror, same builder and batch rule as every later block
        await view.applyOps([await StateBuilder.addStateDiff(1, genesisHash, block, txLogs, block.transactions.map(tx => computeTxId(tx)), [], null)]);
    });

    // Execute atomic batch operation
    // ALL operations succeed or ALL fail
    const batchOps = view.toBatchOps();
    try {
        await Store.batch(batchOps);
        logger.debug(`Genesis processed atomically with ${batchOps.length} operations`);

        // Publish genesis block to transport (same flow as Engine.SubmitBlock)
        // This writes the published marker and propagates to other nodes
        await Synchronizer.publishBlock(block, 1);
        logger.debug('[Genesis] Genesis block published to transport');

    } catch (error) {
        logger.error('Genesis batch operation failed', { error });
        throw new Error('Failed to process genesis: ' + (error as Error).message);
    }
}

/**
 * The genesis transactions: one transaction recording the bootstrap policy of this node's config. Genesis creates
 * no SBRIT, deploys no contract and allocates nothing.
 */
async function createGenesisTransactions(genesisTimestamp: number): Promise<Transaction[]> {
    const configured = GetBootstrapPolicy();
    const policy: BootstrapPolicy = {
        accountableNode: { nodeId: configured.accountableNode.nodeId, publicKey: configured.accountableNode.publicKey },
        validators: configured.validators.map(v => ({ validatorId: v.validatorId, publicKey: v.publicKey })),
        approvalThreshold: configured.approvalThreshold,
        approvalSender: configured.approvalSender
    };

    const policyTx: GenesisPolicyTx = {
        version: Version(),
        chainId: ChainId(),
        type: TxType.GENESIS,
        from: GENESIS_FROM,
        to: GENESIS_FROM,
        amount: '0',
        asset: AssetId.SBRIT,
        sequence: 0,
        timestamp: genesisTimestamp,
        salt: GENESIS_SALT,
        signature: [GENESIS_TX_SIGNATURE],
        policy,
        fee: null
    };

    return [policyTx];
}
