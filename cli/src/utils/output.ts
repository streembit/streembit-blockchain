import chalk from 'chalk';

export const printLine = (message: string): void => {
    console.log(message);
};

export const printError = (message: string): void => {
    console.error(chalk.red(`Error: ${message}`));
};

export const toErrorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
