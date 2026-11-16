import {
    GenesisPolicyTx,
    GenesisBlock,
    NSkey,
    BatchOp,
    Transaction,
    type BootstrapPolicy
} from 'streembit-bc-types';
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { type BootstrapCompletion } from 'streembit-bc-types';
import { ChainId, GetBootstrapPolicy } from '../../common/services/config';
import { get } from '../../storage/index';

/** The contract methods a BOOTSTRAP_CALL may call */
export const BOOTSTRAP_METHODS: readonly string[] = ['initialize', 'publishRules', 'publishMintRules', 'register', 'approve', 'approveApplication'];

/** The bootstrap policy genesis recorded in state, null before genesis */
export async function readBootstrapPolicy(): Promise<BootstrapPolicy | null> {
    const raw = await get(NSkey.bootstrapPolicy());
    return raw ? JSON.parse(Buffer.from(raw).toString()) as BootstrapPolicy : null;
}

/** The completion record approveApplication wrote, null while the bootstrap is open */
export async function readBootstrapCompletion(): Promise<BootstrapCompletion | null> {
    const raw = await get(NSkey.bootstrapCompletion());
    return raw ? JSON.parse(Buffer.from(raw).toString()) as BootstrapCompletion : null;
}

/** The canonical bytes of a policy: the four fields in fixed order, deterministic JSON, the same on creation and replay */
export function bootstrapPolicyBytes(policy: BootstrapPolicy): Uint8Array {
    return encodeDeterministicJSON({
        accountableNode: { nodeId: policy.accountableNode.nodeId, publicKey: policy.accountableNode.publicKey },
        validators: policy.validators.map(v => ({ validatorId: v.validatorId, publicKey: v.publicKey })),
        approvalThreshold: policy.approvalThreshold,
        approvalSender: policy.approvalSender
    });
}

/** True when a recorded policy is the published one of this node's config */
export function matchesConfiguredPolicy(policy: BootstrapPolicy): boolean {
    try {
        return Buffer.compare(Buffer.from(bootstrapPolicyBytes(policy)), Buffer.from(bootstrapPolicyBytes(GetBootstrapPolicy()))) === 0;
    } catch {
        return false;
    }
}

/** The genesis policy transaction's state: the bootstrap policy record that contracts and node validation read */
export function buildGenesisPolicyStates(policyTx: GenesisPolicyTx): BatchOp[] {
    return [{
        type: 'put',
        key: NSkey.bootstrapPolicy(),
        value: Buffer.from(bootstrapPolicyBytes(policyTx.policy))
    }];
}

function buildBlockHeaderStates(genesisBlock: GenesisBlock): BatchOp[] {
    const batchOps: BatchOp[] = [];

    batchOps.push({
        type: 'put',
        key: NSkey.genesisConfig('chain_id'),
        value: Buffer.from(ChainId().toString())
    });

    // Genesis timestamp is taken from the genesis block itself (same value on creation and replay)
    batchOps.push({
        type: 'put',
        key: NSkey.genesisTimestamp(),
        value: Buffer.from(genesisBlock.header.timestamp.toString())
    });

    return batchOps;
}


function buildBlockConfigStates(block: GenesisBlock): BatchOp[] {
    const batchOps: BatchOp[] = [];

    const transactions: Transaction[] = block.transactions

    // Store serialized transactions for reference
    batchOps.push({
        type: 'put',
        key: NSkey.genesisConfig('transactions'),
        value: Buffer.from(JSON.stringify(transactions))
    });

    // Store serialized block for reference
    batchOps.push({
        type: 'put',
        key: NSkey.genesisBlock(),
        value: Buffer.from(JSON.stringify(block))
    });

    return batchOps;
}


function getGenesisProcessedState(): BatchOp {
    const batchOp : BatchOp = {
        type: 'put',
        key: NSkey.genesisProcessed(),
        value: Buffer.from('true')
    };
    return batchOp;
}


export function buildGenesisBlockStates(genesisBlock: GenesisBlock): BatchOp[] {
    const batchOps: BatchOp[] = [];

    const blockheaderOps = buildBlockHeaderStates(genesisBlock);
    batchOps.push(...blockheaderOps);

    const blockConfigOps = buildBlockConfigStates(genesisBlock);
    batchOps.push(...blockConfigOps);

    const processedState = getGenesisProcessedState();
    batchOps.push(processedState);

    return batchOps;
}