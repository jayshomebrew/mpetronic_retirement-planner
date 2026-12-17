// Year-keyed federal tax rule tables. Each entry holds the published figures for the tax year in which
// it first applies. To add a new year, publish its figures as a new entry in FED_YEAR_RULES (source:
// the IRS inflation adjustment revenue procedure, e.g. Rev. Proc. 2025-32 for 2026). No logic changes.
import { resolveYearRules } from './states/stateTaxPrimitives';

export interface TaxBracket {
  rate: number;
  limit: number; // upper limit of this bracket (Infinity for the top bracket)
}

export interface IRMAATier {
  tierNumber: number;
  limit: number; // MAGI upper limit
  /** False for the top cliff, whose MAGI limit is fixed by statute and not adjusted for inflation. */
  inflationIndexed: boolean;
  partBSurcharge: number;
  partDSurcharge: number;
}

export interface FilingStatusRules<T> {
  mfj: T;
  single: T;
}

export interface FederalYearRules {
  /** Ordinary income brackets, in the dollars of the rule year. */
  brackets: FilingStatusRules<TaxBracket[]>;
  /** Long-term capital gains brackets: 0%, 15% and 20% tiers. */
  ltcgBrackets: FilingStatusRules<TaxBracket[]>;
  standardDeduction: FilingStatusRules<number>;
  /** Additional standard deduction for each filer age 65 or older (IRC Section 63(f)). */
  additionalStandardDeductionAged: FilingStatusRules<number>;
  /**
   * Payroll and retirement-plan limits, in the dollars of the rule year. Every dollar amount here is
   * multiplied by the index factor in a later simulated year, except the Additional Medicare Tax
   * thresholds, which are fixed by statute.
   */
  payroll: PayrollRules;
  /** Qualified charitable distribution limit per person (IRC Section 408(d)(8)), indexed. */
  qcdAnnualLimit: number;
}

export interface PayrollRules {
  /** Elective deferral limit for a 401(k) (IRC Section 402(g)). */
  elective401kLimit: number;
  /** Catch-up for filers age 50 or older. */
  catchUp401kLimit: number;
  /** Enhanced catch-up for filers age 60 through 63 (SECURE 2.0), replacing the standard catch-up. */
  enhancedCatchUp401kLimit: number;
  /** Social Security (OASDI) taxable wage base. */
  oasdiWageBase: number;
  /**
   * Additional Medicare Tax wage thresholds, not indexed. Employers withhold at the single figure for
   * each employee regardless of filing status. The joint figure applies when the return is settled.
   */
  additionalMedicareThreshold: FilingStatusRules<number>;
}

/**
 * IRMAA tiers by the calendar year whose Medicare premiums they set (source: CMS income-related monthly
 * adjustment amount tables). Add one entry each year when CMS announces the next year's tables. No logic
 * changes. Tier 5 represents MAGI at or above the top published limit, so its limit is Infinity. The top
 * published limit is "less than" $750k (joint) or $500k (single), so tier 4 uses the dollar below it.
 */
const IRMAA_TIERS_BY_YEAR: Record<number, FilingStatusRules<IRMAATier[]>> = {
  2026: {
    mfj: [
      { tierNumber: 0, limit: 218000, inflationIndexed: true, partBSurcharge: 0.00, partDSurcharge: 0.00 },
      { tierNumber: 1, limit: 274000, inflationIndexed: true, partBSurcharge: 81.20, partDSurcharge: 14.50 },
      { tierNumber: 2, limit: 342000, inflationIndexed: true, partBSurcharge: 202.90, partDSurcharge: 37.50 },
      { tierNumber: 3, limit: 410000, inflationIndexed: true, partBSurcharge: 324.60, partDSurcharge: 60.40 },
      { tierNumber: 4, limit: 749999, inflationIndexed: false, partBSurcharge: 446.30, partDSurcharge: 83.30 },
      { tierNumber: 5, limit: Infinity, inflationIndexed: true, partBSurcharge: 487.00, partDSurcharge: 91.00 },
    ],
    single: [
      { tierNumber: 0, limit: 109000, inflationIndexed: true, partBSurcharge: 0.00, partDSurcharge: 0.00 },
      { tierNumber: 1, limit: 137000, inflationIndexed: true, partBSurcharge: 81.20, partDSurcharge: 14.50 },
      { tierNumber: 2, limit: 171000, inflationIndexed: true, partBSurcharge: 202.90, partDSurcharge: 37.50 },
      { tierNumber: 3, limit: 205000, inflationIndexed: true, partBSurcharge: 324.60, partDSurcharge: 60.40 },
      { tierNumber: 4, limit: 499999, inflationIndexed: false, partBSurcharge: 446.30, partDSurcharge: 83.30 },
      { tierNumber: 5, limit: Infinity, inflationIndexed: true, partBSurcharge: 487.00, partDSurcharge: 91.00 },
    ],
  },
  2027: {
    mfj: [
      { tierNumber: 0, limit: 224000, inflationIndexed: true, partBSurcharge: 0.00, partDSurcharge: 0.00 },
      { tierNumber: 1, limit: 282000, inflationIndexed: true, partBSurcharge: 83.70, partDSurcharge: 15.40 },
      { tierNumber: 2, limit: 354000, inflationIndexed: true, partBSurcharge: 209.40, partDSurcharge: 39.70 },
      { tierNumber: 3, limit: 424000, inflationIndexed: true, partBSurcharge: 335.00, partDSurcharge: 64.00 },
      { tierNumber: 4, limit: 749999, inflationIndexed: false, partBSurcharge: 460.60, partDSurcharge: 88.30 },
      { tierNumber: 5, limit: Infinity, inflationIndexed: true, partBSurcharge: 502.40, partDSurcharge: 96.40 },
    ],
    single: [
      { tierNumber: 0, limit: 112000, inflationIndexed: true, partBSurcharge: 0.00, partDSurcharge: 0.00 },
      { tierNumber: 1, limit: 141000, inflationIndexed: true, partBSurcharge: 83.70, partDSurcharge: 15.40 },
      { tierNumber: 2, limit: 177000, inflationIndexed: true, partBSurcharge: 209.40, partDSurcharge: 39.70 },
      { tierNumber: 3, limit: 212000, inflationIndexed: true, partBSurcharge: 335.00, partDSurcharge: 64.00 },
      { tierNumber: 4, limit: 499999, inflationIndexed: false, partBSurcharge: 460.60, partDSurcharge: 88.30 },
      { tierNumber: 5, limit: Infinity, inflationIndexed: true, partBSurcharge: 502.40, partDSurcharge: 96.40 },
    ],
  },
};

/**
 * How to carry published IRMAA dollars to a simulated premium year when no table is published for it.
 * Limits grow with CPI and surcharges with healthcare inflation, both measured from the table's own year.
 */
export interface IrmaaScaling {
  /** Simulation CPI factor in the premium year (1.0 in the simulation start year). */
  cpiFactor: number;
  /** Simulation healthcare inflation factor in the premium year (1.0 in the simulation start year). */
  healthcareFactor: number;
  simStartYear: number;
  cpiRate: number;
  healthcareRate: number;
}

/** The IRMAA tiers that govern a premium year, with the published table they came from. */
export interface IrmaaTiersForYear {
  /** Limits and monthly per-person surcharges in the premium year's dollars. The top limit is Infinity. */
  tiers: FilingStatusRules<IRMAATier[]>;
  /** Year of the published table the tiers come from: the latest published at or before the premium year. */
  tableYear: number;
  /** True when no table is published for the premium year, so an earlier published table stands in for it. */
  isEstimate: boolean;
}

function publishedIrmaaYears(): number[] {
  return Object.keys(IRMAA_TIERS_BY_YEAR).map(Number).sort((a, b) => a - b);
}

/** Calendar years that have a published IRMAA table, oldest first. */
export function getPublishedIrmaaTableYears(): number[] {
  return publishedIrmaaYears();
}

/** CMS publishes IRMAA MAGI limits rounded to this many dollars, so estimated limits are rounded the same way. */
const IRMAA_LIMIT_ROUNDING_DOLLARS = 1000;

function scaleIrmaaTiers(tiers: IRMAATier[], limitFactor: number, surchargeFactor: number): IRMAATier[] {
  return tiers.map((tier) => ({
    ...tier,
    // The top cliff is statutory and stays fixed
    limit:
      tier.limit === Infinity || !tier.inflationIndexed
        ? tier.limit
        : Math.round((tier.limit * limitFactor) / IRMAA_LIMIT_ROUNDING_DOLLARS) * IRMAA_LIMIT_ROUNDING_DOLLARS,
    partBSurcharge: tier.partBSurcharge * surchargeFactor,
    partDSurcharge: tier.partDSurcharge * surchargeFactor,
  }));
}

/**
 * The only source of IRMAA tiers for a premium year (the calendar year whose Medicare premiums they set).
 * A published table is used as published. A year with no published table is estimated from the latest
 * earlier published table: its limits are inflated with CPI and rounded to the nearest $1,000 as CMS does,
 * and its surcharges are inflated with healthcare inflation. Without scaling, the published table is
 * returned in its own dollars, flagged as an estimate when it is from an earlier year than the one asked for.
 */
export function getIrmaaTiersForYear(premiumYear: number, scaling?: IrmaaScaling): IrmaaTiersForYear {
  const years = publishedIrmaaYears();
  const applicable = years.filter((y) => y <= premiumYear);
  const tableYear = applicable.length > 0 ? applicable[applicable.length - 1] : years[0];
  const published = IRMAA_TIERS_BY_YEAR[tableYear];
  const isEstimate = tableYear < premiumYear;
  // A published table is used exactly, whatever inflation a simulated path has seen
  if (!scaling || !isEstimate) return { tiers: published, tableYear, isEstimate };

  // Each factor is re-based from the simulation start year to the table's own year, so only the years
  // after the latest published one are inflated.
  const limitFactor = scaling.cpiFactor * Math.pow(1 + scaling.cpiRate, scaling.simStartYear - tableYear);
  const surchargeFactor =
    scaling.healthcareFactor * Math.pow(1 + scaling.healthcareRate, scaling.simStartYear - tableYear);
  return {
    tiers: {
      mfj: scaleIrmaaTiers(published.mfj, limitFactor, surchargeFactor),
      single: scaleIrmaaTiers(published.single, limitFactor, surchargeFactor),
    },
    tableYear,
    isEstimate,
  };
}

export const FED_YEAR_RULES: Record<number, FederalYearRules> = {
  // 2026: brackets and deductions per Rev. Proc. 2025-32. LTCG limits per its section 4.03.
  2026: {
    brackets: {
      mfj: [
        { rate: 0.10, limit: 24800 },
        { rate: 0.12, limit: 100800 },
        { rate: 0.22, limit: 211400 },
        { rate: 0.24, limit: 403550 },
        { rate: 0.32, limit: 512450 },
        { rate: 0.35, limit: 768700 },
        { rate: 0.37, limit: Infinity },
      ],
      single: [
        { rate: 0.10, limit: 12400 },
        { rate: 0.12, limit: 50400 },
        { rate: 0.22, limit: 105700 },
        { rate: 0.24, limit: 201775 },
        { rate: 0.32, limit: 256225 },
        { rate: 0.35, limit: 640600 },
        { rate: 0.37, limit: Infinity },
      ],
    },
    ltcgBrackets: {
      mfj: [
        { rate: 0.00, limit: 98900 },
        { rate: 0.15, limit: 613700 },
        { rate: 0.20, limit: Infinity },
      ],
      single: [
        { rate: 0.00, limit: 49450 },
        { rate: 0.15, limit: 545500 },
        { rate: 0.20, limit: Infinity },
      ],
    },
    standardDeduction: { mfj: 32200, single: 16100 },
    additionalStandardDeductionAged: { mfj: 1650, single: 2050 },
    // 2026 limits: IRS Notice 2025-67 (plan limits), SSA 2026 wage base, CMS 2026 Part D base premium.
    payroll: {
      elective401kLimit: 24500,
      catchUp401kLimit: 8000,
      enhancedCatchUp401kLimit: 11250,
      oasdiWageBase: 184500,
      additionalMedicareThreshold: { mfj: 250000, single: 200000 },
    },
    qcdAnnualLimit: 111000,
  },
};

/** Rules in force for a tax year: the latest entry at or before it, or the latest entry when no year is given. */
export function getFederalRules(year?: number): FederalYearRules {
  return resolveYearRules(FED_YEAR_RULES, year);
}

/** The first year of the entry that governs a tax year. */
export function getFederalRulesBaseYear(year?: number): number {
  const years = Object.keys(FED_YEAR_RULES).map(Number).sort((a, b) => a - b);
  if (year === undefined) return years[years.length - 1];
  const applicable = years.filter((y) => y <= year);
  return applicable.length > 0 ? applicable[applicable.length - 1] : years[0];
}

/**
 * Rules for one simulated year paired with the factor that carries their dollar limits to that year.
 * Dollar limits (brackets, deductions) are multiplied by indexFactor. Rates are not. IRMAA tiers are not
 * part of these rules: getIrmaaTiersForYear supplies them, using published tables where they exist.
 */
export interface FederalIndexing {
  rules: FederalYearRules;
  indexFactor: number;
}

/**
 * Index factor from a rule entry's dollars to a simulated year. The simulation CPI factor is 1.0 in the
 * simulation start year, so it is re-based to the rule year: a rule year before the start year is inflated
 * further, and one after the start year is deflated back to its own year.
 */
export function federalIndexFactor(
  year: number,
  cpiFactor: number,
  simStartYear: number,
  cpiRate: number
): number {
  const ruleYear = getFederalRulesBaseYear(year);
  return cpiFactor * Math.pow(1 + cpiRate, simStartYear - ruleYear);
}

export function getFederalIndexing(
  year: number,
  cpiFactor: number,
  simStartYear: number,
  cpiRate: number
): FederalIndexing {
  return {
    rules: getFederalRules(year),
    indexFactor: federalIndexFactor(year, cpiFactor, simStartYear, cpiRate),
  };
}

/** Standard Medicare amounts per person, as published by CMS for one calendar year. */
export interface MedicareStandardAmounts {
  /** Part B standard monthly premium. */
  partB: number;
  /** Part D national base beneficiary monthly premium. */
  partD: number;
  /** Part B annual deductible. */
  partBDeductible: number;
}

/**
 * Published standard Medicare amounts by calendar year. Add one entry each year when CMS announces the
 * next year's amounts (Part B standard premium, Part D national base beneficiary premium, Part B deductible). A year with no
 * entry is estimated from the latest earlier entry by getMedicareStandardAmounts.
 */
export const MEDICARE_STANDARD_AMOUNTS_BY_YEAR: Record<number, MedicareStandardAmounts> = {
  2026: { partB: 202.90, partD: 38.99, partBDeductible: 283 },
  // Part D is plan dependent, so the 2026 national base figure stands in as a default only. Enter your
  // own plan's premium on the healthcare card.
  2027: { partB: 209.40, partD: 38.99, partBDeductible: 292 },
};

/**
 * Standard Medicare premiums for a calendar year. A published year is returned as is. A year after the
 * latest published one is estimated by growing that entry at the healthcare inflation rate. A year before
 * the first published entry returns the first entry, since there is nothing earlier to scale from.
 */
export function getMedicareStandardAmounts(year: number, healthcareInflationRate: number): MedicareStandardAmounts {
  const exact = MEDICARE_STANDARD_AMOUNTS_BY_YEAR[year];
  if (exact) return exact;
  const years = Object.keys(MEDICARE_STANDARD_AMOUNTS_BY_YEAR).map(Number).sort((a, b) => a - b);
  const earlier = years.filter((y) => y < year);
  if (earlier.length === 0) return MEDICARE_STANDARD_AMOUNTS_BY_YEAR[years[0]];
  const lastKnownYear = earlier[earlier.length - 1];
  const growth = Math.pow(1 + healthcareInflationRate, year - lastKnownYear);
  const known = MEDICARE_STANDARD_AMOUNTS_BY_YEAR[lastKnownYear];
  return { partB: known.partB * growth, partD: known.partD * growth, partBDeductible: known.partBDeductible * growth };
}
