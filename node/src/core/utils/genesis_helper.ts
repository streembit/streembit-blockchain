import { NSkey, type BootstrapPolicy } from 'streembit-bc-types';
import { encodeDeterministicJSON, blake2b256, bytesToHex } from 'streembit-bc-sdk';
import { type BootstrapCompletion } from 'streembit-bc-types';
import { Network, GetBootstrapPolicyFile } from '../../common/services/config';
import { logger } from '../../common/util/logger';
import { get, batch } from '../../storage/index';

/** The contract methods a BOOTSTRAP_CALL may call */
export const BOOTSTRAP_METHODS: readonly string[] = ['initialize', 'publishRules', 'publishMintRules', 'register', 'approve', 'approveApplication'];

/** The bootstrap policy in the chain state, null in a store that has not been given one */
export async function readBootstrapPolicy(): Promise<BootstrapPolicy | null> {
    const raw = await get(NSkey.bootstrapPolicy());
    return raw ? JSON.parse(Buffer.from(raw).toString()) as BootstrapPolicy : null;
}

/** The completion record approveApplication wrote, null while the bootstrap is open */
export async function readBootstrapCompletion(): Promise<BootstrapCompletion | null> {
    const raw = await get(NSkey.bootstrapCompletion());
    return raw ? JSON.parse(Buffer.from(raw).toString()) as BootstrapCompletion : null;
}

/** The canonical bytes of a policy: the four fields in fixed order, deterministic JSON, the same on every node */
export function bootstrapPolicyBytes(policy: BootstrapPolicy): Uint8Array {
    return encodeDeterministicJSON({
        accountableNode: { nodeId: policy.accountableNode.nodeId, publicKey: policy.accountableNode.publicKey },
        validators: policy.validators.map(v => ({ validatorId: v.validatorId, publicKey: v.publicKey })),
        approvalThreshold: policy.approvalThreshold,
        approvalSender: policy.approvalSender
    });
}

/** The hash of a policy an operator compares with the published one: hex of blake2b256 over its canonical bytes */
export function bootstrapPolicyHash(policy: BootstrapPolicy): string {
    return bytesToHex(blake2b256(bootstrapPolicyBytes(policy)));
}

/**
 * Give a store without a policy the one of the policy file the config names: the bootstrap policy and the
 * genesis timestamp, in one batch. A store that holds a policy is not written; a stored policy that differs
 * from the file's stops the node. Called once, when the node opens its storage.
 */
export async function writeBootstrapPolicy(): Promise<void> {
    const file = GetBootstrapPolicyFile();
    const policyBytes = Buffer.from(bootstrapPolicyBytes(file.policy));

    const stored = await get(NSkey.bootstrapPolicy());
    if (stored) {
        if (Buffer.compare(Buffer.from(stored), policyBytes) !== 0) {
            throw new Error(`The bootstrap policy in the store differs from the policy file ${file.name}: this store belongs to another chain`);
        }
        return;
    }

    await batch([
        { type: 'put', key: NSkey.bootstrapPolicy(), value: policyBytes },
        { type: 'put', key: NSkey.genesisTimestamp(), value: Buffer.from(file.genesisTimestamp.toString()) }
    ]);
    logger.info(`[bootstrap] policy ${file.name} written to the store: network ${Network()}, genesis timestamp ${file.genesisTimestamp}, policy hash ${bootstrapPolicyHash(file.policy)}`);
}
