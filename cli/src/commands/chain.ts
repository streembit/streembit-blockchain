import { CommandDef } from './index';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { getBlocksCount, getTipHash, getBlockIndexByCount, getBlock } from '../../../node/src/storage';
import { getBlockSize } from '../../../node/src/core/block/Block';

/**
 * Command: getblockcount
 * Returns the total number of blocks in the chain
 */
export const getBlockCountCmd: CommandDef = {
    name: 'getblockcount',
    summary: 'Get the total number of blocks in the blockchain',
    usage: 'getblockcount',
    handler: async (_args: string[]) => {
        try {
            const blockCount = await getBlocksCount();
            printLine(`Block count: ${blockCount}`);
        } catch (error) {
            printError(`getblockcount failed: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Command: gettiphash
 * Returns the hash of the current chain tip (latest block)
 */
export const getTipHashCmd: CommandDef = {
    name: 'gettiphash',
    summary: 'Get the hash of the current chain tip (latest block)',
    usage: 'gettiphash',
    handler: async (_args: string[]) => {
        try {
            const tipHash = await getTipHash();
            if ((await getBlocksCount()) === 0) {
                printLine('Chain tip: null (no blocks)');
            } else {
                printLine(`Chain tip hash: ${tipHash}`);
            }
        } catch (error) {
            printError(`gettiphash failed: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Command: getchaininfo
 * Returns comprehensive chain information including block count, tip hash, and tip block details
 */
export const getChainInfoCmd: CommandDef = {
    name: 'getchaininfo',
    summary: 'Get comprehensive blockchain information',
    usage: 'getchaininfo',
    handler: async (_args: string[]) => {
        try {
            const blockCount = await getBlocksCount();
            const tipHash = await getTipHash();

            printLine('=== Chain Information ===');
            printLine(`Block count: ${blockCount}`);
            printLine(`Tip hash: ${blockCount > 0 ? tipHash : 'null (no blocks)'}`);

            if (blockCount > 0) {
                // Get tip block details
                const tipBlock = await getBlock(tipHash);
                if (tipBlock) {
                    const tipIndex = await getBlockIndexByCount(blockCount);
                    const size = getBlockSize(tipBlock);

                    printLine('');
                    printLine('=== Tip Block Details ===');
                    printLine(`Block number: ${blockCount}`);
                    printLine(`Hash: ${tipHash}`);
                    printLine(`Timestamp: ${tipBlock.header.timestamp}`);
                    printLine(`Transaction count: ${tipBlock.transactions.length}`);
                    printLine(`Block size: ${size} bytes`);
                    printLine(`Creator ID: ${tipBlock.header.creatorApproval?.creatorId ?? 'N/A'}`);

                    if (tipIndex) {
                        printLine(`Total value: ${tipIndex.totalValue}`);
                    }
                }

                // The first block, for comparison
                if (blockCount > 1) {
                    const firstIndex = await getBlockIndexByCount(1);
                    if (firstIndex) {
                        printLine('');
                        printLine('=== First Block ===');
                        printLine(`Hash: ${firstIndex.hash}`);
                        printLine(`Timestamp: ${firstIndex.timestamp}`);
                    }
                }
            } else {
                printLine('');
                printLine('No blocks in chain');
            }
        } catch (error) {
            printError(`getchaininfo failed: ${toErrorMessage(error)}`);
        }
    }
};
