
import { ErrorCode, type ErrorContext } from 'streembit-bc-types';

// Re-export for convenience
export { ErrorCode } from 'streembit-bc-types';
export type { ErrorContext } from 'streembit-bc-types';

export class AppError extends Error {
    public readonly code: ErrorCode;
    public readonly context: ErrorContext;
    public readonly timestamp: number;

    constructor(
        code: ErrorCode,
        message: string,
        context: ErrorContext = {}
    ) {
        super(message);
        this.name = 'AppError';
        this.code = code;
        this.context = context;
        this.timestamp = Date.now();

        // Capture stack trace
        Error.captureStackTrace(this, this.constructor);
    }

    /**
     * Convert to JSON for logging/API responses
     */
    toJSON(): object {
        return {
            code: this.code,
            message: this.message,
            context: this.context,
            timestamp: this.timestamp
        };
    }
}


/**
* Create error for missing/invalid configuration
*/
export function configError(message: string, context?: ErrorContext): AppError {
    return new AppError(ErrorCode.ERR_CONFIG_NOT_FOUND, message, context);
}

/**
 * Create error for uninitialized state
 */
export function notInitializedError(component: string): AppError {
    return new AppError(
        ErrorCode.ERR_NOT_INITIALIZED,
        `${component} is not initialized`,
        { component }
    );
}

/**
 * Create validation error
 */
export function validationError(
    message: string,
    context?: ErrorContext
): AppError {
    return new AppError(
        ErrorCode.ERR_INVALID_TRANSACTION,
        message,
        context
    );
}

/**
 * Create network error (retryable)
 */
export function networkError(
    message: string,
    context?: ErrorContext
): AppError {
    return new AppError(
        ErrorCode.ERR_PEER_UNREACHABLE,
        message,
        context
    );
}
