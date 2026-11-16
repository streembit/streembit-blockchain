/**
 * Common Input Utilities
 *
 * Provides reusable functions for handling user input in CLI commands
 * - Password input with hidden characters
 * - Text input with validation
 * - Retry loops for invalid input
 * - Confirmations and menu selections
 */

import * as readline from 'readline';

import { logger } from '../../../node/src/common/util/logger';
import { validatePassword as validatePasswordComplexity } from 'streembit-bc-sdk';

/**
 * Validator function type
 * Returns true if input is valid, or an error message if invalid
 */
export type InputValidator = (input: string) => boolean | string;

/**
 * Options for input prompts
 */
export interface InputOptions {
    validator?: InputValidator;
    allowEmpty?: boolean;
    maxRetries?: number;
    hideInput?: boolean;
}

/**
 * Core function to get raw input from user (hidden or visible)
 * @param promptText - The prompt to display
 * @param hideInput - Whether to hide the input (for passwords)
 * @returns The user's input
 */
async function getRawInput(promptText: string, hideInput: boolean = false): Promise<string> {
    if (!hideInput) {
        // Normal visible input
        return new Promise((resolve) => {
            const rl = readline.createInterface({
                input: process.stdin,
                output: process.stdout,
            });

            rl.question(promptText, (answer) => {
                rl.close();
                resolve(answer);
            });
        });
    }
    else {
        // Silent input (no echo to screen)
        return new Promise((resolve, reject) => {
            const stdin = process.stdin;
            const stdout = process.stdout;

            // Write the prompt
            stdout.write(promptText);

            // Check for TTY
            if (!stdin.isTTY) {
                reject(new Error('Password input requires TTY'));
                return;
            }

            let input = '';
            const wasRaw = stdin.isRaw;

            // Remove ALL existing listeners from stdin first
            const existingDataListeners = stdin.listeners('data') as ((...args: any[]) => void)[];
            const existingReadableListeners = stdin.listeners('readable') as ((...args: any[]) => void)[];
            const existingEndListeners = stdin.listeners('end') as ((...args: any[]) => void)[];

            // Remove all listeners temporarily
            stdin.removeAllListeners('data');
            stdin.removeAllListeners('readable');
            stdin.removeAllListeners('end');

            // Set to raw mode
            stdin.setRawMode(true);
            stdin.resume();

            const cleanup = () => {
                stdin.removeListener('data', onData);

                // Restore raw mode based on previous state
                stdin.setRawMode(!!wasRaw);

                // Restore original listeners before resuming
                existingDataListeners.forEach(listener => stdin.on('data', listener));
                existingReadableListeners.forEach(listener => stdin.on('readable', listener));
                existingEndListeners.forEach(listener => stdin.on('end', listener));

                if (wasRaw) {
                    stdin.resume();
                } else {
                    stdin.pause();
                }
            };

            const onData = (chunk: Buffer) => {
                const char = chunk.toString('utf8');

                if (char === '\r' || char === '\n') {
                    cleanup();
                    stdout.write('\n');
                    resolve(input);
                } else if (char === '\u0003') {
                    // Ctrl+C
                    cleanup();
                    stdout.write('\n');
                    process.exit();
                } else if (char === '\u007f' || char === '\b' || char === '\u0008') {
                    // Backspace
                    if (input.length > 0) {
                        input = input.slice(0, -1);
                        stdout.write('\b \b');
                    }
                } else if (char.length === 1 && char >= ' ' && char <= '~') {
                    // Printable character
                    input += char;
                    stdout.write('*');
                }
            };

            stdin.on('data', onData);
        });
    }    
}

/**
 * Prompt for text input with optional validation
 * @param promptText - The prompt to display
 * @param validator - Optional validation function
 * @returns The validated input
 */
export async function promptText(promptText: string, validator?: InputValidator): Promise<string> {
    let input: string;
    let isValid = false;

    while (!isValid) {
        try {
            input = await getRawInput(promptText, false);

            if (validator) {
                const result = validator(input);
                if (result === true) {
                    isValid = true;
                } else {
                    const errorMsg = typeof result === 'string' ? result : 'Invalid input';
                    logger.error(errorMsg);
                    console.log('Please try again.\n');
                }
            } else {
                isValid = true;
            }
        } catch (err) {
            logger.error(`Input error: ${err}`);
            console.log('Please try again.\n');
        }
    }

    return input!;
}




/**
 * Prompt for password input with optional validation
 * @param promptText - The prompt to display
 * @param validator - Optional validation function
 * @returns The validated password
 */
export async function promptPassword(prompt: string = 'Enter password: ', validator?: InputValidator): Promise<string> {
    let password: string;
    let isValid = false;

    while (!isValid) {
        try {
            password = await getRawInput(prompt, true); // Use raw mode approach

            if (validator) {
                const result = validator(password!);
                if (result === true) {
                    isValid = true;
                } else {
                    const errorMsg = typeof result === 'string' ? result : 'Invalid password';
                    logger.error(errorMsg);
                    console.log('Please try again.\n');
                }
            } else {
                isValid = true;
            }
        } catch (err) {
            logger.error(`Input error: ${err}`);
            console.log('Please try again.\n');
        }
    }

    return password!;
}

/**
 * Prompt for password with complexity requirements
 * Shows requirements and validates against them
 * @param confirmPrompt - Optional custom prompt for confirmation
 * @returns The validated password
 */
export async function promptPasswordWithRequirements(confirmPrompt: string = 'Confirm password: '): Promise<string> {
    // Show password requirements
    console.log('\nPassword requirements:');
    console.log('  - Minimum 12 characters');
    console.log('  - At least one lowercase letter (a-z)');
    console.log('  - At least one uppercase letter (A-Z)');
    console.log('  - At least one number (0-9)');
    console.log('  - At least one special character (!@#$%^&*() etc.)\n');

    let password: string;
    let passwordConfirmed = false;

    while (!passwordConfirmed) {
        // Get password with complexity validation
        password = await promptPassword('Enter password: ', (pwd) => {
            const validation = validatePasswordComplexity(pwd);
            return validation.isValid || validation.error || 'Invalid password';
        });

        // Get confirmation
        const confirmation = await promptPassword(confirmPrompt);

        if (password === confirmation) {
            passwordConfirmed = true;
        } else {
            logger.error('Passwords do not match');
            console.log('Please try again.\n');
        }
    }

    return password!;
}

/**
 * Prompt for yes/no confirmation
 * @param message - The confirmation message
 * @param defaultValue - Default value if user just presses enter
 * @returns true for yes, false for no
 */
export async function promptConfirm(message: string, defaultValue: boolean = false): Promise<boolean> {
    const defaultText = defaultValue ? '[Y/n]' : '[y/N]';
    const promptText = `${message} ${defaultText}: `;

    try {
        const input = await getRawInput(promptText, false);

        if (input === '') {
            return defaultValue;
        }

        const normalized = input.toLowerCase().trim();
        return normalized === 'y' || normalized === 'yes';
    } catch (err) {
        logger.error(`Input error: ${err}`);
        return defaultValue;
    }
}

///**
// * Prompt for selection from a list of options
// * @param message - The prompt message
// * @param options - Array of options to choose from
// * @param allowCustom - Whether to allow custom input not in the list
// * @returns The selected option or custom input
// */
//export async function promptSelect(
//    message: string,
//    options: string[],
//    allowCustom: boolean = false
//): Promise<string> {
//    console.log(`\n${message}`);
//    options.forEach((option, index) => {
//        console.log(`  ${index + 1}. ${option}`);
//    });

//    if (allowCustom) {
//        console.log(`  ${options.length + 1}. Enter custom value`);
//    }

//    console.log();

//    const validator: InputValidator = (input) => {
//        const num = parseInt(input);
//        if (isNaN(num) || num < 1) {
//            return 'Please enter a valid number';
//        }

//        if (allowCustom && num === options.length + 1) {
//            return true;
//        }

//        if (num > options.length) {
//            return `Please enter a number between 1 and ${options.length}`;
//        }

//        return true;
//    };

//    const selection = await promptText('Enter your choice: ', validator);
//    const index = parseInt(selection) - 1;

//    if (allowCustom && index === options.length) {
//        return await promptText('Enter custom value: ');
//    }

//    return options[index];
//}

///**
// * Prompt for integer input
// * @param prompt - The prompt to display
// * @param min - Minimum value (inclusive)
// * @param max - Maximum value (inclusive)
// * @returns The validated integer
// */
//export async function promptInteger(
//    prompt: string,
//    min?: number,
//    max?: number
//): Promise<number> {
//    const validator: InputValidator = (input) => {
//        const num = parseInt(input);

//        if (isNaN(num)) {
//            return 'Please enter a valid number';
//        }

//        if (min !== undefined && num < min) {
//            return `Number must be at least ${min}`;
//        }

//        if (max !== undefined && num > max) {
//            return `Number must be at most ${max}`;
//        }

//        return true;
//    };

//    const input = await promptText(prompt, validator);
//    return parseInt(input);
//}

///**
// * Prompt for decimal/float input
// * @param prompt - The prompt to display
// * @param min - Minimum value (inclusive)
// * @param max - Maximum value (inclusive)
// * @returns The validated decimal number
// */
//export async function promptDecimal(
//    prompt: string,
//    min?: number,
//    max?: number
//): Promise<number> {
//    const validator: InputValidator = (input) => {
//        const num = parseFloat(input);

//        if (isNaN(num)) {
//            return 'Please enter a valid number';
//        }

//        if (min !== undefined && num < min) {
//            return `Number must be at least ${min}`;
//        }

//        if (max !== undefined && num > max) {
//            return `Number must be at most ${max}`;
//        }

//        return true;
//    };

//    const input = await promptText(prompt, validator);
//    return parseFloat(input);
//}

/**
 * Common validators for reuse
 */
export const validators = {
    /**
     * Validate email format
     */
    email: (input: string): boolean | string => {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        return emailRegex.test(input) || 'Invalid email format';
    },

    /**
     * Validate non-empty input
     */
    notEmpty: (input: string): boolean | string => {
        return input.trim().length > 0 || 'Input cannot be empty';
    },

    /**
     * Validate minimum length
     */
    minLength: (min: number) => (input: string): boolean | string => {
        return input.length >= min || `Input must be at least ${min} characters`;
    },

    /**
     * Validate maximum length
     */
    maxLength: (max: number) => (input: string): boolean | string => {
        return input.length <= max || `Input must be at most ${max} characters`;
    },

    /**
     * Validate alphanumeric input
     */
    alphanumeric: (input: string): boolean | string => {
        return /^[a-zA-Z0-9]+$/.test(input) || 'Input must be alphanumeric';
    },

    /**
     * Validate hex string
     */
    hexString: (input: string): boolean | string => {
        return /^[0-9a-fA-F]+$/.test(input) || 'Input must be a valid hex string';
    }
};

/**
 * Create a compound validator from multiple validators
 * @param validators - Array of validators to combine
 * @returns A single validator that runs all validators
 */
export function combineValidators(...validators: InputValidator[]): InputValidator {
    return (input: string) => {
        for (const validator of validators) {
            const result = validator(input);
            if (result !== true) {
                return result;
            }
        }
        return true;
    };
}
