// cli/src/commands/exit.ts
import { CommandDef } from './index';
import { printLine } from '../utils/output';

export const exitCommand: CommandDef = {
    name: 'exit',
    summary: 'Exit the CLI.',
    handler: () => {
        printLine('Shutting down. Bye!');
        process.exit(0);
    },
};
