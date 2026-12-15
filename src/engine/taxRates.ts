// Tax rates & reference data for the Retirement Scenario Optimizer. Federal brackets, deductions and
// IRMAA tiers live in the year-keyed tables in federalTaxRules.ts.
import { getFederalRules, getFederalRulesBaseYear, getIrmaaTiersForYear } from './federalTaxRules';
export type { TaxBracket, IRMAATier } from './federalTaxRules';

/** Additional Medicare Tax rate (IRC 3101(b)(2)) on wages. Thresholds are year-keyed in federalTaxRules.ts. */
export const STATUTORY_ADDITIONAL_MEDICARE_RATE = 0.009;

/**
 * Latest-known-year federal rules, private to the static Roth target presets and defaults below, which
 * are built once at load and need a single fixed year. Nothing else exports flat federal constants:
 * engine calculations must look rules up by tax year through getFederalIndexing.
 */
const LATEST_FEDERAL_RULES = getFederalRules();
const FED_BRACKETS_MFJ = LATEST_FEDERAL_RULES.brackets.mfj;
const FED_BRACKETS_SINGLE = LATEST_FEDERAL_RULES.brackets.single;
const FED_STANDARD_DEDUCTION_MFJ = LATEST_FEDERAL_RULES.standardDeduction.mfj;
// The same fixed year, with that year's published IRMAA table
const PRESET_IRMAA_TIERS = getIrmaaTiersForYear(getFederalRulesBaseYear()).tiers;
const IRMAA_TIERS_MFJ = PRESET_IRMAA_TIERS.mfj;
const IRMAA_TIERS_SINGLE = PRESET_IRMAA_TIERS.single;

/**
 * Net Investment Income Tax (NIIT) Statutory Constants (IRC Section 1411)
 */
export const STATUTORY_NIIT_RATE = 0.038;
/** Net capital losses beyond gains can offset this much ordinary income per year (same for single and MFJ); the rest carries forward. */
export const CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT = 3000;
export const STATUTORY_NIIT_THRESHOLD_SINGLE = 200000;
export const STATUTORY_NIIT_THRESHOLD_MFJ = 250000;

/**
 * Social Security Taxability Statutory Constants (IRC Section 86)
 */
/** Provisional income is other income plus this share of the Social Security benefit. */
export const STATUTORY_SS_PROVISIONAL_INCOME_BENEFIT_SHARE = 0.5;
/** Share of benefits that becomes taxable between the base amount and the additional amount. */
export const STATUTORY_SS_FIRST_TIER_TAXABLE_PORTION = 0.5;
/** Provisional income above which benefits start to be taxable (not inflation indexed). */
export const STATUTORY_SS_BASE_AMOUNT_SINGLE = 25000;
export const STATUTORY_SS_BASE_AMOUNT_MFJ = 32000;
/** Provisional income above which up to 85% of benefits is taxable (not inflation indexed). */
export const STATUTORY_SS_ADDITIONAL_AMOUNT_SINGLE = 34000;
export const STATUTORY_SS_ADDITIONAL_AMOUNT_MFJ = 44000;
export const STATUTORY_MAX_TAXABLE_SS_PORTION = 0.85;
export const STATUTORY_SS_TORPEDO_MULTIPLIER = 1 + STATUTORY_MAX_TAXABLE_SS_PORTION; // 1.85

/**
 * Statutory lookback period for Medicare Part B and Part D IRMAA determinations (Social Security Act Section 1839(i))
 */
export const STATUTORY_IRMAA_LOOKBACK_YEARS = 2;

/**
 * Statutory Medicare eligibility age (Title XVIII of the Social Security Act)
 */
export const STATUTORY_MEDICARE_ELIGIBILITY_AGE = 65;

/**
 * Default Fill-to-Target benchmark target (derived dynamically from the 12% Federal Tax Bracket ceiling in FED_BRACKETS_MFJ)
 */
export const DEFAULT_FILL_TO_TARGET_VALUE = FED_BRACKETS_MFJ.find((b) => b.rate === 0.12)?.limit ?? 100800;

/**
 * How a preset's dollar value is carried to a simulated year: 'federal' follows the year's federal rule
 * indexing, 'start-year' follows plan CPI from the simulation start (custom values entered in start-year
 * dollars), and 'fixed' is not adjusted (statutory IRMAA top cliff).
 */
export type PresetIndexing = 'federal' | 'start-year' | 'fixed';

export function presetIndexFactor(
  preset: { indexing: PresetIndexing },
  cpiFactor: number,
  federalIndexFactor: number
): number {
  if (preset.indexing === 'fixed') return 1;
  return preset.indexing === 'federal' ? federalIndexFactor : cpiFactor;
}

export interface ConversionTargetPreset {
  id: string;
  type: 'bracket' | 'irmaa';
  indexing: PresetIndexing;
  rateLabel: string;
  shortLabel: string;
  description: string;
  jointBase: number;  // Taxable income ceiling for brackets, MAGI ceiling for IRMAA
  singleBase: number; // Single filer equivalent
  targetValue: number; // Preset value passed to inputs.rothConversionTargetValue
  /** For IRMAA presets: index of the tier whose upper MAGI limit is the target (0 is the Tier 1 boundary). */
  irmaaTierIndex?: number;
  color: string;
}

const BRACKET_COLORS: Record<number, string> = {
  0.10: 'rgba(244, 63, 94, 0.9)',
  0.12: 'rgba(244, 63, 94, 0.9)',
  0.22: 'rgba(249, 115, 22, 0.9)',
  0.24: 'rgba(236, 72, 153, 0.9)',
  0.32: 'rgba(168, 85, 247, 0.9)',
  0.35: 'rgba(239, 68, 68, 0.9)',
};

const IRMAA_TIER_COLORS: Record<number, string> = {
  1: 'rgba(16, 185, 129, 0.9)',
  2: 'rgba(245, 158, 11, 0.9)',
  3: 'rgba(59, 130, 246, 0.9)',
  4: 'rgba(236, 72, 153, 0.9)',
  5: 'rgba(239, 68, 68, 0.9)',
};

export const CONVERSION_TARGET_PRESETS: ConversionTargetPreset[] = [
  // Federal Tax Brackets derived dynamically from statutory tables
  ...FED_BRACKETS_MFJ.filter((b) => isFinite(b.limit)).map((b, idx) => {
    const single = FED_BRACKETS_SINGLE[idx]?.limit ?? b.limit / 2;
    const pct = Math.round(b.rate * 100);
    const kStr = (b.limit / 1000).toFixed(b.limit % 1000 === 0 ? 0 : 1);
    return {
      id: `bracket_${pct}`,
      type: 'bracket' as const,
      indexing: 'federal' as const,
      rateLabel: `${pct}%`,
      shortLabel: `${pct}% ($${kStr}k)`,
      description: `Top of ${pct}% Fed Tax Bracket ($${b.limit.toLocaleString()} Taxable Income)`,
      jointBase: b.limit,
      singleBase: single,
      targetValue: b.limit,
      color: BRACKET_COLORS[b.rate] || 'rgba(244, 63, 94, 0.9)',
    };
  }),

  // IRMAA Tiers derived dynamically from statutory tables
  {
    id: 'irmaa_1',
    type: 'irmaa' as const,
    irmaaTierIndex: 0,
    indexing: 'federal' as const,
    rateLabel: 'Tier 1',
    shortLabel: 'Tier 1',
    description: 'IRMAA Tier 1 cliff (limit two years ahead)',
    jointBase: IRMAA_TIERS_MFJ[0].limit,
    singleBase: IRMAA_TIERS_SINGLE[0].limit,
    targetValue: IRMAA_TIERS_MFJ[0].limit,
    color: IRMAA_TIER_COLORS[1],
  },
  {
    id: 'irmaa_2',
    type: 'irmaa' as const,
    irmaaTierIndex: 1,
    indexing: 'federal' as const,
    rateLabel: 'Tier 2',
    shortLabel: 'Tier 2',
    description: 'IRMAA Tier 2 cliff (limit two years ahead)',
    jointBase: IRMAA_TIERS_MFJ[1].limit,
    singleBase: IRMAA_TIERS_SINGLE[1].limit,
    targetValue: IRMAA_TIERS_MFJ[1].limit,
    color: IRMAA_TIER_COLORS[2],
  },
  {
    id: 'irmaa_3',
    type: 'irmaa' as const,
    irmaaTierIndex: 2,
    indexing: 'federal' as const,
    rateLabel: 'Tier 3',
    shortLabel: 'Tier 3',
    description: 'IRMAA Tier 3 cliff (limit two years ahead)',
    jointBase: IRMAA_TIERS_MFJ[2].limit,
    singleBase: IRMAA_TIERS_SINGLE[2].limit,
    targetValue: IRMAA_TIERS_MFJ[2].limit,
    color: IRMAA_TIER_COLORS[3],
  },
  {
    id: 'irmaa_4',
    type: 'irmaa' as const,
    irmaaTierIndex: 3,
    indexing: 'federal' as const,
    rateLabel: 'Tier 4',
    shortLabel: 'Tier 4',
    description: 'IRMAA Tier 4 cliff (limit two years ahead)',
    jointBase: IRMAA_TIERS_MFJ[3].limit,
    singleBase: IRMAA_TIERS_SINGLE[3].limit,
    targetValue: IRMAA_TIERS_MFJ[3].limit,
    color: IRMAA_TIER_COLORS[4],
  },
  {
    id: 'irmaa_5',
    type: 'irmaa' as const,
    irmaaTierIndex: 4,
    indexing: 'fixed' as const,
    rateLabel: 'Tier 5',
    shortLabel: 'Tier 5',
    description: 'IRMAA Tier 5 cliff (limit two years ahead)',
    jointBase: IRMAA_TIERS_MFJ[4].limit,
    singleBase: IRMAA_TIERS_SINGLE[4].limit,
    targetValue: 750000,
    color: IRMAA_TIER_COLORS[5],
  },
];

/**
 * Dollars kept below an IRMAA limit when filling to it. A surcharge tier applies once MAGI exceeds its
 * limit, and the conversion solver can end a fraction of a cent over, which would cross the cliff.
 */
export const IRMAA_TARGET_CUSHION_DOLLARS = 1;

export interface IrmaaTargetContext {
  /** Conversion year. Its MAGI sets the surcharge two years later, so the target is that later year's limit. */
  year: number;
  /** Filing status of the conversion year's return, which is the status IRMAA applies to this MAGI. */
  isSingle: boolean;
  /** Simulation CPI factor in the conversion year. */
  cpiFactor: number;
  simStartYear: number;
  cpiRate: number;
  healthcareRate: number;
}

/** An IRMAA preset's boundary for a conversion year, with where it came from. */
export interface IrmaaPresetTarget {
  /** The tier limit in force in the premium year: the MAGI above which the next surcharge tier applies. */
  limit: number;
  /** MAGI to fill to: a dollar under the limit. */
  targetMAGI: number;
  /** Calendar year the surcharge is billed: the conversion year plus the lookback. */
  premiumYear: number;
  /** Year of the published table the limit came from. */
  tableYear: number;
  /** True when the premium year has no published table, so the limit is inflated from an earlier one. */
  isEstimate: boolean;
}

/**
 * Boundary for an IRMAA preset in a conversion year: the tier limit in force in the premium year, which
 * is when the surcharge is billed. A published table is used as published. Later years are estimated by
 * carrying the premium year's CPI forward at the plan CPI rate, since the real figure depends on
 * inflation not yet known when the conversion year is simulated. Returns null for a preset that is not an
 * IRMAA tier boundary, such as a typed custom target.
 */
export function resolveIrmaaPresetTarget(
  preset: Pick<ConversionTargetPreset, 'irmaaTierIndex'>,
  context: IrmaaTargetContext
): IrmaaPresetTarget | null {
  if (preset.irmaaTierIndex === undefined) return null;
  const premiumYear = context.year + STATUTORY_IRMAA_LOOKBACK_YEARS;
  const lookup = getIrmaaTiersForYear(premiumYear, {
    cpiFactor: context.cpiFactor * Math.pow(1 + context.cpiRate, STATUTORY_IRMAA_LOOKBACK_YEARS),
    healthcareFactor: Math.pow(1 + context.healthcareRate, premiumYear - context.simStartYear),
    simStartYear: context.simStartYear,
    cpiRate: context.cpiRate,
    healthcareRate: context.healthcareRate,
  });
  const limit = (context.isSingle ? lookup.tiers.single : lookup.tiers.mfj)[preset.irmaaTierIndex].limit;
  return {
    limit,
    targetMAGI: limit - IRMAA_TARGET_CUSHION_DOLLARS,
    premiumYear,
    tableYear: lookup.tableYear,
    isEstimate: lookup.isEstimate,
  };
}

/** MAGI to fill to for an IRMAA preset in a conversion year, or null when the preset is not a tier boundary. */
export function getIrmaaPresetTargetMAGI(
  preset: Pick<ConversionTargetPreset, 'irmaaTierIndex'>,
  context: IrmaaTargetContext
): number | null {
  return resolveIrmaaPresetTarget(preset, context)?.targetMAGI ?? null;
}

/**
 * True when a typed target equals a preset's bracket ceiling expressed as AGI, that is the taxable income
 * ceiling plus the standard deduction of the latest rule year.
 */
export function matchesBracketTargetWithDeduction(preset: { jointBase: number }, targetValue: number | null): boolean {
  return targetValue !== null && targetValue === preset.jointBase + FED_STANDARD_DEDUCTION_MFJ;
}

export function getTargetPresetInfo(targetValue: number | null): ConversionTargetPreset | null {
  if (targetValue === null || targetValue === undefined || targetValue <= 0) return null;

  const found = CONVERSION_TARGET_PRESETS.find(
    (p) =>
      p.targetValue === targetValue ||
      p.jointBase === targetValue ||
      Math.abs(p.jointBase - targetValue) <= 1 ||
      matchesBracketTargetWithDeduction(p, targetValue)
  );
  if (found) return found;

  return {
    id: `custom_${targetValue}`,
    type: 'irmaa',
    indexing: 'start-year',
    rateLabel: `$${targetValue.toLocaleString()}`,
    shortLabel: `$${(targetValue / 1000).toFixed(0)}k`,
    description: `Target MAGI Limit ($${targetValue.toLocaleString()} MAGI)`,
    jointBase: targetValue,
    singleBase: targetValue / 2,
    targetValue: targetValue,
    color: 'rgba(14, 165, 233, 0.9)',
  };
}

// IRS Uniform Lifetime Table (Table III) for Age 72 to 100+
// Used to compute annual Pre-Tax IRA RMDs
export function getIRSUniformLifetimeFactor(age: number): number {
  if (age < 72) return 0;
  
  const factors: { [key: number]: number } = {
    72: 27.4,
    73: 26.5,
    74: 25.5,
    75: 24.6,
    76: 23.7,
    77: 22.9,
    78: 22.0,
    79: 21.1,
    80: 20.2,
    81: 19.4,
    82: 18.5,
    83: 17.7,
    84: 16.8,
    85: 16.0,
    86: 15.2,
    87: 14.4,
    88: 13.7,
    89: 12.9,
    90: 12.1,
    91: 11.5,
    92: 10.8,
    93: 10.1,
    94: 9.5,
    95: 8.9,
    96: 8.4,
    97: 7.8,
    98: 7.3,
    99: 6.8,
    100: 6.4,
    101: 6.0,
    102: 5.6,
    103: 5.2,
    104: 4.9,
    105: 4.6,
    106: 4.3,
    107: 4.1,
    108: 3.9,
    109: 3.7,
    110: 3.5,
  };
  
  if (age >= 110) return 3.5;
  return factors[age] || factors[72];
}


export const STATUTORY_AGED_DEDUCTION_AGE = 65;

/**
 * One Big Beautiful Bill Act (Public Law 119-21) senior deduction, tax years 2025 through 2028.
 * Per filer age 65 or older, not inflation indexed, available whether or not the filer itemizes.
 */
export const OBBBA_SENIOR_DEDUCTION_FIRST_YEAR = 2025;
export const OBBBA_SENIOR_DEDUCTION_LAST_YEAR = 2028;
export const OBBBA_SENIOR_DEDUCTION_PER_FILER = 6000;
export const OBBBA_SENIOR_DEDUCTION_PHASEOUT_RATE = 0.06;
export const OBBBA_SENIOR_DEDUCTION_PHASEOUT_THRESHOLD_MFJ = 150000;
export const OBBBA_SENIOR_DEDUCTION_PHASEOUT_THRESHOLD_SINGLE = 75000;

/**
 * OBBBA state and local tax (SALT) deduction cap. Base cap and phase-down threshold apply in the first
 * year and grow 1% per year through the last enhanced year. After that the pre-OBBBA cap returns.
 * The cap shrinks by 30% of MAGI above the threshold but never below the pre-OBBBA cap.
 */
export const OBBBA_SALT_CAP_FIRST_YEAR = 2025;
export const OBBBA_SALT_CAP_LAST_YEAR = 2029;
export const OBBBA_SALT_CAP_FIRST_YEAR_AMOUNT = 40000;
export const OBBBA_SALT_CAP_ANNUAL_GROWTH = 0.01;
export const OBBBA_SALT_PHASEDOWN_THRESHOLD_FIRST_YEAR = 500000;
export const OBBBA_SALT_PHASEDOWN_RATE = 0.30;
export const PRE_OBBBA_SALT_CAP = 10000;

/**
 * OBBBA charitable changes effective 2026: itemized gifts are reduced by a floor of 0.5% of AGI, and
 * non-itemizers may deduct cash gifts up to a fixed amount. These amounts are not inflation indexed.
 */
export const OBBBA_CHARITABLE_FIRST_YEAR = 2026;
export const OBBBA_CHARITABLE_ITEMIZED_AGI_FLOOR_RATE = 0.005;
export const OBBBA_NON_ITEMIZER_CHARITABLE_DEDUCTION_MFJ = 2000;
export const OBBBA_NON_ITEMIZER_CHARITABLE_DEDUCTION_SINGLE = 1000;
