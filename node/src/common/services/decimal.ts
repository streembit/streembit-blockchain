/**
 * Decimal Service
 *
 * Centralized decimal arithmetic service that ensures consistent numeric
 * operations across the entire blockchain. Wraps decimal.js library to
 * provide deterministic decimal math without fixed precision limits.
 *
 * Unlike Bitcoin's 8-decimal satoshi system, Streembit uses flexible
 * precision to handle any economic scenario.
 
    Usage explames:

    import { dec, encodeDecimal, decodeDecimal, sum } from '../common/services/decimal';

    // Create decimal using factory
    const amount = dec("123.456789");
   
    // Use instance method for encoding
    const encoded1 = amount.encode(8);  // Uint8Array

    // Or use standalone function
    const encoded2 = encodeDecimal(amount, 8);  // Same result
    const encoded3 = encodeDecimal("123.456789", 8);  // Works with strings too

    // Decode back to Dec
    const decoded = decodeDecimal(encoded1, 8);
    console.log(decoded.toString());  // "123.45678900"

    // Works seamlessly with other operations
    const total = amount.plus(fee);
    const encodedTotal = encodeDecimal(total, 6);
 
 */

const Decimal = require("decimal.js");

// Configure decimal.js for blockchain consistency
Decimal.set({
    precision: 40,                    // High enough for any use case
    rounding: Decimal.ROUND_HALF_UP,  // Consistent rounding
    toExpNeg: -40,                    // Prevent scientific notation
    toExpPos: 40
});

/**
 * Lightweight interface for decimal operations
 */
export interface Dec {
    plus(x: Dec | string): Dec;
    minus(x: Dec | string): Dec;
    mul(x: Dec | string): Dec;
    div(x: Dec | string): Dec;
    gte(x: Dec | string): boolean;
    gt(x: Dec | string): boolean;
    lt(x: Dec | string): boolean;
    lte(x: Dec | string): boolean;
    eq(x: Dec | string): boolean;
    isZero(x: Dec | string): boolean;
    truncate(decimals: number): Dec;
    toString(): string;
    encode(scale?: number): Uint8Array;
    toDecimalValue(): any;
}

/**
 * Implementation wrapping decimal.js
 */
class DecImpl implements Dec {
    private value: any; // Using any for decimal.js instance

    constructor(x: string | number | Dec) {
        if (x instanceof DecImpl) {
            this.value = x.value;
        } else {
            this.value = new Decimal(x);
        }
    }

    plus(x: Dec | string): Dec {
        return new DecImpl(this.value.add(resolve(x)));
    }

    minus(x: Dec | string): Dec {
        return new DecImpl(this.value.sub(resolve(x)));
    }

    mul(x: Dec | string): Dec {
        return new DecImpl(this.value.mul(resolve(x)));
    }

    div(x: Dec | string): Dec {
        return new DecImpl(this.value.div(resolve(x)));
    }

    gte(x: Dec | string): boolean {
        return this.value.greaterThanOrEqualTo(resolve(x));
    }

    gt(x: Dec | string): boolean {
        return this.value.greaterThan(resolve(x));
    }

    lt(x: Dec | string): boolean {
        return this.value.lessThan(resolve(x));
    }

    lte(x: Dec | string): boolean {
        return this.value.lessThanOrEqualTo(resolve(x));
    }

    eq(x: Dec | string): boolean {
        return this.value.equals(resolve(x));
    }

    toString(): string {
        return this.value.toFixed(); // canonical decimal string
    }

    // Additional utility methods
    toNumber(): number {
        return this.value.toNumber();
    }

    isPositive(): boolean {
        return this.value.isPositive();
    }

    isNegative(): boolean {
        return this.value.isNegative();
    }

    isZero(): boolean {
        return this.value.isZero();
    }

    abs(): Dec {
        return new DecImpl(this.value.abs());
    }

    neg(): Dec {
        return new DecImpl(this.value.neg());
    }

    /**
     * Truncate towards zero to the given number of decimal places (no rounding up)
     * truncate("166.66666666666", 8) → "166.66666666"
     */
    truncate(decimals: number): Dec {
        if (decimals < 0 || !Number.isInteger(decimals)) {
            throw new RangeError("decimals must be a non-negative integer");
        }
        return new DecImpl(this.value.toDecimalPlaces(decimals, Decimal.ROUND_DOWN));
    }

    /**
     * Encode this decimal as UTF-8 bytes with fixed scale
     */
    encode(scale: number = 8): Uint8Array {
        if (!this.value.isFinite()) {
            throw new Error("Only finite decimals are supported (no NaN/Infinity).");
        }
        if (scale < 0 || !Number.isInteger(scale)) {
            throw new RangeError("scale must be a non-negative integer");
        }
        const s = this.value.toFixed(scale);
        return new TextEncoder().encode(s);
    }

    /**
     * Get the internal Decimal.js value
     */
    toDecimalValue(): any {
        return this.value;
    }
}

/**
 * Helper to unwrap argument into Decimal
 */
function resolve(x: Dec | string): any {
    if (typeof x === "string") return new Decimal(x);
    if (x instanceof DecImpl) return (x as any).value;
    throw new Error("Unsupported type for decimal operation");
}

/**
 * Factory function for creating decimals
 */
export function dec(x: string | number | Dec): Dec {
    return new DecImpl(x);
}

/**
 * Sum an array of decimal values
 */
export function sum(xs: (Dec | string)[]): Dec {
    let result = dec("0");
    for (const x of xs) {
        result = result.plus(x);
    }
    return result;
}

/**
 * Normalize decimal string with max fractional digits
 * normalize("1.23000", 2) → "1.23"
 * normalize("1.00", 2) → "1"
 * normalize("1.000", 0) → "1"
 */
export function normalize(x: string, maxFrac: number): string {
    const d = new Decimal(x);
    // Round to maxFrac, then strip trailing zeros and decimal point if needed
    const fixed = d.toFixed(maxFrac);

    // Remove trailing zeros after decimal point
    // Also remove decimal point if all decimals are zeros
    return fixed.replace(/\.?0+$/, "");
}

/**
 * Compare two decimal values
 * Returns -1 if a < b, 0 if a = b, 1 if a > b
 */
export function compare(a: string, b: string): number {
    const decA = new Decimal(a);
    const decB = new Decimal(b);
    return decA.comparedTo(decB);
}

/**
 * Check if string is a valid decimal
 */
export function isValidDecimal(x: string): boolean {
    try {
        new Decimal(x);
        return true;
    } catch {
        return false;
    }
}

/**
 * Economic constants (configurable per network)
 */
export const DUST_THRESHOLD = "0.000001";   // Minimum transaction amount
export const TOTAL_SUPPLY = "10000000";   // Maximum SBRIT supply

/**
 * Utility functions for common operations
 */

/**
 * Calculate percentage
 * percentage("100", "10") → "10" (10% of 100)
 */
export function percentage(amount: string, percent: string): string {
    const amt = new Decimal(amount);
    const pct = new Decimal(percent);
    return amt.mul(pct).div(100).toFixed();
}

/**
 * Min of two decimal values
 */
export function min(a: string, b: string): string {
    const decA = new Decimal(a);
    const decB = new Decimal(b);
    return decA.lessThan(decB) ? a : b;
}

/**
 * Max of two decimal values
 */
export function max(a: string, b: string): string {
    const decA = new Decimal(a);
    const decB = new Decimal(b);
    return decA.greaterThan(decB) ? a : b;
}

/**
 * Floor division (integer division)
 */
export function floorDiv(a: string, b: string): string {
    const decA = new Decimal(a);
    const decB = new Decimal(b);
    return decA.dividedToIntegerBy(decB).toFixed();
}

/**
 * Modulo operation
 */
export function mod(a: string, b: string): string {
    const decA = new Decimal(a);
    const decB = new Decimal(b);
    return decA.modulo(decB).toFixed();
}

/**
 * Round to specified decimal places
 */
export function round(x: string, places: number): string {
    const d = new Decimal(x);
    return d.toFixed(places);
}

/**
 * Floor (round down to integer)
 */
export function floor(x: string): string {
    const d = new Decimal(x);
    return d.floor().toFixed();
}

/**
 * Ceiling (round up to integer)
 */
export function ceil(x: string): string {
    const d = new Decimal(x);
    return d.ceil().toFixed();
}

/**
* Encode a Dec or string as UTF-8 with a fixed number of fractional digits
*/
export function encodeDecimal(value: Dec | string, scale: number = 8): Uint8Array {
    const decimal = typeof value === 'string' ? dec(value) : value;
    return decimal.encode(scale);
}

/**
 * Decode UTF-8 bytes back into a Dec
 */
export function decodeDecimal(
    bytes: Uint8Array,
    scale: number = 8,
    normalize: boolean = true
): Dec {
    if (scale < 0 || !Number.isInteger(scale)) {
        throw new RangeError("scale must be a non-negative integer");
    }

    const s = new TextDecoder("utf-8").decode(bytes);
    let decimal = new Decimal(s);

    // Normalize (round) to the target scale for consistency
    if (normalize) {
        decimal = decimal.toDecimalPlaces(scale);
    }

    return new DecImpl(decimal.toString());
}

/**
 * Static decode method (alternative approach)
 */
export function decodeToDec(
    bytes: Uint8Array,
    scale: number = 8,
    normalize: boolean = true
): Dec {
    return decodeDecimal(bytes, scale, normalize);
}