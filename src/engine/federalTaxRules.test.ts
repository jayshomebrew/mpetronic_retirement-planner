import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FED_YEAR_RULES,
  FederalYearRules,
  IrmaaScaling,
  getIrmaaTiersForYear,
  getPublishedIrmaaTableYears,
  federalIndexFactor,
  getFederalIndexing,
  getFederalRules,
  getFederalRulesBaseYear,
} from './federalTaxRules';
import { calculateFedTax, runRetirementSimulation } from './simulationEngine';
import {
  CONVERSION_TARGET_PRESETS,
  IRMAA_TARGET_CUSHION_DOLLARS,
  STATUTORY_IRMAA_LOOKBACK_YEARS,
  getIrmaaPresetTargetMAGI,
  getTargetPresetInfo,
  presetIndexFactor,
  resolveIrmaaPresetTarget,
} from './taxRates';
import { AppStateInputs } from '../types';
import { MEDICARE_STANDARD_AMOUNTS_BY_YEAR, getMedicareStandardAmounts } from './federalTaxRules';

const FIRST_RULE_YEAR = 2026;
const LATER_RULE_YEAR = 2027;
const CPI_RATE = 0.025;
const LATER_YEAR_BRACKET_SCALE = 1.03;

const withLaterYear = (): void => {
  const base = FED_YEAR_RULES[FIRST_RULE_YEAR];
  const scaled: FederalYearRules = {
    ...base,
    brackets: {
      mfj: base.brackets.mfj.map((b) => ({ ...b, limit: b.limit * LATER_YEAR_BRACKET_SCALE })),
      single: base.brackets.single.map((b) => ({ ...b, limit: b.limit * LATER_YEAR_BRACKET_SCALE })),
    },
  };
  FED_YEAR_RULES[LATER_RULE_YEAR] = scaled;
};

describe('federal year-keyed rule tables', () => {
  afterEach(() => {
    delete FED_YEAR_RULES[LATER_RULE_YEAR];
  });

  it('uses the latest known entry for years after the table and the earliest for years before it', () => {
    expect(getFederalRulesBaseYear(2040)).toBe(FIRST_RULE_YEAR);
    expect(getFederalRulesBaseYear(2020)).toBe(FIRST_RULE_YEAR);
    expect(getFederalRules(2040)).toBe(FED_YEAR_RULES[FIRST_RULE_YEAR]);
  });

  it('carries limits from the rule year, not the simulation start year, for later start years', () => {
    // Starting in 2028, 2026 limits must be inflated two years even though the start year CPI factor is 1.0
    const factor = federalIndexFactor(2028, 1, 2028, CPI_RATE);
    expect(factor).toBeCloseTo(Math.pow(1 + CPI_RATE, 2), 10);
  });

  it('matches the simulation CPI factor when the simulation starts in the rule year', () => {
    const cpiFactor = Math.pow(1 + CPI_RATE, 3);
    expect(federalIndexFactor(2029, cpiFactor, FIRST_RULE_YEAR, CPI_RATE)).toBeCloseTo(cpiFactor, 10);
  });

  it('switches to a newly published year and inflates from that year forward', () => {
    withLaterYear();
    expect(getFederalRulesBaseYear(2026)).toBe(FIRST_RULE_YEAR);
    expect(getFederalRulesBaseYear(2027)).toBe(LATER_RULE_YEAR);
    expect(getFederalRulesBaseYear(2030)).toBe(LATER_RULE_YEAR);

    // Start 2026: the 2027 entry is in 2027 dollars, so it is deflated by one year of CPI to
    // undo the simulation CPI factor already applied for 2027, giving an index factor of exactly 1.0.
    const cpiFactor2027 = 1 + CPI_RATE;
    expect(federalIndexFactor(2027, cpiFactor2027, FIRST_RULE_YEAR, CPI_RATE)).toBeCloseTo(1, 10);
    // Two years past the entry: one more year of inflation
    const cpiFactor2029 = Math.pow(1 + CPI_RATE, 3);
    expect(federalIndexFactor(2029, cpiFactor2029, FIRST_RULE_YEAR, CPI_RATE)).toBeCloseTo(Math.pow(1 + CPI_RATE, 2), 10);
  });

  it('taxes with the newly published brackets instead of an inflated older table', () => {
    const income = 200000;
    const taxBefore = calculateFedTax(income, false, getFederalIndexing(2027, 1 + CPI_RATE, FIRST_RULE_YEAR, CPI_RATE));
    withLaterYear();
    const taxAfter = calculateFedTax(income, false, getFederalIndexing(2027, 1 + CPI_RATE, FIRST_RULE_YEAR, CPI_RATE));
    // The published 2027 limits are higher than the CPI projection, so the same income owes less
    expect(taxAfter).toBeLessThan(taxBefore);
  });
});

const NON_2026_START_YEAR = 2028;
const IRMAA_TIER_1_PRESET_ID = 'irmaa_1';
const IRMAA_TOP_CLIFF_TIER_INDEX = 4;
const IRMAA_LIMIT_ROUNDING = 1000;
const MAGI_TARGET_TOLERANCE = 1.0;

describe('IRMAA top cliff and target presets', () => {
  it('indexes estimated tier limits, rounded to $1,000, except the statutory top cliff', () => {
    const latestYear = getPublishedIrmaaTableYears().slice(-1)[0];
    const published = getIrmaaTiersForYear(latestYear).tiers.mfj;
    const factor = 1.1;
    const lookup = getIrmaaTiersForYear(latestYear + 1, {
      cpiFactor: factor,
      healthcareFactor: 1,
      simStartYear: latestYear,
      cpiRate: CPI_RATE,
      healthcareRate: 0,
    });
    expect(lookup.isEstimate).toBe(true);
    const tiers = lookup.tiers.mfj;
    expect(tiers[0].limit).toBe(Math.round((published[0].limit * factor) / IRMAA_LIMIT_ROUNDING) * IRMAA_LIMIT_ROUNDING);
    expect(tiers[IRMAA_TOP_CLIFF_TIER_INDEX].limit).toBe(published[IRMAA_TOP_CLIFF_TIER_INDEX].limit);
    expect(tiers[tiers.length - 1].limit).toBe(Infinity);
  });

  it('picks the index factor from the preset indexing mode', () => {
    const cpi = 1.2;
    const federal = 1.3;
    expect(presetIndexFactor({ indexing: 'federal' }, cpi, federal)).toBe(federal);
    expect(presetIndexFactor({ indexing: 'start-year' }, cpi, federal)).toBe(cpi);
    expect(presetIndexFactor({ indexing: 'fixed' }, cpi, federal)).toBe(1);
    const topCliff = CONVERSION_TARGET_PRESETS.find((p) => p.id === 'irmaa_5')!;
    expect(topCliff.indexing).toBe('fixed');
  });

  it('fills to the IRMAA preset indexed from its rule year when the simulation starts after it', () => {
    const inputs: AppStateInputs = {
      you: { birthDate: '1960-01-01', plannedRetirementAge: 65, activeSalary: 0, targetSSClaimingAge: 67, estimatedPIA: 3000 },
      wife: { birthDate: '1964-01-01', plannedRetirementAge: 61, activeSalary: 0, targetSSClaimingAge: 67, estimatedPIA: 1500 },
      portfolio: { yourPreTaxIRA: 1500000, yourRothIRA: 50000, yourTaxableBrokerage: 400000, yourTaxableBasis: 0, yourCash: 50000, wifePreTaxIRA: 0, wifeRothIRA: 0, wifeTaxableBrokerage: 0, wifeTaxableBasis: 0, wifeCash: 0 },
      jurisdiction: { currentState: 'FL', targetState: 'FL', relocationYear: null },
      growthAssumptions: { equityReturnRate: 0.07, fixedIncomeReturnRate: 0.04, cpiInflationRate: CPI_RATE, healthcareInflationRate: 0.05 },
      annualLivingExpenses: 60000,
      annualRothConversion: 50000,
      simulationStartYear: NON_2026_START_YEAR,
      rothConversionStartYear: NON_2026_START_YEAR,
      rothConversionEndYear: NON_2026_START_YEAR + 3,
      rothConversionStrategy: 'fill-to-target',
      rothConversionTargetValue: CONVERSION_TARGET_PRESETS.find((p) => p.id === IRMAA_TIER_1_PRESET_ID)!.targetValue,
      monteCarloSettings: { mode: 'monte-carlo', trials: 10, equityVolatility: 0.15, fixedIncomeVolatility: 0.05, correlation: 0.15, seed: null },
      isConfigured: true,
      isSingleFiler: false,
    };
    const tier0Limit = getIrmaaTiersForYear(FIRST_RULE_YEAR).tiers.mfj[0].limit;
    const rows = runRetirementSimulation(inputs).filter((r) => r.year >= NON_2026_START_YEAR && r.year <= NON_2026_START_YEAR + 3);
    for (const row of rows) {
      // The MAGI is judged two years later, so the target is that premium year's limit, estimated from the
      // latest published table because none is published that far out
      const premiumYear = row.year + STATUTORY_IRMAA_LOOKBACK_YEARS;
      const premiumLimit = getIrmaaTiersForYear(premiumYear, {
        cpiFactor: row.cpiFactor * Math.pow(1 + CPI_RATE, STATUTORY_IRMAA_LOOKBACK_YEARS),
        healthcareFactor: 1,
        simStartYear: NON_2026_START_YEAR,
        cpiRate: CPI_RATE,
        healthcareRate: 0.05,
      }).tiers.mfj[0].limit;
      expect(Math.abs(row.magi - (premiumLimit - IRMAA_TARGET_CUSHION_DOLLARS))).toBeLessThanOrEqual(MAGI_TARGET_TOLERANCE);
      // That is above the old target, which carried the 2026 limit only to the conversion year
      expect(premiumLimit).toBeGreaterThan(tier0Limit * row.federalIndexFactor!);
    }
  });

  it('fills to just under the top IRMAA cliff rather than onto it', () => {
    const topPreset = CONVERSION_TARGET_PRESETS.find((p) => p.id === 'irmaa_5')!;
    const target = getIrmaaPresetTargetMAGI(topPreset, {
      year: FIRST_RULE_YEAR,
      isSingle: false,
      cpiFactor: 1,
      simStartYear: FIRST_RULE_YEAR,
      cpiRate: CPI_RATE,
      healthcareRate: 0.05,
    });
    const premiumTiers = getIrmaaTiersForYear(FIRST_RULE_YEAR + STATUTORY_IRMAA_LOOKBACK_YEARS).tiers.mfj;
    // Tier 5 starts above the tier 4 limit, so the target stays a dollar below it
    expect(target).toBe(premiumTiers[IRMAA_TOP_CLIFF_TIER_INDEX].limit - IRMAA_TARGET_CUSHION_DOLLARS);
  });

  describe('IRMAA preset target details', () => {
    const latestTableYear = getPublishedIrmaaTableYears().slice(-1)[0];
    const tier1Preset = CONVERSION_TARGET_PRESETS.find((p) => p.id === IRMAA_TIER_1_PRESET_ID)!;
    const contextFor = (year: number) => ({
      year,
      isSingle: false,
      cpiFactor: Math.pow(1 + CPI_RATE, year - FIRST_RULE_YEAR),
      simStartYear: FIRST_RULE_YEAR,
      cpiRate: CPI_RATE,
      healthcareRate: 0.05,
    });

    it('uses the published table, unflagged, when the premium year has one', () => {
      const year = latestTableYear - STATUTORY_IRMAA_LOOKBACK_YEARS;
      const target = resolveIrmaaPresetTarget(tier1Preset, contextFor(year))!;
      expect(target.premiumYear).toBe(latestTableYear);
      expect(target.tableYear).toBe(latestTableYear);
      expect(target.isEstimate).toBe(false);
      expect(target.limit).toBe(getIrmaaTiersForYear(latestTableYear).tiers.mfj[0].limit);
      expect(target.targetMAGI).toBe(target.limit - IRMAA_TARGET_CUSHION_DOLLARS);
    });

    it('estimates from the latest table, flagged, and names the later premium year', () => {
      const yearsPast = 3;
      const year = latestTableYear - STATUTORY_IRMAA_LOOKBACK_YEARS + yearsPast;
      const target = resolveIrmaaPresetTarget(tier1Preset, contextFor(year))!;
      expect(target.premiumYear).toBe(latestTableYear + yearsPast);
      expect(target.tableYear).toBe(latestTableYear);
      expect(target.isEstimate).toBe(true);
      expect(target.limit).toBeGreaterThan(getIrmaaTiersForYear(latestTableYear).tiers.mfj[0].limit);
      expect(target.limit % IRMAA_LIMIT_ROUNDING).toBe(0);
    });

    it('rises each year as the premium year moves out', () => {
      const years = [2028, 2029, 2030, 2031];
      const limits = years.map((y) => resolveIrmaaPresetTarget(tier1Preset, contextFor(y))!.limit);
      limits.slice(1).forEach((limit, i) => expect(limit).toBeGreaterThan(limits[i]));
    });

    it('labels IRMAA presets without a dollar figure', () => {
      for (const preset of CONVERSION_TARGET_PRESETS.filter((p) => p.type === 'irmaa')) {
        expect(preset.shortLabel).toMatch(/^Tier \d$/);
        expect(preset.description).not.toMatch(/\$/);
      }
    });
  });

  it('leaves a typed custom target to the start-year indexing path', () => {
    const custom = getTargetPresetInfo(123456)!;
    expect(
      getIrmaaPresetTargetMAGI(custom, {
        year: FIRST_RULE_YEAR,
        isSingle: false,
        cpiFactor: 1,
        simStartYear: FIRST_RULE_YEAR,
        cpiRate: CPI_RATE,
        healthcareRate: 0.05,
      })
    ).toBeNull();
  });
});

describe('payroll and plan limits by year', () => {
  const START_2028 = 2028;
  const SALARY = 400000; // above the wage base and 401(k) limit in every year tested
  const YOUNG_BIRTH_YEAR_OFFSET = 40; // under 50, so no catch-up
  const SS_RATE = 0.062;
  const MEDICARE_RATE = 0.0145;
  const ADDITIONAL_MEDICARE_RATE = 0.009;

  const salaryInputs = (startYear: number): AppStateInputs => ({
    you: { birthDate: `${startYear - YOUNG_BIRTH_YEAR_OFFSET}-06-15`, plannedRetirementAge: 65, activeSalary: SALARY, targetSSClaimingAge: 67, estimatedPIA: 3000 },
    wife: { birthDate: '1964-01-01', plannedRetirementAge: 61, activeSalary: 0, targetSSClaimingAge: 67, estimatedPIA: 1500 },
    portfolio: { yourPreTaxIRA: 500000, yourRothIRA: 50000, yourTaxableBrokerage: 400000, yourTaxableBasis: 0, yourCash: 50000, wifePreTaxIRA: 0, wifeRothIRA: 0, wifeTaxableBrokerage: 0, wifeTaxableBasis: 0, wifeCash: 0 },
    jurisdiction: { currentState: 'FL', targetState: 'FL', relocationYear: null },
    growthAssumptions: { equityReturnRate: 0.07, fixedIncomeReturnRate: 0.04, cpiInflationRate: CPI_RATE, healthcareInflationRate: 0.05 },
    annualLivingExpenses: 60000,
    annualRothConversion: 0,
    rothConversionStrategy: 'flat',
    rothConversionTargetValue: null,
    simulationStartYear: startYear,
    rothConversionStartYear: startYear,
    rothConversionEndYear: startYear,
    monteCarloSettings: { mode: 'monte-carlo', trials: 10, equityVolatility: 0.15, fixedIncomeVolatility: 0.05, correlation: 0.15, seed: null },
    isConfigured: true,
    isSingleFiler: true,
  });

  afterEach(() => {
    delete FED_YEAR_RULES[LATER_RULE_YEAR];
  });

  it('indexes the 2026 limits by CPI when the simulation starts later', () => {
    const row = runRetirementSimulation(salaryInputs(START_2028))[0];
    const rules = getFederalRules(START_2028);
    const factor = row.federalIndexFactor!;
    expect(factor).toBeGreaterThan(row.cpiFactor);
    expect(row.employee401kContribution).toBeCloseTo(rules.payroll.elective401kLimit * factor, 0);
    const threshold = rules.payroll.additionalMedicareThreshold.single; // fixed by statute, not indexed
    const expectedFica = SS_RATE * rules.payroll.oasdiWageBase * factor + MEDICARE_RATE * SALARY + ADDITIONAL_MEDICARE_RATE * (SALARY - threshold);
    expect(row.ficaTaxesPaid).toBeCloseTo(expectedFica, 0);
  });

  it('uses a later entry limits from its own year onward', () => {
    const LATER_401K_LIMIT = 25500;
    const base = FED_YEAR_RULES[FIRST_RULE_YEAR];
    FED_YEAR_RULES[LATER_RULE_YEAR] = { ...base, payroll: { ...base.payroll, elective401kLimit: LATER_401K_LIMIT } };
    const row = runRetirementSimulation(salaryInputs(LATER_RULE_YEAR))[0];
    expect(row.employee401kContribution).toBeCloseTo(LATER_401K_LIMIT * row.federalIndexFactor!, 0);
  });
});

describe('Medicare standard amounts by year', () => {
  const HC_INFLATION = 0.05;
  const YEARS_AHEAD = 3;
  const PUBLISHED_2027 = { partB: 230.0, partD: 41.0, partBDeductible: 290 };

  afterEach(() => {
    delete MEDICARE_STANDARD_AMOUNTS_BY_YEAR[LATER_RULE_YEAR];
  });

  it('returns a published year unscaled', () => {
    expect(getMedicareStandardAmounts(FIRST_RULE_YEAR, HC_INFLATION)).toBe(MEDICARE_STANDARD_AMOUNTS_BY_YEAR[FIRST_RULE_YEAR]);
  });

  it('estimates a missing year by growing the latest earlier entry at healthcare inflation', () => {
    const known = MEDICARE_STANDARD_AMOUNTS_BY_YEAR[FIRST_RULE_YEAR];
    const growth = Math.pow(1 + HC_INFLATION, YEARS_AHEAD);
    const result = getMedicareStandardAmounts(FIRST_RULE_YEAR + YEARS_AHEAD, HC_INFLATION);
    expect(result.partB).toBeCloseTo(known.partB * growth, 6);
    expect(result.partD).toBeCloseTo(known.partD * growth, 6);
    expect(result.partBDeductible).toBeCloseTo(known.partBDeductible * growth, 6);
  });

  it('uses a published entry from its year and grows from it afterward', () => {
    MEDICARE_STANDARD_AMOUNTS_BY_YEAR[LATER_RULE_YEAR] = PUBLISHED_2027;
    expect(getMedicareStandardAmounts(LATER_RULE_YEAR, HC_INFLATION)).toBe(PUBLISHED_2027);
    expect(getMedicareStandardAmounts(LATER_RULE_YEAR + 1, HC_INFLATION).partB).toBeCloseTo(PUBLISHED_2027.partB * (1 + HC_INFLATION), 6);
    expect(getMedicareStandardAmounts(LATER_RULE_YEAR + 1, HC_INFLATION).partBDeductible).toBeCloseTo(PUBLISHED_2027.partBDeductible * (1 + HC_INFLATION), 6);
  });

  it('returns the first entry for a year before any published entry', () => {
    expect(getMedicareStandardAmounts(FIRST_RULE_YEAR - 1, HC_INFLATION)).toBe(MEDICARE_STANDARD_AMOUNTS_BY_YEAR[FIRST_RULE_YEAR]);
  });

  it('drives the engine premiums: a 2028 start grows 2026 premiums, a published 2028 does not', () => {
    const inputs = (): AppStateInputs => ({
      you: { birthDate: '1960-01-01', plannedRetirementAge: 62, activeSalary: 0, targetSSClaimingAge: 67, estimatedPIA: 0 },
      wife: { birthDate: '1960-01-01', plannedRetirementAge: 62, activeSalary: 0, targetSSClaimingAge: 67, estimatedPIA: 0 },
      portfolio: { yourPreTaxIRA: 0, yourRothIRA: 0, yourTaxableBrokerage: 0, yourTaxableBasis: 0, yourCash: 2000000, wifePreTaxIRA: 0, wifeRothIRA: 0, wifeTaxableBrokerage: 0, wifeTaxableBasis: 0, wifeCash: 0 },
      jurisdiction: { currentState: 'FL', targetState: 'FL', relocationYear: null },
      growthAssumptions: { equityReturnRate: 0.07, fixedIncomeReturnRate: 0.04, cpiInflationRate: CPI_RATE, healthcareInflationRate: HC_INFLATION },
      annualLivingExpenses: 50000,
      annualRothConversion: 0,
      rothConversionStrategy: 'flat',
      rothConversionTargetValue: null,
      simulationStartYear: 2028,
      rothConversionStartYear: 2028,
      rothConversionEndYear: 2028,
      monteCarloSettings: { mode: 'monte-carlo', trials: 10, equityVolatility: 0.15, fixedIncomeVolatility: 0.05, correlation: 0.15, seed: null },
      isConfigured: true,
      isSingleFiler: true,
    });
    const MONTHS = 12;
    const estimated = runRetirementSimulation(inputs())[0].medicareBasePremiums!;
    const base = MEDICARE_STANDARD_AMOUNTS_BY_YEAR[FIRST_RULE_YEAR];
    expect(estimated).toBeCloseTo((base.partB + base.partD) * MONTHS * Math.pow(1 + HC_INFLATION, 2), 0);

    const PUBLISHED_2028 = { partB: 250, partD: 45, partBDeductible: 300 };
    MEDICARE_STANDARD_AMOUNTS_BY_YEAR[2028] = PUBLISHED_2028;
    try {
      const published = runRetirementSimulation(inputs())[0].medicareBasePremiums!;
      expect(published).toBeCloseTo((PUBLISHED_2028.partB + PUBLISHED_2028.partD) * MONTHS, 0);
    } finally {
      delete MEDICARE_STANDARD_AMOUNTS_BY_YEAR[2028];
    }
  });
});

describe('IRMAA tables by year', () => {
  const years = getPublishedIrmaaTableYears();
  const latestYear = years[years.length - 1];
  const STATUSES = ['mfj', 'single'] as const;
  const HEALTHCARE_RATE = 0.05;
  const published = (year: number) => getIrmaaTiersForYear(year).tiers;
  // Scaling for a premium year in a simulation that starts at the first published table year
  const scalingFor = (year: number): IrmaaScaling => ({
    cpiFactor: Math.pow(1 + CPI_RATE, year - years[0]),
    healthcareFactor: Math.pow(1 + HEALTHCARE_RATE, year - years[0]),
    simStartYear: years[0],
    cpiRate: CPI_RATE,
    healthcareRate: HEALTHCARE_RATE,
  });

  it('keeps every year well formed: rising limits, rising surcharges, no surcharge in tier 0, open top tier', () => {
    for (const year of years) {
      for (const status of STATUSES) {
        const tiers = published(year)[status];
        expect(tiers[0].partBSurcharge + tiers[0].partDSurcharge).toBe(0);
        expect(tiers[tiers.length - 1].limit).toBe(Infinity);
        tiers.forEach((tier, index) => {
          expect(tier.tierNumber).toBe(index);
          if (index === 0) return;
          expect(tier.limit).toBeGreaterThan(tiers[index - 1].limit);
          expect(tier.partBSurcharge).toBeGreaterThan(tiers[index - 1].partBSurcharge);
          expect(tier.partDSurcharge).toBeGreaterThan(tiers[index - 1].partDSurcharge);
        });
      }
    }
  });

  it('has joint limits above single limits in each tier', () => {
    for (const year of years) {
      const { mfj, single } = published(year);
      mfj.slice(0, -1).forEach((tier, index) => expect(tier.limit).toBeGreaterThan(single[index].limit));
    }
  });

  it('uses the table for the premium year when one is published', () => {
    const lookup = getIrmaaTiersForYear(latestYear);
    expect(lookup.tableYear).toBe(latestYear);
    expect(lookup.isEstimate).toBe(false);
    expect(lookup.tiers).toBe(published(latestYear));
  });

  it('falls back to the latest table and flags it when the premium year is not published', () => {
    const lookup = getIrmaaTiersForYear(latestYear + 2);
    expect(lookup.tableYear).toBe(latestYear);
    expect(lookup.isEstimate).toBe(true);
  });

  it('uses the earliest table, without flagging it, for a year before any table', () => {
    const lookup = getIrmaaTiersForYear(years[0] - 5);
    expect(lookup.tableYear).toBe(years[0]);
    expect(lookup.isEstimate).toBe(false);
  });

  it('uses the published limits and surcharges exactly for a published year, whatever the inflation', () => {
    for (const year of years) {
      const lookup = getIrmaaTiersForYear(year, scalingFor(year));
      expect(lookup.isEstimate).toBe(false);
      for (const status of STATUSES) {
        lookup.tiers[status].forEach((tier, index) => {
          const expected = published(year)[status][index];
          expect(tier.limit).toBeCloseTo(expected.limit, 6);
          expect(tier.partBSurcharge).toBeCloseTo(expected.partBSurcharge, 6);
          expect(tier.partDSurcharge).toBeCloseTo(expected.partDSurcharge, 6);
        });
      }
    }
  });

  it('estimates a later year by inflating the latest published table, not an older one', () => {
    const yearsBeyond = 3;
    const year = latestYear + yearsBeyond;
    const lookup = getIrmaaTiersForYear(year, scalingFor(year));
    expect(lookup.tableYear).toBe(latestYear);
    expect(lookup.isEstimate).toBe(true);
    const latest = published(latestYear).mfj;
    lookup.tiers.mfj.forEach((tier, index) => {
      if (latest[index].inflationIndexed && latest[index].limit !== Infinity) {
        const inflated = latest[index].limit * Math.pow(1 + CPI_RATE, yearsBeyond);
        expect(tier.limit).toBe(Math.round(inflated / IRMAA_LIMIT_ROUNDING) * IRMAA_LIMIT_ROUNDING);
      } else {
        expect(tier.limit).toBe(latest[index].limit);
      }
      expect(tier.partBSurcharge).toBeCloseTo(latest[index].partBSurcharge * Math.pow(1 + HEALTHCARE_RATE, yearsBeyond), 6);
    });
  });
});

describe('IRMAA table access', () => {
  const SOURCE_ROOT = join(__dirname, '..');
  const TABLE_MODULE = join(SOURCE_ROOT, 'engine', 'federalTaxRules.ts');
  const FORBIDDEN = [/IRMAA_TIERS_BY_YEAR/, /indexedIrmaaLimit/];

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
    });
  }

  it('lets only the tax rules module read the raw IRMAA tables or index their limits itself', () => {
    const offenders = sourceFiles(SOURCE_ROOT)
      .filter((file) => file !== TABLE_MODULE && !file.endsWith('federalTaxRules.test.ts'))
      .filter((file) => FORBIDDEN.some((pattern) => pattern.test(readFileSync(file, 'utf8'))));
    expect(offenders).toEqual([]);
  });
});
