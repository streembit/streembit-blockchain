
// node/tests/test-utils.ts
import {
    describe as _describe,
    it as _it,
    test as _test,
    beforeEach as _beforeEach,
    afterEach as _afterEach,
    before,
    after,
    mock as _mock
} from 'node:test';
import assert from 'node:assert/strict';

// Re-export Node.js test runner functions with Jest-compatible names
export const describe = _describe;
export const it = _it;
export const test = _test;
export const beforeEach = _beforeEach;
export const afterEach = _afterEach;
export const beforeAll = before;  // Jest alias for 'before'
export const afterAll = after;    // Jest alias for 'after'
export const mock = _mock;
export { assert };

// Jest-compatible expect implementation
export const expect = (actual: any): any => {
    const matchers = {
        toBe(expected: any) {
            assert.strictEqual(actual, expected);
        },

        toEqual(expected: any) {
            assert.deepStrictEqual(actual, expected);
        },

        toStrictEqual(expected: any) {
            assert.deepStrictEqual(actual, expected);
        },

        toBeTruthy() {
            assert.ok(actual);
        },

        toBeFalsy() {
            assert.ok(!actual);
        },

        toBeNull() {
            assert.strictEqual(actual, null);
        },

        toBeUndefined() {
            assert.strictEqual(actual, undefined);
        },

        toBeDefined() {
            assert.notStrictEqual(actual, undefined);
        },

        toBeNaN() {
            assert.ok(Number.isNaN(actual));
        },

        toBeInstanceOf(constructor: any) {
            assert.ok(actual instanceof constructor);
        },

        toBeGreaterThan(expected: number) {
            assert.ok(actual > expected, `Expected ${actual} to be greater than ${expected}`);
        },

        toBeGreaterThanOrEqual(expected: number) {
            assert.ok(actual >= expected, `Expected ${actual} to be greater than or equal to ${expected}`);
        },

        toBeLessThan(expected: number) {
            assert.ok(actual < expected, `Expected ${actual} to be less than ${expected}`);
        },

        toBeLessThanOrEqual(expected: number) {
            assert.ok(actual <= expected, `Expected ${actual} to be less than or equal to ${expected}`);
        },

        toBeCloseTo(expected: number, precision: number = 2) {
            const diff = Math.abs(actual - expected);
            const maxDiff = Math.pow(10, -precision) / 2;
            assert.ok(diff <= maxDiff, `Expected ${actual} to be close to ${expected}`);
        },

        toContain(item: any) {
            if (typeof actual === 'string') {
                assert.ok(actual.includes(item), `Expected "${actual}" to contain "${item}"`);
            } else if (Array.isArray(actual)) {
                assert.ok(actual.includes(item), `Expected array to contain ${item}`);
            } else if (actual instanceof Set) {
                assert.ok(actual.has(item), `Expected Set to contain ${item}`);
            } else {
                assert.fail(`toContain() works only on strings, arrays, and sets`);
            }
        },

        toContainEqual(item: any) {
            assert.ok(
                actual.some((element: any) => {
                    try {
                        assert.deepStrictEqual(element, item);
                        return true;
                    } catch {
                        return false;
                    }
                }),
                `Expected array to contain equal element`
            );
        },

        toHaveLength(expected: number) {
            assert.strictEqual(actual?.length, expected, `Expected length ${expected} but got ${actual?.length}`);
        },

        toHaveProperty(keyPath: string | string[], value?: any) {
            const keys = Array.isArray(keyPath) ? keyPath : keyPath.split('.');
            let obj = actual;
            for (const key of keys) {
                assert.ok(key in obj, `Expected to have property "${keyPath}"`);
                obj = obj[key];
            }
            if (arguments.length > 1) {
                assert.strictEqual(obj, value, `Expected property "${keyPath}" to have value ${value}`);
            }
        },

        toMatch(expected: string | RegExp) {
            if (typeof expected === 'string') {
                assert.ok(actual.includes(expected), `Expected "${actual}" to match "${expected}"`);
            } else {
                assert.match(actual, expected);
            }
        },

        toMatchObject(expected: any) {
            const check = (act: any, exp: any): void => {
                for (const key in exp) {
                    assert.ok(key in act, `Missing property: ${key}`);
                    if (typeof exp[key] === 'object' && exp[key] !== null) {
                        check(act[key], exp[key]);
                    } else {
                        assert.strictEqual(act[key], exp[key]);
                    }
                }
            };
            check(actual, expected);
        },

        // Fixed toThrow to handle string messages properly
        toThrow(expected?: string | RegExp | Error | Function) {
            if (typeof actual !== 'function') {
                assert.fail('toThrow() requires a function');
            }

            let threw = false;
            let thrownError: any;

            try {
                actual();
            } catch (error) {
                threw = true;
                thrownError = error;
            }

            if (!threw) {
                assert.fail('Expected function to throw an error');
            }

            if (expected !== undefined) {
                const message = thrownError.message || String(thrownError);

                if (typeof expected === 'string') {
                    if (!message.includes(expected)) {
                        assert.fail(`Expected error message to include "${expected}" but got "${message}"`);
                    }
                } else if (expected instanceof RegExp) {
                    if (!expected.test(message)) {
                        assert.fail(`Expected error message to match ${expected} but got "${message}"`);
                    }
                } else if (typeof expected === 'function') {
                    if (!(thrownError instanceof expected)) {
                        assert.fail(`Expected error to be instance of ${expected.name}`);
                    }
                } else if (expected instanceof Error) {
                    assert.deepStrictEqual(thrownError, expected);
                }
            }
        },

        toThrowError(expected?: string | RegExp | Error | Function) {
            this.toThrow(expected);
        },

        // Mock-related matchers
        toHaveBeenCalled() {
            assert.ok(actual.mock?.calls?.length > 0, 'Expected function to have been called');
        },

        toHaveBeenCalledTimes(expected: number) {
            assert.strictEqual(actual.mock?.calls?.length, expected, `Expected ${expected} calls but got ${actual.mock?.calls?.length}`);
        },

        toHaveBeenCalledWith(...args: any[]) {
            const calls = actual.mock?.calls || [];
            const found = calls.some((call: any) => {
                try {
                    assert.deepStrictEqual(call.arguments, args);
                    return true;
                } catch {
                    return false;
                }
            });
            assert.ok(found, 'Expected to have been called with specified arguments');
        },

        // .not.* versions
        not: {
            toBe(expected: any) {
                assert.notStrictEqual(actual, expected);
            },

            toEqual(expected: any) {
                assert.notDeepStrictEqual(actual, expected);
            },

            toStrictEqual(expected: any) {
                assert.notDeepStrictEqual(actual, expected);
            },

            toBeTruthy() {
                assert.ok(!actual);
            },

            toBeFalsy() {
                assert.ok(actual);
            },

            toBeNull() {
                assert.notStrictEqual(actual, null);
            },

            toBeUndefined() {
                assert.notStrictEqual(actual, undefined);
            },

            toBeDefined() {
                assert.strictEqual(actual, undefined);
            },

            toBeNaN() {
                assert.ok(!Number.isNaN(actual));
            },

            toContain(item: any) {
                if (typeof actual === 'string' || Array.isArray(actual)) {
                    assert.ok(!actual.includes(item));
                } else if (actual instanceof Set) {
                    assert.ok(!actual.has(item));
                }
            },

            toHaveProperty(keyPath: string) {
                const keys = keyPath.split('.');
                let obj = actual;
                for (const key of keys) {
                    if (!(key in obj)) return;
                    obj = obj[key];
                }
                assert.fail(`Property "${keyPath}" exists but expected it not to`);
            },

            toMatch(expected: string | RegExp) {
                if (typeof expected === 'string') {
                    assert.ok(!actual.includes(expected));
                } else {
                    assert.doesNotMatch(actual, expected);
                }
            },

            toThrow(expected?: string | RegExp) {
                if (typeof actual !== 'function') {
                    assert.fail('toThrow() requires a function');
                }

                try {
                    actual();
                } catch (error: any) {
                    if (expected === undefined) {
                        assert.fail('Expected function not to throw');
                    }

                    const message = error.message || String(error);

                    if (typeof expected === 'string' && message.includes(expected)) {
                        assert.fail(`Expected function not to throw error with message containing "${expected}"`);
                    } else if (expected instanceof RegExp && expected.test(message)) {
                        assert.fail(`Expected function not to throw error matching ${expected}`);
                    }
                }
            },
        }
    };

    // Add rejects property for async assertions
    Object.defineProperty(matchers, 'rejects', {
        get() {
            return {
                async toThrow(expected?: string | RegExp | Error | Function) {
                    try {
                        await actual;
                        assert.fail('Expected promise to reject but it resolved');
                    } catch (error: any) {
                        if (expected === undefined) {
                            return; // Just needed to reject, and it did
                        }

                        const message = error.message || String(error);

                        if (typeof expected === 'string') {
                            if (!message.includes(expected)) {
                                assert.fail(`Expected error message to include "${expected}" but got "${message}"`);
                            }
                        } else if (expected instanceof RegExp) {
                            if (!expected.test(message)) {
                                assert.fail(`Expected error message to match ${expected} but got "${message}"`);
                            }
                        } else if (typeof expected === 'function') {
                            if (!(error instanceof expected)) {
                                assert.fail(`Expected error to be instance of ${expected.name}`);
                            }
                        } else if (expected instanceof Error) {
                            assert.deepStrictEqual(error, expected);
                        }
                    }
                },

                async toThrowError(expected?: string | RegExp | Error | Function) {
                    return this.toThrow(expected);
                },

                async toMatch(expected: string | RegExp) {
                    try {
                        await actual;
                        assert.fail('Expected promise to reject');
                    } catch (error: any) {
                        const message = error.message || String(error);
                        if (typeof expected === 'string') {
                            assert.ok(message.includes(expected));
                        } else {
                            assert.match(message, expected);
                        }
                    }
                }
            };
        }
    });

    // Add resolves property for async assertions
    Object.defineProperty(matchers, 'resolves', {
        get() {
            return {
                async toBe(expected: any) {
                    const result = await actual;
                    assert.strictEqual(result, expected);
                },

                async toEqual(expected: any) {
                    const result = await actual;
                    assert.deepStrictEqual(result, expected);
                },

                async toBeTruthy() {
                    const result = await actual;
                    assert.ok(result);
                },

                async toBeFalsy() {
                    const result = await actual;
                    assert.ok(!result);
                },

                async toBeUndefined() {
                    const result = await actual;
                    assert.strictEqual(result, undefined);
                },

                async toBeNull() {
                    const result = await actual;
                    assert.strictEqual(result, null);
                },

                async toHaveProperty(key: string, value?: any) {
                    const result = await actual;
                    assert.ok(key in result);
                    if (value !== undefined) {
                        assert.strictEqual(result[key], value);
                    }
                }
            };
        }
    });

    return matchers;
};

// Optional: Jest mock helpers
export const jest = {
    fn: mock.fn,
    spyOn: (obj: any, method: string) => {
        return mock.method(obj, method);
    }
};
