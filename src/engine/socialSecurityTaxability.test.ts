import { describe, it, expect } from 'vitest';
import { calculateTaxableSS, getSocialSecurityTaxabilityBases } from './simulationEngine';

describe('calculateTaxableSS', () => {
  it.each([
    // [benefit, other income, single, expected taxable benefit]
    ['single, nothing below the base amount', 20000, 4000, true, 0],
    ['single, in the 50% tier', 20000, 20000, true, 2500],
    ['single, into the 85% tier', 30000, 40000, true, 22350],
    ['joint, below the base amount', 40000, 10000, false, 0],
    ['joint, in the 50% tier', 10000, 30000, false, 1500],
    ['joint, into the 85% tier', 40000, 30000, false, 11100],
    ['joint, capped at 85% of the benefit', 5000, 60000, false, 4250],
    ['no benefit', 0, 50000, false, 0],
  ])('%s', (_label, benefit, otherIncome, isSingle, expected) => {
    expect(calculateTaxableSS(benefit, otherIncome, isSingle)).toBeCloseTo(expected, 6);
  });
});

describe('getSocialSecurityTaxabilityBases', () => {
  it('returns the statutory levels for each filing status', () => {
    expect(getSocialSecurityTaxabilityBases(true)).toEqual({ baseAmount: 25000, additionalAmount: 34000 });
    expect(getSocialSecurityTaxabilityBases(false)).toEqual({ baseAmount: 32000, additionalAmount: 44000 });
  });
});
