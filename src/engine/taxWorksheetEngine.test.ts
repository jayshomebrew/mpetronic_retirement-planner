import { describe, it, expect } from 'vitest';
import type { AppStateInputs, TaxWorksheet, TaxWorksheetCategoryId } from '../types';
import {
  CUSTOM_TARGET_ID,
  createTaxWorksheet,
  evaluateTaxWorksheet,
  netCapitalGains,
  sumTaxWorksheet,
  toCalculationWorksheet,
} from './taxWorksheetEngine';
import { getFederalRules, getIrmaaTiersForYear, getPublishedIrmaaTableYears } from './federalTaxRules';
import {
  CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT,
  STATUTORY_IRMAA_LOOKBACK_YEARS,
  STATUTORY_NIIT_RATE,
  STATUTORY_NIIT_THRESHOLD_MFJ,
} from './taxRates';

const TAX_YEAR = 2026;
const RULES = getFederalRules(TAX_YEAR);
// The table the worksheet reads for this tax year, so the tests follow the lookup tables as they grow
const IRMAA_TIER_0_LIMIT = getIrmaaTiersForYear(TAX_YEAR + STATUTORY_IRMAA_LOOKBACK_YEARS).tiers.mfj[0].limit;

/** A married couple in a state with no income tax, both under 63 unless birth years say otherwise. */
function makeInputs(birthYear: number = 1970): AppStateInputs {
  return {
    isSingleFiler: false,
    you: { birthDate: `${birthYear}-06-15` },
    wife: { birthDate: `${birthYear}-06-15` },
    jurisdiction: { currentState: 'FL', targetState: 'FL', relocationYear: null },
  } as AppStateInputs;
}

function makeWorksheet(
  amounts: Partial<Record<TaxWorksheetCategoryId, number>>,
  overrides: Partial<TaxWorksheet> = {}
): TaxWorksheet {
  const rows: TaxWorksheet['rows'] = {};
  for (const [id, amount] of Object.entries(amounts)) {
    rows[id as TaxWorksheetCategoryId] = [{ id, name: id, actual: amount, expected: null }];
  }
  return { ...createTaxWorksheet(TAX_YEAR), rows, ...overrides };
}

function optionFor(worksheet: TaxWorksheet, targetId: string, inputs: AppStateInputs = makeInputs()) {
  const option = evaluateTaxWorksheet(inputs, worksheet).options.find((o) => o.target.id === targetId);
  if (!option) throw new Error(`No target ${targetId}`);
  return option;
}

describe('IRMAA thresholds', () => {
  const lookback = STATUTORY_IRMAA_LOOKBACK_YEARS;
  const latestTableYear = Math.max(...getPublishedIrmaaTableYears());
  // A tax year whose surcharge year has a published table, and one whose surcharge year does not
  const PUBLISHED_TAX_YEAR = latestTableYear - lookback;
  const UNPUBLISHED_TAX_YEAR = latestTableYear - lookback + 3;
  const sheetFor = (taxYear: number, overrides: Partial<TaxWorksheet> = {}) => ({
    ...createTaxWorksheet(taxYear),
    ...overrides,
  });
  const tier0Limit = (tableYear: number) => getIrmaaTiersForYear(tableYear).tiers.mfj[0].limit;

  it('uses the table for the surcharge year and does not flag it when one is published', () => {
    const { context, options } = evaluateTaxWorksheet(makeInputs(), sheetFor(PUBLISHED_TAX_YEAR));
    expect(context.irmaaYear).toBe(latestTableYear);
    expect(context.irmaaTableYear).toBe(latestTableYear);
    expect(context.irmaaIsEstimate).toBe(false);
    expect(options.find((o) => o.target.id === 'irmaa_1')?.target.limit).toBe(tier0Limit(latestTableYear));
  });

  it('falls back to the latest table and flags it when none is published for the surcharge year', () => {
    const { context, options } = evaluateTaxWorksheet(makeInputs(), sheetFor(UNPUBLISHED_TAX_YEAR));
    expect(context.irmaaYear).toBe(UNPUBLISHED_TAX_YEAR + lookback);
    expect(context.irmaaTableYear).toBe(latestTableYear);
    expect(context.irmaaIsEstimate).toBe(true);
    expect(options.find((o) => o.target.id === 'irmaa_1')?.target.limit).toBe(tier0Limit(latestTableYear));
  });

  it('applies your own limit to that tier only, when the table is an estimate', () => {
    const published = getIrmaaTiersForYear(latestTableYear).tiers.mfj;
    const yourLimit = published[1].limit + 12345;
    const { context, options } = evaluateTaxWorksheet(
      makeInputs(),
      sheetFor(UNPUBLISHED_TAX_YEAR, { irmaaLimitOverrides: { 1: yourLimit } })
    );
    expect(options.find((o) => o.target.id === 'irmaa_2')?.target.limit).toBe(yourLimit);
    expect(options.find((o) => o.target.id === 'irmaa_1')?.target.limit).toBe(published[0].limit);
    expect(context.irmaaPublishedTiers[1].limit).toBe(published[1].limit);
  });

  it('uses your limit when finding the tier your income falls in', () => {
    const published = getIrmaaTiersForYear(latestTableYear).tiers.mfj;
    const wages = published[0].limit + 1000;
    const without = evaluateTaxWorksheet(makeInputs(), makeWorksheet({ wages }, { taxYear: UNPUBLISHED_TAX_YEAR }));
    const withYours = evaluateTaxWorksheet(
      makeInputs(),
      makeWorksheet({ wages }, { taxYear: UNPUBLISHED_TAX_YEAR, irmaaLimitOverrides: { 0: wages + 5000 } })
    );
    expect(without.baseline.irmaaTier).toBeGreaterThan(0);
    expect(withYours.baseline.irmaaTier).toBe(0);
  });

  it('ignores your limits once a table is published for the surcharge year', () => {
    const { options } = evaluateTaxWorksheet(
      makeInputs(),
      sheetFor(PUBLISHED_TAX_YEAR, { irmaaLimitOverrides: { 0: 1 } })
    );
    expect(options.find((o) => o.target.id === 'irmaa_1')?.target.limit).toBe(tier0Limit(latestTableYear));
  });

  it('ignores a blank or invalid limit', () => {
    const { options } = evaluateTaxWorksheet(
      makeInputs(),
      sheetFor(UNPUBLISHED_TAX_YEAR, { irmaaLimitOverrides: { 0: 0, 1: -5, 2: Number.NaN } })
    );
    const published = getIrmaaTiersForYear(latestTableYear).tiers.mfj;
    expect(options.find((o) => o.target.id === 'irmaa_1')?.target.limit).toBe(published[0].limit);
    expect(options.find((o) => o.target.id === 'irmaa_2')?.target.limit).toBe(published[1].limit);
    expect(options.find((o) => o.target.id === 'irmaa_3')?.target.limit).toBe(published[2].limit);
  });
});

describe('sumTaxWorksheet', () => {
  it('adds actual and expected amounts across every row of a category', () => {
    const worksheet: TaxWorksheet = {
      ...createTaxWorksheet(TAX_YEAR),
      rows: {
        taxableInterest: [
          { id: 'a', name: 'Bank', actual: 1000, expected: 100 },
          { id: 'b', name: 'Money market', actual: 500, expected: null },
        ],
      },
    };
    const totals = sumTaxWorksheet(worksheet);
    expect(totals.taxableInterest).toBe(1600);
    expect(totals.wages).toBe(0);
  });
});

describe('toCalculationWorksheet', () => {
  const withRows = (rows: TaxWorksheet['rows']) => ({ ...createTaxWorksheet(TAX_YEAR), rows });
  const original = withRows({ wages: [{ id: 'a', name: 'Job', actual: 1000, expected: 200 }] });

  it('is unchanged by renaming a source or adding an empty row', () => {
    const edited = withRows({
      wages: [{ id: 'a', name: 'Employer', actual: 1000, expected: 200 }],
      pension: [{ id: 'b', name: 'New', actual: null, expected: null }],
    });
    expect(toCalculationWorksheet(edited)).toEqual(toCalculationWorksheet(original));
  });

  it('changes when an amount changes', () => {
    const edited = withRows({ wages: [{ id: 'a', name: 'Job', actual: 1000, expected: 300 }] });
    expect(toCalculationWorksheet(edited)).not.toEqual(toCalculationWorksheet(original));
  });
});

describe('netCapitalGains', () => {
  it('keeps short-term and long-term gains separate when both are positive', () => {
    expect(netCapitalGains(2000, 5000, 0)).toMatchObject({ ordinaryGain: 2000, preferentialGain: 5000 });
  });

  it('offsets a short-term loss against long-term gains', () => {
    expect(netCapitalGains(-2000, 5000, 0)).toMatchObject({ ordinaryGain: 0, preferentialGain: 3000 });
  });

  it('offsets a long-term loss against short-term gains', () => {
    expect(netCapitalGains(5000, -2000, 0)).toMatchObject({ ordinaryGain: 3000, preferentialGain: 0 });
  });

  it('limits the deductible net loss and carries the rest forward', () => {
    const loss = 10000;
    expect(netCapitalGains(0, 0, loss)).toEqual({
      ordinaryGain: 0,
      preferentialGain: 0,
      lossDeduction: CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT,
      lossCarryforward: loss - CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT,
    });
  });
});

describe('evaluateTaxWorksheet', () => {
  it('computes AGI, MAGI and taxable income, adding tax-exempt interest to MAGI only', () => {
    const { baseline } = evaluateTaxWorksheet(makeInputs(), makeWorksheet({ wages: 100000, taxExemptInterest: 5000 }));
    expect(baseline.agi).toBe(100000);
    expect(baseline.magi).toBe(105000);
    expect(baseline.taxableIncome).toBe(100000 - RULES.standardDeduction.mfj);
  });

  it('taxes at most 85% of Social Security', () => {
    const { baseline } = evaluateTaxWorksheet(makeInputs(), makeWorksheet({ socialSecurity: 40000, wages: 200000 }));
    expect(baseline.taxableSocialSecurity).toBe(34000);
  });

  it('does not count qualified dividends twice', () => {
    const { baseline } = evaluateTaxWorksheet(
      makeInputs(),
      makeWorksheet({ ordinaryDividends: 50000, qualifiedDividends: 40000 })
    );
    expect(baseline.agi).toBe(50000);
    expect(baseline.preferentialTaxableIncome).toBe(50000 - RULES.standardDeduction.mfj);
  });

  it('excludes qualified charitable distributions from IRA withdrawals', () => {
    const { baseline } = evaluateTaxWorksheet(makeInputs(), makeWorksheet({ iraWithdrawals: 30000, qcds: 10000 }));
    expect(baseline.agi).toBe(20000);
  });

  it('applies NIIT to investment income above the threshold', () => {
    const { baseline } = evaluateTaxWorksheet(
      makeInputs(),
      makeWorksheet({ wages: STATUTORY_NIIT_THRESHOLD_MFJ, taxableInterest: 10000 })
    );
    expect(baseline.niitTax).toBeCloseTo(10000 * STATUTORY_NIIT_RATE, 2);
  });

  it('reports the balance still due after payments', () => {
    const { baseline } = evaluateTaxWorksheet(
      makeInputs(),
      makeWorksheet({ wages: 100000, federalWithholding: 3000, federalEstimated: 1000 })
    );
    expect(baseline.federalBalanceDue).toBeCloseTo(baseline.federalTax - 4000, 2);
  });
});

describe('conversion room', () => {
  it('fills a bracket exactly to its ordinary taxable income ceiling', () => {
    const limit = RULES.brackets.mfj[2].limit;
    const option = optionFor(makeWorksheet({ wages: 100000 }), 'bracket_22');
    expect(option.room).toBe(limit + RULES.standardDeduction.mfj - 100000);
    expect(option.result.ordinaryTaxableIncome).toBe(limit);
  });

  it('ignores qualified dividends when measuring a bracket target', () => {
    const without = optionFor(makeWorksheet({ wages: 100000 }), 'bracket_22');
    const withDividends = optionFor(
      makeWorksheet({ wages: 100000, ordinaryDividends: 20000, qualifiedDividends: 20000 }),
      'bracket_22'
    );
    expect(withDividends.room).toBe(without.room);
  });

  it('counts tax-exempt interest against an IRMAA target', () => {
    const limit = IRMAA_TIER_0_LIMIT;
    const option = optionFor(makeWorksheet({ wages: 100000, taxExemptInterest: 8000 }), 'irmaa_1');
    expect(option.room).toBe(limit - 108000);
    expect(option.result.irmaaTier).toBe(0);
  });

  it('holds back the safety buffer', () => {
    const limit = IRMAA_TIER_0_LIMIT;
    const option = optionFor(makeWorksheet({ wages: 100000 }, { safetyBuffer: 2500 }), 'irmaa_1');
    expect(option.room).toBe(limit - 100000 - 2500);
  });

  it('subtracts conversions already made this year', () => {
    const limit = IRMAA_TIER_0_LIMIT;
    const option = optionFor(makeWorksheet({ wages: 100000, rothConversions: 50000 }), 'irmaa_1');
    expect(option.room).toBe(limit - 150000);
  });

  it('accounts for a conversion making more Social Security taxable', () => {
    const limit = IRMAA_TIER_0_LIMIT;
    const option = optionFor(makeWorksheet({ socialSecurity: 40000 }), 'irmaa_1');
    expect(option.result.magi).toBeLessThanOrEqual(limit);
    expect(option.result.magi).toBeGreaterThan(limit - 2);
    expect(option.room).toBe(limit - 34000);
  });

  it('offers no room when income is already over the limit', () => {
    const option = optionFor(makeWorksheet({ wages: IRMAA_TIER_0_LIMIT + 1000 }), 'irmaa_1');
    expect(option.room).toBe(0);
    expect(option.isOverLimit).toBe(true);
  });

  it('supports a custom taxable income limit', () => {
    const worksheet = makeWorksheet(
      { wages: 100000 },
      { customTargetAmount: 150000, customTargetBasis: 'taxableIncome', selectedTargetId: CUSTOM_TARGET_ID }
    );
    const { selected } = evaluateTaxWorksheet(makeInputs(), worksheet);
    expect(selected.target.id).toBe(CUSTOM_TARGET_ID);
    expect(selected.result.taxableIncome).toBe(150000);
  });

  it('charges IRMAA only for people on Medicare two years later', () => {
    const worksheet = makeWorksheet({ wages: 100000 });
    // Born 1963: age 65 in 2028. Born 1970: not yet on Medicare.
    expect(optionFor(worksheet, 'irmaa_2', makeInputs(1963)).extraIrmaaSurcharge).toBeGreaterThan(0);
    expect(optionFor(worksheet, 'irmaa_2', makeInputs(1970)).extraIrmaaSurcharge).toBe(0);
  });
});
