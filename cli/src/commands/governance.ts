import { CommandDef } from './index';
import { printLine, printError, toErrorMessage } from '../utils/output';
import { logger } from '../../../node/src/common/util/logger';
import { NSkey } from 'streembit-bc-types';
import * as Store from '../../../node/src/storage';

function formatInterval(ms: number): string {
    const seconds = ms / 1000;
    const minutes = seconds / 60;
    const hours = minutes / 60;
    const days = hours / 24;

    if (days >= 1) {
        return `${days.toFixed(2)} days`;
    } else if (hours >= 1) {
        return `${hours.toFixed(2)} hours`;
    } else if (minutes >= 1) {
        return `${minutes.toFixed(2)} minutes`;
    } else {
        return `${seconds.toFixed(2)} seconds`;
    }
}

export const getGovernanceRulesCommand: CommandDef = {
    name: 'getgovernancerules',
    summary: 'Display current governance rules',
    usage: 'getgovernancerules',
    handler: async (_args: string[]) => {
        try {
            const key = NSkey.governanceRules();
            const rawRules = await Store.get(key);

            if (!rawRules) {
                printError('No governance rules found. Governance rules not yet published.');
                return;
            }

            const rules = JSON.parse(new TextDecoder().decode(rawRules));

            printLine('=== Governance Rules ===');
            printLine(`Published At: ${new Date(rules.publishedAt).toISOString()}`);
            printLine(`Published By: ${rules.publishedBy}`);

            if (rules.accountableNode) {
                printLine('\nAccountable Node Rules:');
                printLine(`  Jurisdiction Whitelist: ${rules.accountableNode.jurisdictionWhitelist.join(', ')}`);
                printLine(`  Minimum Asset USD: ${rules.accountableNode.minimumAssetUSD}`);
                printLine('  Deposit Requirement:');
                printLine(`    Asset: ${rules.accountableNode.depositRequirement.asset}`);
                printLine(`    Base Amount: ${rules.accountableNode.depositRequirement.baseAmount}`);
                printLine(`    Multiplier: ${rules.accountableNode.depositRequirement.multiplier}`);
                printLine(`    Formula: ${rules.accountableNode.depositRequirement.formula}`);
                printLine(`  Required Disclosures: ${rules.accountableNode.requiredDisclosures.join(', ')}`);
                printLine('  Signing Requirements:');
                printLine(`    Delegated Officer Signatures: ${rules.accountableNode.signingRequirements.delegatedOfficerSignatures}`);
                printLine(`    Threshold M: ${rules.accountableNode.signingRequirements.signatureThresholdM}`);
                printLine(`  Verification Methods: ${rules.accountableNode.verificationMethods.join(', ')}`);
            }

            if (rules.validator) {
                printLine('\nValidator Rules:');
                printLine(`  Minimum Deposit SBRIT: ${rules.validator.minimumDepositSBRIT}`);
                printLine(`  Attestation Requirement: ${rules.validator.attestationRequirement}`);
            }

            if (rules.notes) {
                printLine(`\nNotes: ${rules.notes}`);
            }

        } catch (error) {
            logger.error('getgovernancerules command failed', { error });
            printError(`getgovernancerules failed: ${toErrorMessage(error)}`);
        }
    }
};

export const getMintRulesCommand: CommandDef = {
    name: 'getmintrules',
    summary: 'Display current mint rules',
    usage: 'getmintrules',
    handler: async (_args: string[]) => {
        try {
            const currentVersionKey = NSkey.governanceCurrentMintRules();
            const rawVersion = await Store.get(currentVersionKey);

            if (!rawVersion) {
                printError('No mint rules found. Mint rules not yet published.');
                return;
            }

            const version = parseInt(new TextDecoder().decode(rawVersion), 10);
            const key = NSkey.governanceMintRules(version);
            const rawRules = await Store.get(key);

            if (!rawRules) {
                printError(`Mint rules version ${version} not found.`);
                return;
            }

            const rules = JSON.parse(new TextDecoder().decode(rawRules));

            printLine(`=== Mint Rules ===`);
            printLine(`Published At: ${new Date(rules.publishedAt).toISOString()}`);
            printLine(`Published By: ${rules.publishedBy}`);
            printLine(`\nMinting Schedule:`);
            printLine(`  Interval: ${formatInterval(rules.intervalMilliSeconds)}`);
            printLine(`  Amount Per Interval: ${rules.amountPerInterval} SBRIT`);
            printLine(`\nAllocation (percent of the amount per interval):`);
            printLine(`  Each ACTIVE Accountable Node: ${rules.accountableNodeShare}%`);
            printLine(`  Each ACTIVE validator: ${rules.validatorShare}%, or an equal part of the remainder when that is less`);
            printLine(`\nEligibility:`);
            printLine(`  Exclude Slashed: ${rules.excludeSlashed}`);
            printLine(`  Exclude Unbonding: ${rules.excludeUnbonding}`);

            if (rules.notes) {
                printLine(`\nNotes: ${rules.notes}`);
            }

        } catch (error) {
            logger.error('getmintrules command failed', { error });
            printError(`getmintrules failed: ${toErrorMessage(error)}`);
        }
    }
};

export const getCurrentMintVersionCommand: CommandDef = {
    name: 'getcurrentmintversion',
    summary: 'Display the current mint rules version number',
    usage: 'getcurrentmintversion',
    handler: async (_args: string[]) => {
        try {
            const key = NSkey.governanceCurrentMintRules();
            const rawVersion = await Store.get(key);

            if (!rawVersion) {
                printError('No mint rules version found. Mint rules not yet published.');
                return;
            }

            const version = new TextDecoder().decode(rawVersion);
            printLine(`Current Mint Rules Version: ${version}`);

        } catch (error) {
            logger.error('getcurrentmintversion command failed', { error });
            printError(`getcurrentmintversion failed: ${toErrorMessage(error)}`);
        }
    }
};

// ============= NEW GOV COMMAND =============

async function showGovernanceRules(): Promise<void> {
    const key = NSkey.governanceRules();
    const rawRules = await Store.get(key);

    if (!rawRules) {
        printError('No governance rules found. Governance rules not yet published.');
        return;
    }

    const rules = JSON.parse(new TextDecoder().decode(rawRules));

    printLine('=== Governance Rules ===');
    printLine(`Published At: ${new Date(rules.publishedAt).toISOString()}`);
    printLine(`Published By: ${rules.publishedBy}`);

    if (rules.accountableNode) {
        printLine('\nAccountable Node Rules:');
        printLine(`  Jurisdiction Whitelist: ${rules.accountableNode.jurisdictionWhitelist.join(', ')}`);
        printLine(`  Minimum Asset USD: ${rules.accountableNode.minimumAssetUSD}`);
        printLine('  Deposit Requirement:');
        printLine(`    Asset: ${rules.accountableNode.depositRequirement.asset}`);
        printLine(`    Base Amount: ${rules.accountableNode.depositRequirement.baseAmount}`);
        printLine(`    Multiplier: ${rules.accountableNode.depositRequirement.multiplier}`);
        printLine(`    Formula: ${rules.accountableNode.depositRequirement.formula}`);
        printLine(`  Required Disclosures: ${rules.accountableNode.requiredDisclosures.join(', ')}`);
        printLine('  Signing Requirements:');
        printLine(`    Delegated Officer Signatures: ${rules.accountableNode.signingRequirements.delegatedOfficerSignatures}`);
        printLine(`    Threshold M: ${rules.accountableNode.signingRequirements.signatureThresholdM}`);
        printLine(`  Verification Methods: ${rules.accountableNode.verificationMethods.join(', ')}`);
    }

    if (rules.validator) {
        printLine('\nValidator Rules:');
        printLine(`  Minimum Deposit SBRIT: ${rules.validator.minimumDepositSBRIT}`);
        printLine(`  Attestation Requirement: ${rules.validator.attestationRequirement}`);
    }

    if (rules.notes) {
        printLine(`\nNotes: ${rules.notes}`);
    }
}

async function showSBRITMintRules(): Promise<void> {
    const currentVersionKey = NSkey.governanceCurrentMintRules();
    const rawVersion = await Store.get(currentVersionKey);

    if (!rawVersion) {
        printError('No mint rules found. Mint rules not yet published.');
        return;
    }

    const version = parseInt(new TextDecoder().decode(rawVersion), 10);
    const key = NSkey.governanceMintRules(version);
    const rawRules = await Store.get(key);

    if (!rawRules) {
        printError(`Mint rules version ${version} not found.`);
        return;
    }

    const rules = JSON.parse(new TextDecoder().decode(rawRules));

    printLine(`=== SBRIT Mint Rules ===`);
    printLine(`Published At: ${new Date(rules.publishedAt).toISOString()}`);
    printLine(`Published By: ${rules.publishedBy}`);
    printLine(`\nMinting Schedule:`);
    printLine(`  Interval: ${formatInterval(rules.intervalMilliSeconds)}`);
    printLine(`  Amount Per Interval: ${rules.amountPerInterval} SBRIT`);
    printLine(`\nAllocation (percent of the amount per interval):`);
    printLine(`  Each ACTIVE Accountable Node: ${rules.accountableNodeShare}%`);
    printLine(`  Each ACTIVE validator: ${rules.validatorShare}%, or an equal part of the remainder when that is less`);
    printLine(`\nEligibility:`);
    printLine(`  Exclude Slashed: ${rules.excludeSlashed}`);
    printLine(`  Exclude Unbonding: ${rules.excludeUnbonding}`);

    if (rules.notes) {
        printLine(`\nNotes: ${rules.notes}`);
    }
}

export const govCommand: CommandDef = {
    name: 'gov',
    summary: 'Display governance configuration',
    usage: 'gov <rules|sbrit>',
    handler: async (args: string[]) => {
        try {
            const subcommand = args[0]?.toLowerCase();

            if (!subcommand) {
                printLine('Usage: gov <rules|sbrit>');
                printLine('  gov rules  - Show governance rules (accountable node, validator requirements)');
                printLine('  gov sbrit  - Show current SBRIT mint rules');
                return;
            }

            switch (subcommand) {
                case 'rules':
                    await showGovernanceRules();
                    break;
                case 'sbrit':
                    await showSBRITMintRules();
                    break;
                default:
                    printError(`Unknown subcommand: ${subcommand}`);
                    printLine('Usage: gov <rules|sbrit>');
                    break;
            }

        } catch (error) {
            logger.error('gov command failed', { error });
            printError(`gov command failed: ${toErrorMessage(error)}`);
        }
    }
};
