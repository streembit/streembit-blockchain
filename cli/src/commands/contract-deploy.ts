/**
 * Contract deployment CLI command
 *
 * Deploys a compiled smart contract by constructing a TxType.CONTRACT transaction
 * using the existing transaction creator pipeline, then submits it to the mempool
 * with validator attestation.
 */

import { CommandDef } from './index';
import { parseArgs } from '../utils/args';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { ChainId } from '../../../node/src/common/services/config';
import { createContractAddress, decodePublicKey, decodeSecret } from 'streembit-bc-sdk';
import { DeployContractTx } from '../../../node/src/core/transaction/Transaction';

function ensurePrefixedPath(codePath: string): void {
    const requiredPrefix = 'dist/node/smart-contracts/';
    if (!codePath.startsWith(requiredPrefix)) {
        throw new Error(
            `--code must point to compiled contract under ${requiredPrefix}. Received: ${codePath}`
        );
    }
}

export const contractDeployCommand: CommandDef = {
    name: 'contract-deploy',
    summary: 'Deploy a compiled smart contract (TxType.CONTRACT).',
    usage: 'contract-deploy --from <address> --public-key <public key string> --private-key <secret string> --code <dist/...js>',
    handler: async (args: string[]) => {
        try {
            const { options } = parseArgs(args);

            const from = options.get('from');
            const publicKey = options.get('public-key');
            const privateKey = options.get('private-key');
            const codePath = options.get('code');

            const missing: string[] = [];
            if (!from) missing.push('--from');
            if (!publicKey) missing.push('--public-key');
            if (!privateKey) missing.push('--private-key');
            if (!codePath) missing.push('--code');

            if (missing.length > 0) {
                printError(`Missing required options: ${missing.join(', ')}`);
                return;
            }

            ensurePrefixedPath(codePath!);

            // The key strings a person gives, read once into the key pair; the transaction creator checks the pair
            const signer = { ...decodePublicKey(publicKey!), keysecret: decodeSecret(privateKey!).keysecret };

            const chainId = ChainId();
            const contractAddress = createContractAddress(codePath!, signer, chainId);

            printLine(`Derived contract address: ${contractAddress}`);

            const deployResult = await DeployContractTx(
                from!,
                contractAddress,
                signer,
                codePath!
            );

            printLine('Contract deployment submitted successfully.');
            printLine(`  Contract Address: ${contractAddress}`);
            printLine(`  Result: ${deployResult}`);

        } catch (error) {
            printError(`Contract deployment failed: ${toErrorMessage(error)}`);
        }
    }
};
