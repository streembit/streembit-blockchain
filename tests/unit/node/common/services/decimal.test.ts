/**
 * Comprehensive Unit Tests for Decimal Service
 */

import { describe, it, expect } from '../../../../helper';

import { validateAmount } from 'streembit-bc-sdk';
import { MINT_MAX_SUPPLY } from 'streembit-bc-types';
import { dec, sum, normalize, compare, isValidDecimal, percentage, min, max, floorDiv, mod, round, floor, ceil, encodeDecimal, decodeDecimal, decodeToDec, DUST_THRESHOLD } from '../../../../../node/src/common/services/decimal';

describe("Decimal Service - Comprehensive Tests", () => {

  describe("dec() factory function", () => {
    it("should create Dec from string", () => {
      const d = dec("123.456");
      expect(d.toString()).toBe("123.456");
    });

    it("should create Dec from number", () => {
      const d = dec(123.456);
      expect(d.toString()).toBe("123.456");
    });

    it("should create Dec from another Dec", () => {
      const d1 = dec("123.456");
      const d2 = dec(d1);
      expect(d2.toString()).toBe("123.456");
    });

    it("should handle zero", () => {
      expect(dec("0").toString()).toBe("0");
      expect(dec(0).toString()).toBe("0");
    });

    it("should handle negative numbers", () => {
      expect(dec("-123.456").toString()).toBe("-123.456");
      expect(dec(-123.456).toString()).toBe("-123.456");
    });

    it("should handle very large numbers", () => {
      const d = dec("999999999999999999999999999999.123456789");
      expect(d.toString()).toBe("999999999999999999999999999999.123456789");
    });

    it("should handle very small numbers", () => {
      const d = dec("0.000000000000000001");
      expect(d.toString()).toBe("0.000000000000000001");
    });

    it("should handle scientific notation input", () => {
      const d = dec(1e10);
      expect(d.toString()).toBe("10000000000");
    });
  });

  describe("Dec interface - Arithmetic operations", () => {
    describe("plus()", () => {
      it("should add two decimals", () => {
        const a = dec("10.5");
        const b = dec("20.3");
        expect(a.plus(b).toString()).toBe("30.8");
      });

      it("should add decimal and string", () => {
        const a = dec("10.5");
        expect(a.plus("20.3").toString()).toBe("30.8");
      });

      it("should handle precision correctly", () => {
        const a = dec("0.1");
        const b = dec("0.2");
        expect(a.plus(b).toString()).toBe("0.3");
      });

      it("should handle large number addition", () => {
        const a = dec("999999999999999999");
        const b = dec("1");
        expect(a.plus(b).toString()).toBe("1000000000000000000");
      });

      it("should handle negative addition", () => {
        const a = dec("10");
        const b = dec("-5");
        expect(a.plus(b).toString()).toBe("5");
      });
    });

    describe("minus()", () => {
      it("should subtract two decimals", () => {
        const a = dec("30.8");
        const b = dec("20.3");
        expect(a.minus(b).toString()).toBe("10.5");
      });

      it("should subtract string from decimal", () => {
        const a = dec("30.8");
        expect(a.minus("20.3").toString()).toBe("10.5");
      });

      it("should handle negative results", () => {
        const a = dec("10");
        const b = dec("20");
        expect(a.minus(b).toString()).toBe("-10");
      });

      it("should handle subtracting from zero", () => {
        const a = dec("0");
        const b = dec("10");
        expect(a.minus(b).toString()).toBe("-10");
      });
    });

    describe("mul()", () => {
      it("should multiply two decimals", () => {
        const a = dec("10.5");
        const b = dec("2");
        expect(a.mul(b).toString()).toBe("21");
      });

      it("should multiply decimal and string", () => {
        const a = dec("10.5");
        expect(a.mul("2").toString()).toBe("21");
      });

      it("should handle precision in multiplication", () => {
        const a = dec("0.1");
        const b = dec("0.2");
        expect(a.mul(b).toString()).toBe("0.02");
      });

      it("should multiply by zero", () => {
        const a = dec("123.456");
        expect(a.mul("0").toString()).toBe("0");
      });

      it("should multiply negative numbers", () => {
        const a = dec("-10");
        const b = dec("5");
        expect(a.mul(b).toString()).toBe("-50");
      });
    });

    describe("div()", () => {
      it("should divide two decimals", () => {
        const a = dec("21");
        const b = dec("2");
        expect(a.div(b).toString()).toBe("10.5");
      });

      it("should divide decimal by string", () => {
        const a = dec("21");
        expect(a.div("2").toString()).toBe("10.5");
      });

      it("should handle repeating decimals", () => {
        const a = dec("10");
        const b = dec("3");
        const result = a.div(b).toString();
        expect(result.startsWith("3.33333")).toBe(true);
      });

      it("should handle division resulting in small decimals", () => {
        const a = dec("1");
        const b = dec("1000000");
        expect(a.div(b).toString()).toBe("0.000001");
      });

      it("should handle negative division", () => {
        const a = dec("-100");
        const b = dec("10");
        expect(a.div(b).toString()).toBe("-10");
      });
    });
  });

  describe("Dec interface - Comparison operations", () => {
    describe("gt()", () => {
      it("should compare greater than with Dec", () => {
        const a = dec("10");
        const b = dec("5");
        expect(a.gt(b)).toBe(true);
        expect(b.gt(a)).toBe(false);
      });

      it("should compare greater than with string", () => {
        const a = dec("10");
        expect(a.gt("5")).toBe(true);
        expect(a.gt("10")).toBe(false);
        expect(a.gt("15")).toBe(false);
      });
    });

    describe("gte()", () => {
      it("should compare greater than or equal", () => {
        const a = dec("10");
        const b = dec("10");
        const c = dec("5");
        expect(a.gte(b)).toBe(true);
        expect(a.gte(c)).toBe(true);
        expect(c.gte(a)).toBe(false);
      });

      it("should work with strings", () => {
        const a = dec("10");
        expect(a.gte("10")).toBe(true);
        expect(a.gte("5")).toBe(true);
        expect(a.gte("15")).toBe(false);
      });
    });

    describe("lt()", () => {
      it("should compare less than", () => {
        const a = dec("5");
        const b = dec("10");
        expect(a.lt(b)).toBe(true);
        expect(b.lt(a)).toBe(false);
      });

      it("should work with strings", () => {
        const a = dec("5");
        expect(a.lt("10")).toBe(true);
        expect(a.lt("5")).toBe(false);
      });
    });

    describe("lte()", () => {
      it("should compare less than or equal", () => {
        const a = dec("10");
        const b = dec("10");
        const c = dec("15");
        expect(a.lte(b)).toBe(true);
        expect(a.lte(c)).toBe(true);
        expect(c.lte(a)).toBe(false);
      });

      it("should work with strings", () => {
        const a = dec("10");
        expect(a.lte("10")).toBe(true);
        expect(a.lte("15")).toBe(true);
        expect(a.lte("5")).toBe(false);
      });
    });

    describe("eq()", () => {
      it("should check equality", () => {
        const a = dec("10.000");
        const b = dec("10");
        expect(a.eq(b)).toBe(true);
        expect(a.eq("10")).toBe(true);
        expect(a.eq("11")).toBe(false);
      });

      it("should handle different precisions", () => {
        expect(dec("1.00").eq("1")).toBe(true);
        expect(dec("1.0000000").eq("1")).toBe(true);
      });
    });

    describe("isZero()", () => {
      it("should check if value is zero", () => {
        const zero = dec("0");
        const nonZero = dec("0.001");
        expect(zero.isZero("0")).toBe(true);
        expect(nonZero.isZero("0")).toBe(false);
      });

      it("should work with string parameter", () => {
        const val = dec("10");
        expect(val.isZero("0")).toBe(false);
        expect(val.isZero("10")).toBe(false);
      });
    });
  });

  describe("Dec interface - toString()", () => {
    it("should convert to string", () => {
      expect(dec("123.456").toString()).toBe("123.456");
      expect(dec(789).toString()).toBe("789");
    });

    it("should handle trailing zeros correctly", () => {
      const result = dec("1.23000").toString();
      expect(result).toBe("1.23");
    });

    it("should not use scientific notation", () => {
      const large = dec("1000000000000000000");
      expect(large.toString()).toBe("1000000000000000000");

      const small = dec("0.000000000000000001");
      expect(small.toString()).toBe("0.000000000000000001");
    });
  });

  describe("Dec interface - encode()", () => {
    it("should encode decimal to bytes", () => {
      const d = dec("123.456");
      const encoded = d.encode(8);
      expect(encoded instanceof Uint8Array).toBe(true);
      expect(encoded.length).toBeGreaterThan(0);
    });

    it("should encode with custom scale", () => {
      const d = dec("123.456");
      const encoded1 = d.encode(2);
      const encoded2 = d.encode(8);
      expect(encoded1 instanceof Uint8Array).toBe(true);
      expect(encoded2 instanceof Uint8Array).toBe(true);
    });
  });

  describe("sum() function", () => {
    it("should sum array of decimals", () => {
      const values = [dec("10"), dec("20"), dec("30")];
      expect(sum(values).toString()).toBe("60");
    });

    it("should sum array of strings", () => {
      const values = ["10", "20", "30"];
      expect(sum(values).toString()).toBe("60");
    });

    it("should sum mixed array", () => {
      const values = [dec("10"), "20", dec("30")];
      expect(sum(values).toString()).toBe("60");
    });

    it("should return zero for empty array", () => {
      expect(sum([]).toString()).toBe("0");
    });

    it("should sum with decimals", () => {
      const values = ["10.5", "20.3", "30.2"];
      expect(sum(values).toString()).toBe("61");
    });

    it("should handle negative numbers", () => {
      const values = ["10", "-5", "20"];
      expect(sum(values).toString()).toBe("25");
    });
  });

  describe("normalize() function", () => {
    it("should remove trailing zeros", () => {
      expect(normalize("1.23000", 5)).toBe("1.23");
      expect(normalize("1.00", 2)).toBe("1");
      expect(normalize("1.000", 0)).toBe("1");
    });

    it("should round to specified decimals", () => {
      expect(normalize("1.23456", 2)).toBe("1.23");
      expect(normalize("1.23556", 2)).toBe("1.24");
    });

    it("should handle integers", () => {
      expect(normalize("100", 2)).toBe("100");
      expect(normalize("100.00", 2)).toBe("100");
    });

    it("should round half up", () => {
      expect(normalize("1.235", 2)).toBe("1.24");
      expect(normalize("1.225", 2)).toBe("1.23");
    });

    it("should handle zero decimals", () => {
      expect(normalize("1.9", 0)).toBe("2");
      expect(normalize("1.4", 0)).toBe("1");
    });
  });

  describe("compare() function", () => {
    it("should return -1 for less than", () => {
      expect(compare("5", "10")).toBe(-1);
      expect(compare("0.1", "0.2")).toBe(-1);
    });

    it("should return 0 for equal", () => {
      expect(compare("10", "10")).toBe(0);
      expect(compare("10.00", "10")).toBe(0);
    });

    it("should return 1 for greater than", () => {
      expect(compare("10", "5")).toBe(1);
      expect(compare("0.2", "0.1")).toBe(1);
    });

    it("should handle negative numbers", () => {
      expect(compare("-5", "5")).toBe(-1);
      expect(compare("5", "-5")).toBe(1);
      expect(compare("-10", "-5")).toBe(-1);
    });
  });

  describe("validateAmount() function", () => {
    it("should validate positive amounts", () => {
      expect(validateAmount("10")).toBe(true);
      expect(validateAmount("0.001")).toBe(true);
      expect(validateAmount("999999999")).toBe(true);
    });

    it("should reject zero", () => {
      expect(validateAmount("0")).toBe(false);
      expect(validateAmount("0.000")).toBe(false);
    });

    it("should reject negative amounts", () => {
      expect(validateAmount("-10")).toBe(false);
      expect(validateAmount("-0.001")).toBe(false);
    });

    it("should check minimum amount", () => {
      expect(validateAmount("0.000001", { minAmount: DUST_THRESHOLD })).toBe(true);
      expect(validateAmount("0.0000001", { minAmount: DUST_THRESHOLD })).toBe(false);
    });

    it("should check maximum amount", () => {
      expect(validateAmount("10000000", { maxAmount: MINT_MAX_SUPPLY })).toBe(true);
      expect(validateAmount("10000001", { maxAmount: MINT_MAX_SUPPLY })).toBe(false);
    });

    it("should check both min and max", () => {
      const options = { minAmount: "1", maxAmount: "100" };
      expect(validateAmount("50", options)).toBe(true);
      expect(validateAmount("1", options)).toBe(true);
      expect(validateAmount("100", options)).toBe(true);
      expect(validateAmount("0.5", options)).toBe(false);
      expect(validateAmount("101", options)).toBe(false);
    });

    it("should reject invalid strings", () => {
      expect(validateAmount("not-a-number")).toBe(false);
      expect(validateAmount("")).toBe(false);
      expect(validateAmount("12.34.56")).toBe(false);
    });
  });

  describe("isValidDecimal() function", () => {
    it("should validate decimal strings", () => {
      expect(isValidDecimal("123")).toBe(true);
      expect(isValidDecimal("123.456")).toBe(true);
      expect(isValidDecimal("-123.456")).toBe(true);
      expect(isValidDecimal("0")).toBe(true);
      expect(isValidDecimal("0.0")).toBe(true);
    });

    it("should reject invalid strings", () => {
      expect(isValidDecimal("abc")).toBe(false);
      expect(isValidDecimal("12.34.56")).toBe(false);
      expect(isValidDecimal("")).toBe(false);
      expect(isValidDecimal("12a34")).toBe(false);
    });

    it("should handle edge cases", () => {
      expect(isValidDecimal(".123")).toBe(true);
      expect(isValidDecimal("123.")).toBe(true);
    });
  });

  describe("percentage() function", () => {
    it("should calculate percentage", () => {
      expect(percentage("100", "10")).toBe("10");
      expect(percentage("50", "20")).toBe("10");
      expect(percentage("75", "50")).toBe("37.5");
    });

    it("should handle zero percent", () => {
      expect(percentage("100", "0")).toBe("0");
    });

    it("should handle 100 percent", () => {
      expect(percentage("100", "100")).toBe("100");
    });

    it("should handle fractional percentages", () => {
      expect(percentage("100", "0.5")).toBe("0.5");
    });
  });

  describe("min() function", () => {
    it("should find minimum of two values", () => {
      expect(min("10", "20")).toBe("10");
      expect(min("20", "10")).toBe("10");
    });

    it("should handle equal values", () => {
      expect(min("10", "10")).toBe("10");
    });

    it("should handle negative numbers", () => {
      expect(min("-5", "5")).toBe("-5");
      expect(min("-10", "-5")).toBe("-10");
    });

    it("should handle decimals", () => {
      expect(min("1.5", "1.6")).toBe("1.5");
    });
  });

  describe("max() function", () => {
    it("should find maximum of two values", () => {
      expect(max("10", "20")).toBe("20");
      expect(max("20", "10")).toBe("20");
    });

    it("should handle equal values", () => {
      expect(max("10", "10")).toBe("10");
    });

    it("should handle negative numbers", () => {
      expect(max("-5", "5")).toBe("5");
      expect(max("-10", "-5")).toBe("-5");
    });

    it("should handle decimals", () => {
      expect(max("1.5", "1.6")).toBe("1.6");
    });
  });

  describe("floorDiv() function", () => {
    it("should perform floor division", () => {
      expect(floorDiv("10", "3")).toBe("3");
      expect(floorDiv("20", "6")).toBe("3");
      expect(floorDiv("100", "10")).toBe("10");
    });

    it("should handle exact division", () => {
      expect(floorDiv("20", "4")).toBe("5");
    });

    it("should handle negative numbers", () => {
      expect(floorDiv("-10", "3")).toBe("-3");
    });
  });

  describe("mod() function", () => {
    it("should calculate modulo", () => {
      expect(mod("10", "3")).toBe("1");
      expect(mod("20", "6")).toBe("2");
      expect(mod("100", "10")).toBe("0");
    });

    it("should handle exact division", () => {
      expect(mod("20", "4")).toBe("0");
    });
  });

  describe("round() function", () => {
    it("should round to specified places", () => {
      expect(round("1.23456", 2)).toBe("1.23");
      expect(round("1.23556", 2)).toBe("1.24");
      expect(round("1.5", 0)).toBe("2");
    });

    it("should round half up", () => {
      expect(round("1.235", 2)).toBe("1.24");
      expect(round("1.5", 0)).toBe("2");
    });

    it("should handle negative numbers", () => {
      expect(round("-1.235", 2)).toBe("-1.24");
    });
  });

  describe("floor() function", () => {
    it("should floor to integer", () => {
      expect(floor("10.9")).toBe("10");
      expect(floor("10.1")).toBe("10");
      expect(floor("10.0")).toBe("10");
    });

    it("should handle negative numbers", () => {
      expect(floor("-10.1")).toBe("-11");
      expect(floor("-10.9")).toBe("-11");
    });
  });

  describe("ceil() function", () => {
    it("should ceil to integer", () => {
      expect(ceil("10.1")).toBe("11");
      expect(ceil("10.9")).toBe("11");
      expect(ceil("10.0")).toBe("10");
    });

    it("should handle negative numbers", () => {
      expect(ceil("-10.9")).toBe("-10");
      expect(ceil("-10.1")).toBe("-10");
    });
  });

  describe("encodeDecimal() function", () => {
    it("should encode string to bytes", () => {
      const encoded = encodeDecimal("123.456", 8);
      expect(encoded instanceof Uint8Array).toBe(true);
      expect(encoded.length).toBeGreaterThan(0);
    });

    it("should encode Dec to bytes", () => {
      const d = dec("123.456");
      const encoded = encodeDecimal(d, 8);
      expect(encoded instanceof Uint8Array).toBe(true);
    });

    it("should use default scale of 8", () => {
      const encoded = encodeDecimal("123.456");
      expect(encoded instanceof Uint8Array).toBe(true);
    });
  });

  describe("decodeDecimal() function", () => {
    it("should decode bytes to Dec", () => {
      const original = "123.456";
      const encoded = encodeDecimal(original, 8);
      const decoded = decodeDecimal(encoded, 8);
      expect(decoded.toString()).toBe("123.456");
    });

    it("should roundtrip correctly", () => {
      const values = ["0", "1", "100.5", "999999.123456"];
      values.forEach(val => {
        const encoded = encodeDecimal(val, 8);
        const decoded = decodeDecimal(encoded, 8);
        expect(decoded.eq(val)).toBe(true);
      });
    });
  });

  describe("decodeToDec() function", () => {
    it("should decode bytes to Dec", () => {
      const original = "123.456";
      const encoded = encodeDecimal(original, 8);
      const decoded = decodeToDec(encoded, 8);
      expect(decoded.toString()).toBe("123.456");
    });

    it("should return Dec instance", () => {
      const encoded = encodeDecimal("100", 8);
      const decoded = decodeToDec(encoded, 8);
      expect(decoded.plus("50").toString()).toBe("150");
    });
  });

  describe("Economic constants", () => {
    it("should have correct dust threshold", () => {
      expect(DUST_THRESHOLD).toBe("0.000001");
    });

    it("should have correct total supply", () => {
      expect(MINT_MAX_SUPPLY).toBe("10000000");
    });
  });

  describe("Edge cases and precision", () => {
    it("should handle very large numbers", () => {
      const huge = "999999999999999999999999999999999999";
      const d = dec(huge);
      expect(d.toString()).toBe(huge);
      expect(d.plus("1").toString()).toBe("1000000000000000000000000000000000000");
    });

    it("should handle very small decimals", () => {
      const tiny = "0.000000000000000000000001";
      const d = dec(tiny);
      expect(d.toString()).toBe(tiny);
      expect(d.mul("1000000").toString()).toBe("0.000000000000000001");
    });

    it("should maintain precision in complex calculations", () => {
      const a = dec("0.1");
      const b = dec("0.2");
      const c = dec("0.3");
      expect(a.plus(b).eq(c)).toBe(true);
    });

    it("should handle chain operations", () => {
      const result = dec("100")
        .plus("50")
        .minus("25")
        .mul("2")
        .div("5");
      expect(result.toString()).toBe("50");
    });

    it("should handle hyperinflation scenario", () => {
      const price = dec("100000000000000000000000");
      const tax = percentage(price.toString(), "15");
      const total = dec(price.toString()).plus(tax);
      expect(total.toString()).toBe("115000000000000000000000");
    });
  });
});
