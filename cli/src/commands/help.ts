// cli/src/commands/help.ts
import { CommandDef, listCommands } from './index';
import { printLine } from '../utils/output';

export const helpCommand: CommandDef = {
    name: 'help',
    summary: 'Show available commands and usage.',
    handler: () => {
        const rows = listCommands().map((c) => {
            const usage = c.usage ? `\n    usage: ${c.usage}` : '';
            return `  ${c.name.padEnd(18)} - ${c.summary}${usage}`;
        });
        printLine('\nCommands:\n' + rows.join('\n') + '\n');
    },
};
