/**
 * The operator commands of a node: a table that maps a command name to its handler.
 *
 * The command channel knows nothing about the commands: it looks a name up here and answers with the handler's
 * result. A new command is one definition and one line in registerCommands. A handler does no work of its own; it
 * calls the service that owns the concern.
 */

import { IsCreatorIdentity, GetNodeIdentity } from '../../common/services/config';
import { getNodeStatus, makeActive, makeStandby } from '../../common/services/cluster';
import { nodeStatusPayload } from '../rest/routes/public/handlers';
import { readValue } from '../../storage';
import { AppError, ErrorCode } from '../../common/errors';

export type CommandParams = Record<string, unknown>;
export type CommandResult = Record<string, unknown>;

export interface CommandDef {
    name: string;
    summary: string;
    handler: (params: CommandParams) => Promise<CommandResult>;
}

const table = new Map<string, CommandDef>();

export function getCommand(name: string): CommandDef | undefined {
    return table.get(name);
}

export function listCommands(): CommandDef[] {
    return Array.from(table.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The machine's own view: which node this is, whether the machine is active or standby (null on a validator),
 * and what the public status route reports. Active or standby is internal and is reported here only.
 */
const statusCommand: CommandDef = {
    name: 'status',
    summary: 'The status of this node: active or standby, height and tip, the validators as this node sees them',
    handler: async () => {
        const identity = GetNodeIdentity();
        return { nodeId: identity.nodeId, role: identity.role, status: getNodeStatus(), ...(await nodeStatusPayload()) };
    }
};

/** The node's own stored state for one storage key (the key formats: NSkey in streembit-bc-types), as last committed */
const getValueCommand: CommandDef = {
    name: 'get',
    summary: 'The value this node stores under one storage key: get key=<storage key>',
    handler: async (params) => {
        const key = params.key;
        if (typeof key !== 'string' || key.length === 0) {
            throw new AppError(ErrorCode.ERR_INVALID_JSON, 'The get command needs the parameter key=<storage key>');
        }
        return { key, value: await readValue(key) };
    }
};

const setActiveCommand: CommandDef = {
    name: 'set-active',
    summary: 'Make this machine the active machine of the Accountable Node',
    handler: async () => ({ status: await makeActive() })
};

const setStandbyCommand: CommandDef = {
    name: 'set-standby',
    summary: 'Make this machine a standby machine of the Accountable Node',
    handler: async () => ({ status: await makeStandby() })
};

/**
 * Fill the table with the commands of this node's role. Every node answers status and get; only a machine of the
 * Accountable Node has an active or standby status to set.
 */
export function registerCommands(): void {
    table.clear();
    table.set(statusCommand.name, statusCommand);
    table.set(getValueCommand.name, getValueCommand);
    if (IsCreatorIdentity()) {
        table.set(setActiveCommand.name, setActiveCommand);
        table.set(setStandbyCommand.name, setStandbyCommand);
    }
}
