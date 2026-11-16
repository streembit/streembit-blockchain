// wallet/tests/unit/wallet/passwordValidation.test.ts
import { describe, it, expect } from '../../helper';
import { validatePassword } from 'streembit-bc-sdk';

describe('Password Validation', () => {
    it('validatePassword function exists', () => {
        expect(typeof validatePassword).toBe('function');
    });

    it('rejects empty password', () => {
        const result = validatePassword('');
        expect(result.isValid).toBe(false);
        expect(result.error).toBeDefined();
    });

    it('rejects password shorter than 12 characters', () => {
        const result = validatePassword('Pass123!');
        expect(result.isValid).toBe(false);
    });

    it('accepts valid password with all requirements', () => {
        const result = validatePassword('Password123!');
        expect(result.isValid).toBe(true);
    });
});
