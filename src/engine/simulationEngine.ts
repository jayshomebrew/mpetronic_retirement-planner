import { AppStateInputs, SimulationResultRow, LockedReturnSequence, getSimulationStartYear, getSSPaymentLevel, normalizeDetailedExpenses, DEFAULT_YOUR_BIRTH_YEAR, DEFAULT_WIFE_BIRTH_YEAR, DEFAULT_YOUR_LONGEVITY_AGE, DEFAULT_WIFE_LONGEVITY_AGE, ALL_STATES_COST_KEY, StateHealthcareConfig } from '../types';
import {
  STATUTORY_ADDITIONAL_MEDICARE_RATE,
  STATUTORY_NIIT_RATE,
  CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT,
  STATUTORY_NIIT_THRESHOLD_SINGLE,
  STATUTORY_NIIT_THRESHOLD_MFJ,
  STATUTORY_MAX_TAXABLE_SS_PORTION,
  STATUTORY_SS_ADDITIONAL_AMOUNT_MFJ,
  STATUTORY_SS_ADDITIONAL_AMOUNT_SINGLE,
  STATUTORY_SS_BASE_AMOUNT_MFJ,
  STATUTORY_SS_BASE_AMOUNT_SINGLE,
  STATUTORY_SS_FIRST_TIER_TAXABLE_PORTION,
  STATUTORY_SS_PROVISIONAL_INCOME_BENEFIT_SHARE,
  getIRSUniformLifetimeFactor,
  getTargetPresetInfo,
  getIrmaaPresetTargetMAGI,
  presetIndexFactor,
} from './taxRates';
import { calculateFederalDeduction, countAgedFilers } from './federalDeduction';
import { splitRothConversion } from './rothConversionSplit';
import {
  FederalIndexing,
  IrmaaTiersForYear,
  getFederalIndexing,
  getIrmaaTiersForYear,
  getMedicareStandardAmounts,
} from './federalTaxRules';
import { calculateStateAndLocalTax, calculatePensionExclusion, getStateTaxProfile, resolveActiveJurisdiction } from './stateTaxRegistry';

const TARGET_AGI_DEDUCTION_ITERATIONS = 12;
// Payroll and plan limits are year-keyed in federalTaxRules.ts (payroll). Rates below are statutory.
const OASDI_EMPLOYEE_RATE = 0.062;
const MEDICARE_EMPLOYEE_RATE = 0.0145;

/**
 * IRMAA tiers in force for a ledger row's year, scaled exactly as the simulation scaled them. For code that
 * shows or explains a row's tier and limits, so it agrees with the tier the simulation assigned.
 * Healthcare inflation is compounded at the plan rate, so surcharges can differ slightly from the
 * simulation when realized healthcare inflation was entered for past years. Limits are unaffected.
 */
export function getIrmaaTiersForRow(
  row: { year: number; cpiFactor: number },
  inputs: AppStateInputs
): IrmaaTiersForYear {
  const simStartYear = getSimulationStartYear(inputs);
  const healthcareRate = inputs.growthAssumptions.healthcareInflationRate;
  return getIrmaaTiersForYear(row.year, {
    cpiFactor: row.cpiFactor,
    healthcareFactor: Math.pow(1 + healthcareRate, row.year - simStartYear),
    simStartYear,
    cpiRate: inputs.growthAssumptions.cpiInflationRate,
    healthcareRate,
  });
}

// Helper to calculate Social Security benefit based on claiming age
export function calculateSSBenefit(pia: number, claimingAge: number): number {
  const FRA = 67;
  if (claimingAge < 62) claimingAge = 62;
  if (claimingAge > 70) claimingAge = 70;

  if (claimingAge < FRA) {
    // 5/9 of 1% per month for first 36 months before FRA
    // 5/12 of 1% per month for any additional months
    const totalMonthsBefore = (FRA - claimingAge) * 12;
    const first36Months = Math.min(totalMonthsBefore, 36);
    const additionalMonths = Math.max(0, totalMonthsBefore - 36);

    const first36Reduction = first36Months * (5 / 900);
    const additionalReduction = additionalMonths * (5 / 1200);
    const totalReduction = first36Reduction + additionalReduction;

    return pia * (1 - totalReduction);
  } else if (claimingAge > FRA) {
    // Delayed retirement credits: 2/3 of 1% per month (8% per year)
    const yearsAfter = claimingAge - FRA;
    const credit = yearsAfter * 0.08;
    return pia * (1 + credit);
  } else {
    return pia;
  }
}

/** Full retirement age for retirement, spousal and survivor benefits (birth year 1960 or later for retirement, 1962 or later for survivors). */
export const SS_FULL_RETIREMENT_AGE = 67;
/** Earliest age a spousal benefit can start. */
export const SS_SPOUSAL_EARLIEST_AGE = 62;
/** A spouse's maximum benefit is this share of the worker's PIA. */
export const SS_SPOUSAL_PIA_SHARE = 0.5;
/** Spousal reduction: 25/36 of 1% per month for the first 36 months before FRA. */
export const SS_SPOUSAL_REDUCTION_PER_MONTH_FIRST_TIER = 25 / 3600;
/** Spousal reduction: 5/12 of 1% for each month beyond the first 36. */
export const SS_SPOUSAL_REDUCTION_PER_MONTH_SECOND_TIER = 5 / 1200;
export const SS_EARLY_REDUCTION_FIRST_TIER_MONTHS = 36;
/** Earliest age an aged widow(er) benefit can start. */
export const SS_SURVIVOR_EARLIEST_AGE = 60;
/** Share of the deceased worker's benefit paid to a survivor who starts at the earliest age; rises linearly to 100% at FRA. */
export const SS_SURVIVOR_EARLIEST_AGE_FACTOR = 0.715;
/** Widow(er)'s limit: when the worker claimed early, the survivor gets at most the larger of the worker's benefit or this share of the worker's PIA. */
export const SS_WIDOW_LIMIT_PIA_SHARE = 0.825;

/**
 * Excess spousal benefit under deemed filing, paid on top of the spouse's own benefit.
 * The excess is 50% of the worker's PIA minus the spouse's own PIA (or own benefit, when delayed
 * credits make it larger), reduced for the spouse's age when the spousal benefit becomes payable,
 * which is the later of the spouse's own claim and the worker's filing.
 */
export function calculateExcessSpousalBenefit(
  primaryPIA: number,
  spousePIA: number,
  spouseClaimingAge: number,
  spouseAgeAtEntitlement: number
): number {
  if (primaryPIA <= 0) return 0;

  const spouseOwnBenefit = calculateSSBenefit(Math.max(0, spousePIA), spouseClaimingAge);
  const excessAtFRA = primaryPIA * SS_SPOUSAL_PIA_SHARE - Math.max(spousePIA, spouseOwnBenefit, 0);
  if (excessAtFRA <= 0) return 0;

  const entitlementAge = Math.max(SS_SPOUSAL_EARLIEST_AGE, spouseAgeAtEntitlement);
  const monthsBefore = Math.max(0, Math.round((SS_FULL_RETIREMENT_AGE - entitlementAge) * 12));
  const firstTierMonths = Math.min(monthsBefore, SS_EARLY_REDUCTION_FIRST_TIER_MONTHS);
  const secondTierMonths = monthsBefore - firstTierMonths;
  const reduction =
    firstTierMonths * SS_SPOUSAL_REDUCTION_PER_MONTH_FIRST_TIER +
    secondTierMonths * SS_SPOUSAL_REDUCTION_PER_MONTH_SECOND_TIER;
  return excessAtFRA * (1 - reduction);
}

/**
 * Aged widow(er) benefit on the deceased worker's record.
 * The worker's PIA (plus any delayed credits) is reduced for the survivor's age when the survivor
 * benefit starts: 71.5% at 60, rising linearly to 100% at FRA. When the worker claimed early, the
 * result is capped at the larger of the worker's actual benefit or 82.5% of the worker's PIA.
 * If the worker died before claiming, no early-claiming RIB-LIM cap applies and delayed credits
 * only accrue up to the worker's age at death.
 */
export function calculateSurvivorBenefit(
  decedentPIA: number,
  decedentClaimingAge: number,
  survivorAgeAtEntitlement: number,
  decedentDeathAge?: number
): number {
  if (decedentPIA <= 0) return 0;

  const diedBeforeClaiming = decedentDeathAge !== undefined && decedentDeathAge < decedentClaimingAge;
  const effectiveDecedentClaimAge = diedBeforeClaiming
    ? Math.max(SS_FULL_RETIREMENT_AGE, decedentDeathAge)
    : decedentClaimingAge;

  const decedentBenefit = calculateSSBenefit(decedentPIA, effectiveDecedentClaimAge);
  const fullSurvivorBenefit = Math.max(decedentPIA, decedentBenefit);

  const entitlementAge = Math.min(SS_FULL_RETIREMENT_AGE, Math.max(SS_SURVIVOR_EARLIEST_AGE, survivorAgeAtEntitlement));
  const ageProgress = (entitlementAge - SS_SURVIVOR_EARLIEST_AGE) / (SS_FULL_RETIREMENT_AGE - SS_SURVIVOR_EARLIEST_AGE);
  const ageFactor = SS_SURVIVOR_EARLIEST_AGE_FACTOR + (1 - SS_SURVIVOR_EARLIEST_AGE_FACTOR) * ageProgress;
  const ageReducedBenefit = fullSurvivorBenefit * ageFactor;

  if (!diedBeforeClaiming && decedentBenefit < decedentPIA) {
    const widowLimit = Math.max(decedentBenefit, decedentPIA * SS_WIDOW_LIMIT_PIA_SHARE);
    return Math.min(ageReducedBenefit, widowLimit);
  }
  return ageReducedBenefit;
}

// Calculate Social Security Taxability based on Provisional Income
export function calculateTaxableSS(
  totalSS: number,
  otherAGI: number,
  isSingle: boolean
): number {
  if (totalSS <= 0) return 0;

  const provisionalIncome = otherAGI + totalSS * STATUTORY_SS_PROVISIONAL_INCOME_BENEFIT_SHARE;
  const { baseAmount, additionalAmount } = getSocialSecurityTaxabilityBases(isSingle);
  const firstTierWidth = additionalAmount - baseAmount;
  const firstTierShare = STATUTORY_SS_FIRST_TIER_TAXABLE_PORTION;

  let taxableSS = 0;
  if (provisionalIncome <= baseAmount) {
    taxableSS = 0;
  } else if (provisionalIncome <= additionalAmount) {
    taxableSS = Math.min(firstTierShare * totalSS, firstTierShare * (provisionalIncome - baseAmount));
  } else {
    const firstTierTaxable = Math.min(firstTierShare * firstTierWidth, firstTierShare * Math.min(totalSS, firstTierWidth));
    taxableSS = Math.min(
      STATUTORY_MAX_TAXABLE_SS_PORTION * totalSS,
      firstTierTaxable + STATUTORY_MAX_TAXABLE_SS_PORTION * (provisionalIncome - additionalAmount)
    );
  }
  return Math.max(0, taxableSS);
}

/** Provisional income levels where Social Security starts to be taxable, and where up to 85% becomes taxable. */
export function getSocialSecurityTaxabilityBases(isSingle: boolean): { baseAmount: number; additionalAmount: number } {
  return isSingle
    ? { baseAmount: STATUTORY_SS_BASE_AMOUNT_SINGLE, additionalAmount: STATUTORY_SS_ADDITIONAL_AMOUNT_SINGLE }
    : { baseAmount: STATUTORY_SS_BASE_AMOUNT_MFJ, additionalAmount: STATUTORY_SS_ADDITIONAL_AMOUNT_MFJ };
}

/**
 * Solves for the exact Roth conversion amount needed to reach target AGI (or MAGI),
 * accurately accounting for the progressive 0% / 50% / 85% Social Security provisional income taxability.
 */
export function solveRothConversionForTargetAGI(
  targetAGI: number,
  baselineOrdinary: number,
  baselineCapitalGains: number,
  totalSS: number,
  isSingle: boolean
): number {
  const baseOtherAGI = baselineOrdinary + baselineCapitalGains;
  const baseTaxableSS = calculateTaxableSS(totalSS, baseOtherAGI, isSingle);
  const baseAGI = baselineOrdinary + baseTaxableSS + baselineCapitalGains;

  if (baseAGI >= targetAGI) {
    return 0;
  }

  let low = 0;
  let high = Math.max(0, targetAGI - baseAGI);
  let bestConv = 0;

  // 30 bisection iterations provide sub-cent accuracy
  for (let iter = 0; iter < 30; iter++) {
    const mid = (low + high) / 2;
    const testOtherAGI = baseOtherAGI + mid;
    const testTaxableSS = calculateTaxableSS(totalSS, testOtherAGI, isSingle);
    const testAGI = baselineOrdinary + mid + testTaxableSS + baselineCapitalGains;

    if (testAGI <= targetAGI) {
      bestConv = mid;
      low = mid;
    } else {
      high = mid;
    }
  }

  return Math.round(bestConv * 100) / 100;
}

// Helper to compute Federal Income Tax
export function calculateFedTax(
  taxableIncome: number,
  isSingle: boolean,
  federal: FederalIndexing
): number {
  if (taxableIncome <= 0) return 0;
  
  const brackets = isSingle ? federal.rules.brackets.single : federal.rules.brackets.mfj;
  let tax = 0;
  let previousLimit = 0;
  
  for (let i = 0; i < brackets.length; i++) {
    const bracket = brackets[i];
    const inflatedLimit = bracket.limit === Infinity ? Infinity : bracket.limit * federal.indexFactor;
    
    if (taxableIncome > inflatedLimit) {
      tax += (inflatedLimit - previousLimit) * bracket.rate;
      previousLimit = inflatedLimit;
    } else {
      tax += (taxableIncome - previousLimit) * bracket.rate;
      break;
    }
  }
  
  return tax;
}

// Helper to compute Federal Income Tax separating ordinary income and capital gains
export function calculateFedTaxWithLTCG(
  taxableOrdinaryIncome: number,
  taxableCapitalGains: number,
  isSingle: boolean,
  federal: FederalIndexing
): { ordinaryTax: number; ltcgTax: number; totalTax: number } {
  const ordinaryTax = calculateFedTax(taxableOrdinaryIncome, isSingle, federal);

  if (taxableCapitalGains <= 0) {
    return {
      ordinaryTax,
      ltcgTax: 0,
      totalTax: ordinaryTax,
    };
  }

  const ltcgBrackets = isSingle ? federal.rules.ltcgBrackets.single : federal.rules.ltcgBrackets.mfj;
  const [, midBracket, topBracket] = ltcgBrackets;

  const limit0 = ltcgBrackets[0].limit * federal.indexFactor;
  const limit15 = midBracket.limit * federal.indexFactor;

  const totalTaxable = taxableOrdinaryIncome + taxableCapitalGains;

  const ltcg15Start = Math.max(taxableOrdinaryIncome, limit0);
  const ltcg15End = Math.min(totalTaxable, limit15);
  const ltcg15 = Math.max(0, ltcg15End - ltcg15Start);

  const ltcg20Start = Math.max(taxableOrdinaryIncome, limit15);
  const ltcg20 = Math.max(0, totalTaxable - ltcg20Start);

  const ltcgTax = (ltcg15 * midBracket.rate) + (ltcg20 * topBracket.rate);
  
  return {
    ordinaryTax,
    ltcgTax,
    totalTax: ordinaryTax + ltcgTax,
  };
}

export function getRMDStartAge(birthYear: number): number {
  if (birthYear < 1951) return 72;
  if (birthYear <= 1959) return 73;
  return 75;
}

// Helper to compute state and local income tax (delegates to the universal state tax registry)
export function calculateStateTax(
  stateCode: string,
  fedAGI: number,
  taxableSS: number,
  isSingle: boolean,
  cpiFactor: number = 1,
  pensionExclusion: number = 0,
  effectiveLocalRate?: number
): number {
  return calculateStateAndLocalTax(
    stateCode,
    {
      fedAGI,
      taxableSS,
      isSingle,
      cpiFactor,
      pensionExclusion,
    },
    effectiveLocalRate
  ).totalTax;
}

/**
 * Applies the 3-Bucket Liquidity Constraint to a candidate Roth conversion:
 * Bucket 1 Cash Reserve is prioritized to protect 2 years of living expenses
 * (targetRunwayMonths, default 24).
 * The conversion is constrained so that the incremental taxes generated do not
 * reduce total taxable liquidity below this 2-year living expense reserve floor.
 */
export function applyBucketLiquidityConstraintToConversion(
  targetConversion: number,
  totalTaxableAssets: number,
  reserveFloor: number,
  baselineOrdinary: number,
  capitalGains: number,
  totalSS: number,
  isSingle: boolean,
  cpiFactor: number,
  deductionContext: { year: number; agedFilerCount: number; propertyTax: number; federal: FederalIndexing },
  nonQcdTithe: number,
  activeState: string,
  pensionExclusion: number = 0,
  effectiveLocalRate?: number
): number {
  if (targetConversion <= 0) return 0;

  // Available capacity in taxable accounts above the living expense reserve floor
  const taxCapacity = Math.max(0, totalTaxableAssets - reserveFloor);
  if (taxCapacity <= 0) return 0;

  const computeTax = (conv: number): number => {
    const ordinary = baselineOrdinary + conv;
    const otherAGI = ordinary + capitalGains;
    const taxableSS = calculateTaxableSS(totalSS, otherAGI, isSingle);
    const fedAGI = ordinary + taxableSS + capitalGains;

    const stateTaxResult = calculateStateAndLocalTax(
      activeState,
      {
        fedAGI,
        taxableSS,
        isSingle,
        cpiFactor,
        taxYear: deductionContext.year,
        agedFilerCount: deductionContext.agedFilerCount,
        pensionExclusion,
        ordinaryIncome: ordinary,
        capitalGains,
        retirementDistributions: conv,
      },
      effectiveLocalRate
    );
    const stateTax = stateTaxResult.totalTax;

    const { totalDeduction: stdDeduction } = calculateFederalDeduction({
      year: deductionContext.year,
      isSingle,
      federal: deductionContext.federal,
      agedFilerCount: deductionContext.agedFilerCount,
      fedAGI,
      stateIncomeTax: stateTax,
      propertyTax: deductionContext.propertyTax,
      nonQcdTithe,
    });

    const taxableOrdinary = Math.max(0, fedAGI - capitalGains - stdDeduction);
    const { totalTax: fedBaseTax } = calculateFedTaxWithLTCG(taxableOrdinary, capitalGains, isSingle, deductionContext.federal);

    const niitThreshold = isSingle ? STATUTORY_NIIT_THRESHOLD_SINGLE : STATUTORY_NIIT_THRESHOLD_MFJ;
    const excessMAGI = Math.max(0, fedAGI - niitThreshold);
    const niitTax = Math.min(capitalGains, excessMAGI) * STATUTORY_NIIT_RATE;

    return fedBaseTax + niitTax + stateTax;
  };

  const baseTax = computeTax(0);
  const fullConversionTax = computeTax(targetConversion);
  const incrementalTax = fullConversionTax - baseTax;

  // If the incremental tax generated by the conversion fits within taxCapacity,
  // the 2-year reserve is fully preserved.
  if (incrementalTax <= taxCapacity) {
    return targetConversion;
  }

  // Otherwise, solve for the maximum conversion whose incremental tax <= taxCapacity
  let low = 0;
  let high = targetConversion;
  let safeConversion = 0;

  for (let iter = 0; iter < 20; iter++) {
    const mid = (low + high) / 2;
    const taxAtMid = computeTax(mid);
    const incTaxAtMid = taxAtMid - baseTax;

    if (incTaxAtMid <= taxCapacity) {
      safeConversion = mid;
      low = mid;
    } else {
      high = mid;
    }
  }

  return Math.round(safeConversion * 100) / 100;
}

export function parseBirthYearAndMonth(dateStr: string | undefined, defaultYear: number): { year: number; month: number } {
  if (!dateStr) return { year: defaultYear, month: 0 };
  const parts = dateStr.split('-');
  if (parts.length < 2) return { year: defaultYear, month: 0 };
  const year = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10) - 1; // 0-indexed (Jan = 0, Dec = 11)
  return { year: isNaN(year) ? defaultYear : year, month: isNaN(month) ? 0 : month };
}

// Full multi-decade simulation runner
/**
 * Last calendar year the simulation runs: the year before the last survivor's longevity year (the
 * later of the two spouses' longevity years, or only yours for a single filer), because each person
 * is removed in their longevity year. Never earlier than the simulation start year.
 */
export function getSimulationEndYear(inputs: AppStateInputs): number {
  const { year: yourBirthYear } = parseBirthYearAndMonth(inputs.you.birthDate, DEFAULT_YOUR_BIRTH_YEAR);
  const { year: wifeBirthYear } = parseBirthYearAndMonth(inputs.wife.birthDate, DEFAULT_WIFE_BIRTH_YEAR);
  const yourDeathYear = yourBirthYear + (inputs.you.longevityAge ?? DEFAULT_YOUR_LONGEVITY_AGE);
  const wifeDeathYear = inputs.isSingleFiler ? 0 : (wifeBirthYear + (inputs.wife.longevityAge ?? DEFAULT_WIFE_LONGEVITY_AGE));
  // Each spouse is removed in their longevity year, so the last simulated year is the one before the last death
  const lastDeathYear = inputs.isSingleFiler ? yourDeathYear : Math.max(yourDeathYear, wifeDeathYear);
  return Math.max(getSimulationStartYear(inputs), lastDeathYear - 1);
}

/** Number of annual steps in the simulation, from the start year through the last survivor's longevity year. */
export function getSimulationHorizonYears(inputs: AppStateInputs): number {
  return getSimulationEndYear(inputs) - getSimulationStartYear(inputs) + 1;
}

export function runRetirementSimulation(
  inputs: AppStateInputs,
  activeSequence?: LockedReturnSequence | null
): SimulationResultRow[] {
  if (!inputs.isConfigured) {
    return []; // Bypass calculations if not configured
  }

  const ledger: SimulationResultRow[] = [];
  
  // Initial portfolio balances
  let yourPreTax = inputs.portfolio.yourPreTaxIRA || 0;
  let yourRoth = inputs.portfolio.yourRothIRA || 0;
  let yourTaxable = inputs.portfolio.yourTaxableBrokerage || 0;
  let yourBasis = inputs.portfolio.yourTaxableBasis || 0;
  let yourCash = inputs.portfolio.yourCash || 0;
  
  let wifePreTax = inputs.isSingleFiler ? 0 : (inputs.portfolio.wifePreTaxIRA || 0);
  let wifeRoth = inputs.isSingleFiler ? 0 : (inputs.portfolio.wifeRothIRA || 0);
  let wifeTaxable = inputs.isSingleFiler ? 0 : (inputs.portfolio.wifeTaxableBrokerage || 0);
  let wifeBasis = inputs.isSingleFiler ? 0 : (inputs.portfolio.wifeTaxableBasis || 0);
  let wifeCash = inputs.isSingleFiler ? 0 : (inputs.portfolio.wifeCash || 0);
  
  const taxableDividendYield = inputs.portfolio.taxableDividendYield !== undefined && inputs.portfolio.taxableDividendYield !== null ? inputs.portfolio.taxableDividendYield : 0.02;
  const taxableNonQualifiedPortion = inputs.portfolio.taxableNonQualifiedPortion !== undefined && inputs.portfolio.taxableNonQualifiedPortion !== null ? inputs.portfolio.taxableNonQualifiedPortion : 0.30;
  
  // Actuarial death year definition for survivor mode:
  const { year: yourBirthYear, month: yourBirthMonth } = parseBirthYearAndMonth(inputs.you.birthDate, DEFAULT_YOUR_BIRTH_YEAR);
  const { year: wifeBirthYear, month: wifeBirthMonth } = parseBirthYearAndMonth(inputs.wife.birthDate, DEFAULT_WIFE_BIRTH_YEAR);
  const DEATH_YEAR = yourBirthYear + (inputs.you.longevityAge ?? DEFAULT_YOUR_LONGEVITY_AGE);
  const WIFE_DEATH_YEAR = inputs.isSingleFiler ? 0 : (wifeBirthYear + (inputs.wife.longevityAge ?? DEFAULT_WIFE_LONGEVITY_AGE));

  const simStartYear = getSimulationStartYear(inputs);
  const startYear = inputs.rothConversionStartYear !== undefined ? inputs.rothConversionStartYear : (simStartYear + 1);
  const endYear = inputs.rothConversionEndYear !== undefined ? inputs.rothConversionEndYear : (simStartYear + 8);

  // The simulation runs until the last survivor passes away
  const endSimulationYear = getSimulationEndYear(inputs);

  // Check if a stochastic sequence of returns is active
  const activeSeq = activeSequence;

  let cpiFactor = 1.0;
  // CPI index in the first year a flat Roth conversion runs; later amounts grow with the simulated CPI path
  let flatConversionBaseCpiFactor: number | null = null;
  let healthcareFactor = 1.0;
  let priorMonthlyTithe = 0;
  let isTitheInitialized = false;
  let titheReserveBank = 0;

  // Prior-year tax-funding income carried into the next tax year. When the year-end tax settlement is
  // paid by selling brokerage or drawing from a pre-tax IRA, that sale/draw is itself taxable. The
  // settlement is a next-year (April) event, so the income is recognized on the following year's return.
  // Signed: a negative value is a net loss realized while funding last year's tax settlement
  let carriedTaxFundingGains = 0;
  // Net capital losses not yet used against gains or the annual ordinary-income offset
  let capitalLossCarryforward = 0;
  let carriedYourTaxFundingDraw = 0;
  let carriedWifeTaxFundingDraw = 0;

  // The bear-market drawdown rule keys on the most recent return the planner could actually observe:
  // last year's equity return. Using the current year's return would be look-ahead, because in January
  // nobody knows the year will end negative. Seeded from a recorded actual for the year before the
  // simulation starts when one exists; otherwise the first year has no observable loss behind it.
  const preStartActualRec = inputs.actualTracking?.[simStartYear - 1];
  let priorYearEquityRate: number | null =
    preStartActualRec?.equityReturnRate !== undefined && preStartActualRec?.equityReturnRate !== null
      ? preStartActualRec.equityReturnRate
      : null;

  // Let's run year-by-year from simStartYear to endSimulationYear
  for (let year = simStartYear; year <= endSimulationYear; year++) {
    const yearsElapsed = year - simStartYear;
    const actualRec = inputs.actualTracking?.[year];
    const hasLaterActual = Object.keys(inputs.actualTracking || {}).some(
      (y) => Number(y) > year && Boolean(inputs.actualTracking?.[Number(y)])
    );
    const isBridged = !actualRec && hasLaterActual;
    
    // Accumulate inflation index (CPI) dynamically based on co-sampled rates if available or actuals
    let annualInflation = inputs.growthAssumptions.cpiInflationRate;
    if (yearsElapsed > 0) {
      const prevYear = year - 1;
      const prevActualRec = inputs.actualTracking?.[prevYear];
      if (prevActualRec?.cpiInflationRate !== undefined && prevActualRec?.cpiInflationRate !== null) {
        annualInflation = prevActualRec.cpiInflationRate;
      } else if (activeSeq && activeSeq.inflationRates) {
        const prevYearElapsed = yearsElapsed - 1;
        if (activeSeq.inflationRates[prevYearElapsed] !== undefined) {
          annualInflation = activeSeq.inflationRates[prevYearElapsed];
        }
      }
      cpiFactor *= (1 + annualInflation);

      let annualHcInflation = inputs.growthAssumptions.healthcareInflationRate;
      if (prevActualRec?.healthcareInflationRate !== undefined && prevActualRec?.healthcareInflationRate !== null) {
        annualHcInflation = prevActualRec.healthcareInflationRate;
      }
      healthcareFactor *= (1 + annualHcInflation);
    }

    // Federal rules for this tax year, with their dollar limits indexed to this year's dollars
    const federal = getFederalIndexing(year, cpiFactor, simStartYear, inputs.growthAssumptions.cpiInflationRate);
    // Employers withhold the Additional Medicare Tax per employee above the single-filer threshold, not indexed
    const additionalMedicareWithholdingThreshold = federal.rules.payroll.additionalMedicareThreshold.single;
    
    // Growth rates by account type (Equities vs Fixed Income allocation)
    let equityRate = inputs.growthAssumptions.equityReturnRate;
    let bondRate = inputs.growthAssumptions.fixedIncomeReturnRate;
    
    if (actualRec?.equityReturnRate !== undefined && actualRec?.equityReturnRate !== null) {
      equityRate = actualRec.equityReturnRate;
    } else if (activeSeq) {
      equityRate = activeSeq.equityReturns[yearsElapsed] !== undefined ? activeSeq.equityReturns[yearsElapsed] : equityRate;
    }

    if (actualRec?.fixedIncomeReturnRate !== undefined && actualRec?.fixedIncomeReturnRate !== null) {
      bondRate = actualRec.fixedIncomeReturnRate;
    } else if (activeSeq) {
      bondRate = activeSeq.fixedIncomeReturns[yearsElapsed] !== undefined ? activeSeq.fixedIncomeReturns[yearsElapsed] : bondRate;
    }

    // Bear-market regime for this year's drawdown decisions, based on last year's observed equity return
    const isBearMarket = priorYearEquityRate !== null && priorYearEquityRate < 0;

    const preTaxEquityPortion = inputs.growthAssumptions.preTaxEquityPortion ?? 0.50;
    const taxableEquityPortion = inputs.growthAssumptions.taxableEquityPortion ?? 0.60;
    const rothEquityPortion = inputs.growthAssumptions.rothEquityPortion ?? 1.00;

    const taxableGrowthRate = taxableEquityPortion * equityRate + (1 - taxableEquityPortion) * bondRate;
    const preTaxGrowthRate = preTaxEquityPortion * equityRate + (1 - preTaxEquityPortion) * bondRate;
    const rothGrowthRate = rothEquityPortion * equityRate + (1 - rothEquityPortion) * bondRate;

    // Monthly Rates
    const monthlyTaxableRate = Math.pow(1 + taxableGrowthRate, 1 / 12) - 1;
    const monthlyPreTaxRate = Math.pow(1 + preTaxGrowthRate, 1 / 12) - 1;
    const monthlyRothRate = Math.pow(1 + rothGrowthRate, 1 / 12) - 1;
    const cashRate = inputs.growthAssumptions.cashYieldRate ?? inputs.growthAssumptions.fixedIncomeReturnRate;
    const monthlyCashRate = Math.pow(1 + cashRate, 1 / 12) - 1;

    // State determination
    const {
      state: activeState,
      county: activeCounty,
      effectiveLocalRate,
    } = resolveActiveJurisdiction(inputs.jurisdiction, year);


    // Survivor behavior follows from the longevity ages: each spouse is removed at their own death year
    const youDeceased = year >= DEATH_YEAR;
    const wifeDeceased = inputs.isSingleFiler || year >= WIFE_DEATH_YEAR;
    const firstDeathYear = Math.min(DEATH_YEAR, WIFE_DEATH_YEAR);
    const isSingle = inputs.isSingleFiler || year > firstDeathYear;

    if (youDeceased && wifeDeceased) {
      break;
    }

    // Once a spouse dies, the decedent's pre-tax balance is merged into the survivor's, so only the survivor's balance is convertible
    const isSoleSurvivorWife = youDeceased && !wifeDeceased;
    const isSoleSurvivorYou = wifeDeceased && !youDeceased;

    // Spousal transition on primary death
    if (youDeceased && year === DEATH_YEAR && !inputs.isSingleFiler && !wifeDeceased) {
      wifePreTax += yourPreTax;
      yourPreTax = 0;
      wifeRoth += yourRoth;
      yourRoth = 0;

      // IRC 1014: the decedent's account is stepped up to market value; the survivor's own basis is unchanged
      wifeBasis += yourTaxable;
      wifeTaxable += yourTaxable;
      yourTaxable = 0;
      yourBasis = 0;

      wifeCash += yourCash;
      yourCash = 0;
    }

    // Spousal transition on spouse death
    if (wifeDeceased && year === WIFE_DEATH_YEAR && !inputs.isSingleFiler && !youDeceased) {
      yourPreTax += wifePreTax;
      wifePreTax = 0;
      yourRoth += wifeRoth;
      wifeRoth = 0;

      // IRC 1014: the decedent's account is stepped up to market value; the survivor's own basis is unchanged
      yourBasis += wifeTaxable;
      yourTaxable += wifeTaxable;
      wifeTaxable = 0;
      wifeBasis = 0;

      yourCash += wifeCash;
      wifeCash = 0;
    }

    // Standard spouse ages for year
    const yourAge = year - yourBirthYear;
    const wifeAge = year - wifeBirthYear;
    const youRetireAge = inputs.you.plannedRetirementAge ?? 67;
    const wifeRetireAge = inputs.isSingleFiler ? 0 : (inputs.wife.plannedRetirementAge ?? 67);

    // Event month indexes relative to 2026 start
    // If plannedRetirementMonth is set (1-12), use it as the within-year month offset (0-indexed).
    // Otherwise fall back to birth month, which preserves the existing behavior.
    const youRetireMonth = (inputs.you.plannedRetirementMonth != null)
      ? inputs.you.plannedRetirementMonth - 1
      : yourBirthMonth;
    const wifeRetireMonth = (!inputs.isSingleFiler && inputs.wife.plannedRetirementMonth != null)
      ? inputs.wife.plannedRetirementMonth - 1
      : wifeBirthMonth;

    const yourRetireMonthIdx = (yourBirthYear + youRetireAge - simStartYear) * 12 + youRetireMonth;
    const wifeRetireMonthIdx = (wifeBirthYear + wifeRetireAge - simStartYear) * 12 + wifeRetireMonth;
    const yourSSClaimMonthIdx = inputs.you.targetSSClaimingAge
      ? (yourBirthYear + inputs.you.targetSSClaimingAge - simStartYear) * 12 + yourBirthMonth
      : Infinity;
    const wifeSSClaimMonthIdx = (!inputs.isSingleFiler && inputs.wife.targetSSClaimingAge)
      ? (wifeBirthYear + inputs.wife.targetSSClaimingAge - simStartYear) * 12 + wifeBirthMonth
      : Infinity;

    let yourMedicareMonthIdx = (yourBirthYear + 65 - simStartYear) * 12 + yourBirthMonth;
    if (inputs.you.healthcare?.medicareStartMode === 'customDate' && inputs.you.healthcare?.medicareStartDate) {
      const parts = inputs.you.healthcare.medicareStartDate.split('-');
      const customYear = parseInt(parts[0], 10);
      const customMonth = parts.length > 1 ? parseInt(parts[1], 10) - 1 : 0;
      if (!isNaN(customYear)) {
        yourMedicareMonthIdx = (customYear - simStartYear) * 12 + (isNaN(customMonth) ? 0 : customMonth);
      }
    }

    let wifeMedicareMonthIdx = (wifeBirthYear + 65 - simStartYear) * 12 + wifeBirthMonth;
    if (inputs.wife.healthcare?.medicareStartMode === 'customDate' && inputs.wife.healthcare?.medicareStartDate) {
      const parts = inputs.wife.healthcare.medicareStartDate.split('-');
      const customYear = parseInt(parts[0], 10);
      const customMonth = parts.length > 1 ? parseInt(parts[1], 10) - 1 : 0;
      if (!isNaN(customYear)) {
        wifeMedicareMonthIdx = (customYear - simStartYear) * 12 + (isNaN(customMonth) ? 0 : customMonth);
      }
    }
    const yourBirthMonthIdx = (yourBirthYear - simStartYear) * 12 + yourBirthMonth;
    const wifeBirthMonthIdx = (wifeBirthYear - simStartYear) * 12 + wifeBirthMonth;
    const yourTargetSSAge = inputs.you.targetSSClaimingAge || SS_FULL_RETIREMENT_AGE;
    const wifeTargetSSAge = inputs.wife.targetSSClaimingAge || SS_FULL_RETIREMENT_AGE;
    const yourDeathAge = DEATH_YEAR - yourBirthYear;
    const wifeDeathAge = WIFE_DEATH_YEAR - wifeBirthYear;

    // The spousal excess becomes payable once both have filed
    const bothFiledMonthIdx = Math.max(wifeSSClaimMonthIdx, yourSSClaimMonthIdx);
    const yourAgeAtSpousalEntitlement = (bothFiledMonthIdx - yourBirthMonthIdx) / 12;
    const wifeAgeAtSpousalEntitlement = (bothFiledMonthIdx - wifeBirthMonthIdx) / 12;

    const yourRmdStartAge = getRMDStartAge(yourBirthYear);
    const wifeRmdStartAge = getRMDStartAge(wifeBirthYear);

    // Calculate baseline SS benefits (scaled by the configured trust-fund payment level for this year)
    const ssPaymentLevel = getSSPaymentLevel(inputs.ssReductions, year);
    const yourOwnMonthlyBase = calculateSSBenefit(inputs.you.estimatedPIA || 0, yourTargetSSAge);
    const wifeOwnMonthlyBase = calculateSSBenefit(inputs.wife.estimatedPIA || 0, wifeTargetSSAge);
    const yourSSAnnualBase = yourOwnMonthlyBase * 12 * cpiFactor * ssPaymentLevel;
    const wifeSSAnnualBase = wifeOwnMonthlyBase * 12 * cpiFactor * ssPaymentLevel;

    const yourExcessSpousalSSAnnual = (!inputs.isSingleFiler && Number.isFinite(yourAgeAtSpousalEntitlement))
      ? calculateExcessSpousalBenefit(
          inputs.wife.estimatedPIA || 0,
          inputs.you.estimatedPIA || 0,
          yourTargetSSAge,
          yourAgeAtSpousalEntitlement
        ) * 12 * cpiFactor * ssPaymentLevel
      : 0;
    const excessSpousalSSAnnual = (!inputs.isSingleFiler && Number.isFinite(wifeAgeAtSpousalEntitlement))
      ? calculateExcessSpousalBenefit(
          inputs.you.estimatedPIA || 0,
          inputs.wife.estimatedPIA || 0,
          wifeTargetSSAge,
          wifeAgeAtSpousalEntitlement
        ) * 12 * cpiFactor * ssPaymentLevel
      : 0;

    // Earliest month a survivor benefit can start is the later of the spouse's death and age 60.
    // If the survivor is already collecting their own benefit and it exceeds the early-reduced
    // survivor benefit at that month, they defer the survivor claim until survivor FRA (67).
    const yourEarliestSurvivorMonthIdx = Math.max(
      yourBirthMonthIdx + SS_SURVIVOR_EARLIEST_AGE * 12,
      (WIFE_DEATH_YEAR - simStartYear) * 12
    );
    const yourAgeAtEarliestSurvivor = (yourEarliestSurvivorMonthIdx - yourBirthMonthIdx) / 12;
    const yourEarlySurvivorMonthly = calculateSurvivorBenefit(
      inputs.wife.estimatedPIA || 0,
      wifeTargetSSAge,
      yourAgeAtEarliestSurvivor,
      wifeDeathAge
    );
    const deferYourSurvivorToFRA =
      yourEarliestSurvivorMonthIdx >= yourSSClaimMonthIdx &&
      yourOwnMonthlyBase > yourEarlySurvivorMonthly &&
      yourAgeAtEarliestSurvivor < SS_FULL_RETIREMENT_AGE;
    const yourSurvivorMonthIdx = deferYourSurvivorToFRA
      ? yourBirthMonthIdx + SS_FULL_RETIREMENT_AGE * 12
      : yourEarliestSurvivorMonthIdx;
    const yourAgeAtSurvivorEntitlement = (yourSurvivorMonthIdx - yourBirthMonthIdx) / 12;
    const yourSurvivorSSBenefit = calculateSurvivorBenefit(
      inputs.wife.estimatedPIA || 0,
      wifeTargetSSAge,
      yourAgeAtSurvivorEntitlement,
      wifeDeathAge
    ) * 12 * cpiFactor * ssPaymentLevel;

    const wifeEarliestSurvivorMonthIdx = Math.max(
      wifeBirthMonthIdx + SS_SURVIVOR_EARLIEST_AGE * 12,
      (DEATH_YEAR - simStartYear) * 12
    );
    const wifeAgeAtEarliestSurvivor = (wifeEarliestSurvivorMonthIdx - wifeBirthMonthIdx) / 12;
    const wifeEarlySurvivorMonthly = calculateSurvivorBenefit(
      inputs.you.estimatedPIA || 0,
      yourTargetSSAge,
      wifeAgeAtEarliestSurvivor,
      yourDeathAge
    );
    const deferWifeSurvivorToFRA =
      wifeEarliestSurvivorMonthIdx >= wifeSSClaimMonthIdx &&
      wifeOwnMonthlyBase > wifeEarlySurvivorMonthly &&
      wifeAgeAtEarliestSurvivor < SS_FULL_RETIREMENT_AGE;
    const wifeSurvivorMonthIdx = deferWifeSurvivorToFRA
      ? wifeBirthMonthIdx + SS_FULL_RETIREMENT_AGE * 12
      : wifeEarliestSurvivorMonthIdx;
    const wifeAgeAtSurvivorEntitlement = (wifeSurvivorMonthIdx - wifeBirthMonthIdx) / 12;
    const wifeSurvivorSSBenefit = calculateSurvivorBenefit(
      inputs.you.estimatedPIA || 0,
      yourTargetSSAge,
      wifeAgeAtSurvivorEntitlement,
      yourDeathAge
    ) * 12 * cpiFactor * ssPaymentLevel;

    // 2. RMDs calculations (based on start-of-year balances)
    let yourRMD = 0;
    let wifeRMD = 0;
    if (!youDeceased && yourAge >= yourRmdStartAge) {
      const factor = getIRSUniformLifetimeFactor(yourAge);
      if (factor > 0) yourRMD = yourPreTax / factor;
    }
    if (!wifeDeceased && wifeAge >= wifeRmdStartAge) {
      const factor = getIRSUniformLifetimeFactor(wifeAge);
      if (factor > 0) wifeRMD = wifePreTax / factor;
    }

    // Pre-Retirement 401(k) and Working Months Calculation
    let yourWorkingMonthsThisYear = 0;
    let wifeWorkingMonthsThisYear = 0;
    for (let m = 0; m < 12; m++) {
      const mIdx = (year - simStartYear) * 12 + m;
      if (!youDeceased && mIdx < yourRetireMonthIdx && ((inputs.you.activeSalary ?? 0) > 0)) yourWorkingMonthsThisYear++;
      if (!wifeDeceased && !inputs.isSingleFiler && mIdx < wifeRetireMonthIdx && ((inputs.wife.activeSalary ?? 0) > 0)) wifeWorkingMonthsThisYear++;
    }

    let annualYourGrossSalary = 0;
    let annualYour401k = 0;
    let annualYourFICA = 0;
    let monthlyYourGrossSalary = 0;
    let monthlyYour401k = 0;
    let monthlyYourFICA = 0;
    let monthlyYourNetSalary = 0;
    let taxableYourSalary = 0;
    let monthlyYourTaxWithholding = 0;

    if (!youDeceased && yourWorkingMonthsThisYear > 0 && inputs.you.activeSalary && inputs.you.activeSalary > 0) {
      const fullYearSalary = (inputs.you.activeSalary * cpiFactor);
      annualYourGrossSalary = fullYearSalary * (yourWorkingMonthsThisYear / 12);
      monthlyYourGrossSalary = fullYearSalary / 12;

      let your401kLimit = federal.rules.payroll.elective401kLimit * federal.indexFactor;
      if (yourAge >= 60 && yourAge <= 63) {
        your401kLimit += federal.rules.payroll.enhancedCatchUp401kLimit * federal.indexFactor;
      } else if (yourAge >= 50) {
        your401kLimit += federal.rules.payroll.catchUp401kLimit * federal.indexFactor;
      }

      annualYour401k = Math.min(annualYourGrossSalary, your401kLimit);
      monthlyYour401k = annualYour401k / yourWorkingMonthsThisYear;

      const ssTax = OASDI_EMPLOYEE_RATE * Math.min(annualYourGrossSalary, federal.rules.payroll.oasdiWageBase * federal.indexFactor);
      const medTax = MEDICARE_EMPLOYEE_RATE * annualYourGrossSalary;
      const addMedTax = (annualYourGrossSalary > additionalMedicareWithholdingThreshold) ? STATUTORY_ADDITIONAL_MEDICARE_RATE * (annualYourGrossSalary - additionalMedicareWithholdingThreshold) : 0;
      annualYourFICA = ssTax + medTax + addMedTax;
      monthlyYourFICA = annualYourFICA / yourWorkingMonthsThisYear;

      taxableYourSalary = Math.max(0, annualYourGrossSalary - annualYour401k);

      const estFedRate = taxableYourSalary > 100000 * cpiFactor ? 0.22 : 0.12;
      const activeProfile = getStateTaxProfile(activeState);
      const estStateRate = activeProfile?.hasIncomeTax ? (activeProfile.topRate + effectiveLocalRate) : (effectiveLocalRate > 0 ? effectiveLocalRate : 0);
      const annualEstTaxWithholding = taxableYourSalary * (estFedRate + estStateRate);
      monthlyYourTaxWithholding = annualEstTaxWithholding / yourWorkingMonthsThisYear;

      monthlyYourNetSalary = Math.max(0, monthlyYourGrossSalary - monthlyYour401k - monthlyYourFICA - monthlyYourTaxWithholding);
    }

    let annualWifeGrossSalary = 0;
    let annualWife401k = 0;
    let annualWifeFICA = 0;
    let monthlyWifeGrossSalary = 0;
    let monthlyWife401k = 0;
    let monthlyWifeFICA = 0;
    let monthlyWifeNetSalary = 0;
    let taxableWifeSalary = 0;
    let monthlyWifeTaxWithholding = 0;

    if (!wifeDeceased && !inputs.isSingleFiler && wifeWorkingMonthsThisYear > 0 && inputs.wife.activeSalary && inputs.wife.activeSalary > 0) {
      const fullYearSalary = (inputs.wife.activeSalary * cpiFactor);
      annualWifeGrossSalary = fullYearSalary * (wifeWorkingMonthsThisYear / 12);
      monthlyWifeGrossSalary = fullYearSalary / 12;

      let wife401kLimit = federal.rules.payroll.elective401kLimit * federal.indexFactor;
      if (wifeAge >= 60 && wifeAge <= 63) {
        wife401kLimit += federal.rules.payroll.enhancedCatchUp401kLimit * federal.indexFactor;
      } else if (wifeAge >= 50) {
        wife401kLimit += federal.rules.payroll.catchUp401kLimit * federal.indexFactor;
      }

      annualWife401k = Math.min(annualWifeGrossSalary, wife401kLimit);
      monthlyWife401k = annualWife401k / wifeWorkingMonthsThisYear;

      const ssTax = OASDI_EMPLOYEE_RATE * Math.min(annualWifeGrossSalary, federal.rules.payroll.oasdiWageBase * federal.indexFactor);
      const medTax = MEDICARE_EMPLOYEE_RATE * annualWifeGrossSalary;
      const addMedTax = (annualWifeGrossSalary > additionalMedicareWithholdingThreshold) ? STATUTORY_ADDITIONAL_MEDICARE_RATE * (annualWifeGrossSalary - additionalMedicareWithholdingThreshold) : 0;
      annualWifeFICA = ssTax + medTax + addMedTax;
      monthlyWifeFICA = annualWifeFICA / wifeWorkingMonthsThisYear;

      taxableWifeSalary = Math.max(0, annualWifeGrossSalary - annualWife401k);

      const estFedRate = taxableWifeSalary > 100000 * cpiFactor ? 0.22 : 0.12;
      const wifeActiveProfile = getStateTaxProfile(activeState);
      const estStateRate = wifeActiveProfile?.hasIncomeTax ? (wifeActiveProfile.topRate + effectiveLocalRate) : (effectiveLocalRate > 0 ? effectiveLocalRate : 0);
      const annualEstTaxWithholding = taxableWifeSalary * (estFedRate + estStateRate);
      monthlyWifeTaxWithholding = annualEstTaxWithholding / wifeWorkingMonthsThisYear;

      monthlyWifeNetSalary = Math.max(0, monthlyWifeGrossSalary - monthlyWife401k - monthlyWifeFICA - monthlyWifeTaxWithholding);
    }

    const annualTotal401k = annualYour401k + annualWife401k;
    const annualTotalFICA = annualYourFICA + annualWifeFICA;
    const annualTotalTaxWithholding = (monthlyYourTaxWithholding * yourWorkingMonthsThisYear) + (monthlyWifeTaxWithholding * wifeWorkingMonthsThisYear);

    // Define healthcare parameters once per year
    let yourPreMedicareAnnual = 0;
    let yourPreMedicareOOP = 0;
    let yourMedicarePremiums = 0;
    let yourMedicareOOP = 0;
    // Published CMS premium for this year, or the latest published one grown by healthcare inflation
    const medicareBase = getMedicareStandardAmounts(year, inputs.growthAssumptions.healthcareInflationRate);
    if (inputs.you.healthcare) {
      const hcRecord = inputs.you.healthcare as unknown as Record<string, StateHealthcareConfig | undefined>;
      const stateHc = hcRecord[activeState]
        || (activeState === inputs.jurisdiction.currentState ? hcRecord[inputs.jurisdiction.currentState] : undefined)
        || (activeState === inputs.jurisdiction.targetState ? hcRecord[inputs.jurisdiction.targetState] : undefined);
      const itemizedPre65 = ((stateHc?.pre65MedicalPremium ?? 0) + (stateHc?.pre65DentalPremium ?? 0) + (stateHc?.pre65VisionPremium ?? 0));
      yourPreMedicareAnnual = (itemizedPre65 > 0 ? itemizedPre65 : (inputs.you.preMedicareMonthlyPremium ?? 0)) * 12 * healthcareFactor;
      yourPreMedicareOOP = ((stateHc?.pre65MedicalOOP ?? 0) + (stateHc?.pre65DentalOOP ?? 0) + (stateHc?.pre65VisionOOP ?? 0)) * healthcareFactor;
      
      const customB = inputs.you.healthcare.medicarePartBPremium;
      const partB_current = (customB !== null && customB !== undefined) ? customB * healthcareFactor : medicareBase.partB;
      const customD = stateHc?.medicarePartDPremium;
      const partD_current = (customD !== null && customD !== undefined) ? customD * healthcareFactor : medicareBase.partD;
      const suppPrem = (stateHc?.supplementPremium ?? 0) * 12 * healthcareFactor;
      const dentalPrem = (stateHc?.post65DentalPremium ?? 0) * 12 * healthcareFactor;
      const visionPrem = (stateHc?.post65VisionPremium ?? 0) * 12 * healthcareFactor;
      yourMedicarePremiums = (partB_current + partD_current) * 12 + suppPrem + dentalPrem + visionPrem;
      yourMedicareOOP = ((stateHc?.medicarePartDDeductibleCopays ?? 0) + (stateHc?.supplementOOP ?? 0) + (stateHc?.post65HearingCare ?? 0) + (stateHc?.post65DentalOOP ?? 0) + (stateHc?.post65VisionOOP ?? 0)) * healthcareFactor;
    } else {
      yourPreMedicareAnnual = (inputs.you.preMedicareMonthlyPremium ?? 0) * 12 * healthcareFactor;
      yourMedicarePremiums = (medicareBase.partB + medicareBase.partD) * 12;
    }

    let wifePreMedicareAnnual = 0;
    let wifePreMedicareOOP = 0;
    let wifeMedicarePremiums = 0;
    let wifeMedicareOOP = 0;
    if (!wifeDeceased) {
      if (inputs.wife.healthcare) {
        const wifeHcRecord = inputs.wife.healthcare as unknown as Record<string, StateHealthcareConfig | undefined>;
        const stateHc = wifeHcRecord[activeState]
          || (activeState === inputs.jurisdiction.currentState ? wifeHcRecord[inputs.jurisdiction.currentState] : undefined)
          || (activeState === inputs.jurisdiction.targetState ? wifeHcRecord[inputs.jurisdiction.targetState] : undefined);
        const itemizedPre65 = ((stateHc?.pre65MedicalPremium ?? 0) + (stateHc?.pre65DentalPremium ?? 0) + (stateHc?.pre65VisionPremium ?? 0));
        wifePreMedicareAnnual = (itemizedPre65 > 0 ? itemizedPre65 : (inputs.wife.preMedicareMonthlyPremium ?? 0)) * 12 * healthcareFactor;
        wifePreMedicareOOP = ((stateHc?.pre65MedicalOOP ?? 0) + (stateHc?.pre65DentalOOP ?? 0) + (stateHc?.pre65VisionOOP ?? 0)) * healthcareFactor;
        
        const customB = inputs.wife.healthcare.medicarePartBPremium;
        const partB_current = (customB !== null && customB !== undefined) ? customB * healthcareFactor : medicareBase.partB;
        const customD = stateHc?.medicarePartDPremium;
        const partD_current = (customD !== null && customD !== undefined) ? customD * healthcareFactor : medicareBase.partD;
        const suppPrem = (stateHc?.supplementPremium ?? 0) * 12 * healthcareFactor;
        const dentalPrem = (stateHc?.post65DentalPremium ?? 0) * 12 * healthcareFactor;
        const visionPrem = (stateHc?.post65VisionPremium ?? 0) * 12 * healthcareFactor;
        wifeMedicarePremiums = (partB_current + partD_current) * 12 + suppPrem + dentalPrem + visionPrem;
        wifeMedicareOOP = ((stateHc?.medicarePartDDeductibleCopays ?? 0) + (stateHc?.supplementOOP ?? 0) + (stateHc?.post65HearingCare ?? 0) + (stateHc?.post65DentalOOP ?? 0) + (stateHc?.post65VisionOOP ?? 0)) * healthcareFactor;
      } else {
        wifePreMedicareAnnual = (inputs.wife.preMedicareMonthlyPremium ?? 0) * 12 * healthcareFactor;
        wifeMedicarePremiums = (medicareBase.partB + medicareBase.partD) * 12;
      }
    }

    // Modeled premiums before any realized overrides, so planned spending shares the scope of actual spending
    const plannedYourPreMedicareAnnual = yourPreMedicareAnnual;
    const plannedWifePreMedicareAnnual = wifePreMedicareAnnual;
    const plannedYourMedicarePremiums = yourMedicarePremiums;
    const plannedWifeMedicarePremiums = wifeMedicarePremiums;

    if (actualRec?.preMedicareHealthcareCost !== undefined && actualRec?.preMedicareHealthcareCost !== null) {
      yourPreMedicareAnnual = actualRec.preMedicareHealthcareCost;
      wifePreMedicareAnnual = 0;
    }
    if (actualRec?.medicareBasePremiums !== undefined && actualRec?.medicareBasePremiums !== null) {
      yourMedicarePremiums = actualRec.medicareBasePremiums;
      wifeMedicarePremiums = 0;
    }

    const decMonthIdx = (year - simStartYear) * 12 + 11;
    const isYouWorkingDec = !youDeceased && (decMonthIdx < yourRetireMonthIdx) && ((inputs.you.activeSalary ?? 0) > 0);
    const isWifeWorkingDec = !wifeDeceased && !inputs.isSingleFiler && (decMonthIdx < wifeRetireMonthIdx) && ((inputs.wife.activeSalary ?? 0) > 0);

    const startYearMonthIdx = (year - simStartYear) * 12;

    // Determine planned annual healthcare OOP maximum allowance for this year
    let yourPlannedAnnualOOP = 0;
    for (let m = 0; m < 12; m++) {
      const mIdx = startYearMonthIdx + m;
      const isWorking = !youDeceased && (mIdx < yourRetireMonthIdx) && ((inputs.you.activeSalary ?? 0) > 0);
      const isSpouseWorking = !wifeDeceased && !inputs.isSingleFiler && (mIdx < wifeRetireMonthIdx) && ((inputs.wife.activeSalary ?? 0) > 0);
      
      if (!youDeceased && !isWorking) {
        if (mIdx < yourMedicareMonthIdx) {
          if (inputs.you.healthcare?.coveredByWorkingSpousePlan && isSpouseWorking) {
            // Covered under working spouse's employer plan
          } else {
            yourPlannedAnnualOOP += yourPreMedicareOOP / 12;
          }
        } else {
          yourPlannedAnnualOOP += yourMedicareOOP / 12;
        }
      }
    }

    let wifePlannedAnnualOOP = 0;
    for (let m = 0; m < 12; m++) {
      const mIdx = startYearMonthIdx + m;
      const isWorking = !wifeDeceased && !inputs.isSingleFiler && (mIdx < wifeRetireMonthIdx) && ((inputs.wife.activeSalary ?? 0) > 0);
      const isPrimaryWorking = !youDeceased && (mIdx < yourRetireMonthIdx) && ((inputs.you.activeSalary ?? 0) > 0);
      
      if (!wifeDeceased && !isWorking) {
        if (mIdx < wifeMedicareMonthIdx) {
          if (inputs.wife.healthcare?.coveredByWorkingSpousePlan && isPrimaryWorking) {
            // Covered under working spouse's employer plan
          } else {
            wifePlannedAnnualOOP += wifePreMedicareOOP / 12;
          }
        } else {
          wifePlannedAnnualOOP += wifeMedicareOOP / 12;
        }
      }
    }
    const plannedHealthcareOOP = yourPlannedAnnualOOP + wifePlannedAnnualOOP;

    let realizedHealthcareOOP = plannedHealthcareOOP;
    if (actualRec) {
      if (actualRec.healthcareOOP !== undefined && actualRec.healthcareOOP !== null) {
        realizedHealthcareOOP = actualRec.healthcareOOP;
      } else {
        realizedHealthcareOOP = 0;
      }
    }

    let plannedBaseLivingExpensesAnnual = inputs.annualLivingExpenses ?? 100000;
    let oneTimeCosts = 0;
    let saltEligiblePropertyTaxToday = 0;
    const monthlyLivingExpensesBase = new Array(12).fill(0);

    if (inputs.useDetailedExpenses && inputs.detailedExpenses) {
      const de = normalizeDetailedExpenses(inputs.detailedExpenses);
      const items = de.catalog?.items ?? [];
      const stateCosts = de.costs?.[activeState];
      const allCosts = de.costs?.[ALL_STATES_COST_KEY];
      const defaultStateCosts = de.costs?.[inputs.jurisdiction.currentState];
      const freqs = de.frequencies || {};

      let detailedRecurringAnnual = 0;
      for (const item of items) {
        const applies = !item.applicableStates || item.applicableStates.includes('ALL') || item.applicableStates.includes(activeState);
        if (!applies) continue;

        const cost = stateCosts?.[item.id] ?? allCosts?.[item.id] ?? defaultStateCosts?.[item.id] ?? 0;

        if (item.isOneTime) {
          const itemYear = item.targetYear ?? simStartYear;
          if (itemYear === year) {
            oneTimeCosts += cost;
            if (item.dueMonths && item.dueMonths.length > 0) {
              item.dueMonths.forEach((mNum) => {
                if (mNum >= 1 && mNum <= 12) {
                  monthlyLivingExpensesBase[mNum - 1] += cost;
                }
              });
            } else {
              monthlyLivingExpensesBase[0] += cost;
            }
          }
        } else {
          const freq = freqs[item.id] ?? item.defaultFrequency ?? 12;
          const annualItemCost = cost * freq;
          detailedRecurringAnnual += annualItemCost;
          if (item.isSALTEligible) saltEligiblePropertyTaxToday += annualItemCost;

          if (freq === 12) {
            for (let m = 0; m < 12; m++) {
              monthlyLivingExpensesBase[m] += cost;
            }
          } else if (item.dueMonths && item.dueMonths.length > 0) {
            item.dueMonths.forEach((mNum) => {
              if (mNum >= 1 && mNum <= 12) {
                monthlyLivingExpensesBase[mNum - 1] += cost;
              }
            });
          } else {
            const monthlyPortion = annualItemCost / 12;
            for (let m = 0; m < 12; m++) {
              monthlyLivingExpensesBase[m] += monthlyPortion;
            }
          }
        }
      }

      plannedBaseLivingExpensesAnnual = detailedRecurringAnnual;

      for (let m = 0; m < 12; m++) {
        monthlyLivingExpensesBase[m] *= cpiFactor;
      }
    } else {
      const monthlyPortion = ((inputs.annualLivingExpenses ?? 100000) * cpiFactor) / 12;
      for (let m = 0; m < 12; m++) {
        monthlyLivingExpensesBase[m] = monthlyPortion;
      }
    }

    const saltEligiblePropertyTaxNominal = saltEligiblePropertyTaxToday * cpiFactor;

    let baseLivingExpensesAnnual = plannedBaseLivingExpensesAnnual;
    if (actualRec) {
      if (actualRec.totalLivingExpenses !== undefined && actualRec.totalLivingExpenses !== null) {
        baseLivingExpensesAnnual = actualRec.totalLivingExpenses / (cpiFactor || 1);
        const currentSum = monthlyLivingExpensesBase.reduce((a, b) => a + b, 0);
        if (currentSum > 0) {
          const scale = actualRec.totalLivingExpenses / currentSum;
          for (let m = 0; m < 12; m++) monthlyLivingExpensesBase[m] *= scale;
        } else {
          for (let m = 0; m < 12; m++) monthlyLivingExpensesBase[m] = actualRec.totalLivingExpenses / 12;
        }
      } else {
        baseLivingExpensesAnnual = 0;
        for (let m = 0; m < 12; m++) monthlyLivingExpensesBase[m] = 0;
      }
    }

    // Dynamic Guardrail policy adjustment during forward simulation (post-actuals)
    let guardrailAdjustment = 0;
    if (!actualRec && inputs.guardrailSettings?.enabled && inputs.guardrailSettings?.applyToSimulation && ledger.length > 0) {
      const prevRow = ledger[ledger.length - 1];
      if (prevRow.actualSurplusGap !== undefined && prevRow.actualSurplusGap !== 0) {
        guardrailAdjustment = prevRow.permittedSpendingBonus || 0;
        baseLivingExpensesAnnual = Math.max(0, baseLivingExpensesAnnual + (guardrailAdjustment / (cpiFactor || 1)));
        if (plannedBaseLivingExpensesAnnual > 0) {
          const ratio = (baseLivingExpensesAnnual * cpiFactor) / (plannedBaseLivingExpensesAnnual * cpiFactor);
          for (let m = 0; m < 12; m++) monthlyLivingExpensesBase[m] *= ratio;
        }
      }
    }

    const targetRunwayMonths = inputs.bucketSettings?.cash?.targetRunwayMonths ?? 24;
    const bucket1LivingReserveAnnual = (targetRunwayMonths / 12) * plannedBaseLivingExpensesAnnual;
    const baseMinCashDollars = inputs.growthAssumptions.minCashReserveDollars !== undefined && inputs.growthAssumptions.minCashReserveDollars !== null
      ? inputs.growthAssumptions.minCashReserveDollars
      : bucket1LivingReserveAnnual;
    const minCashReserveTarget = Math.max(0, baseMinCashDollars * cpiFactor);

    // Declaring yearly loop scope variables
    let targetConversion = 0;
    let combinedRothConversion = 0;
    let yourConverted = 0;
    let wifeConverted = 0;
    let drawdownCash = 0;
    let drawdownTaxable = 0;
    let drawdownPreTax = 0;
    let drawdownRoth = 0;
    let capitalGainsTriggered = 0;
    let requestedCustomAmount: number | undefined = undefined;
    let isRothConversionCapped: boolean | undefined = undefined;
    let rothConversionShortfall: number | undefined = undefined;
    let nonQcdTithe = 0;

    // 0. No Roth conversions: leave targetConversion at zero regardless of any stored flat or target settings
    if (inputs.rothConversionStrategy === 'none') {
      targetConversion = 0;
    }
    // 1. Custom Roth Conversion Schedule
    else if (inputs.rothConversionStrategy === 'custom') {
      const activeCustomScenario = inputs.customRothScenarios?.find(
        (s) => s.id === inputs.activeCustomScenarioId
      ) || inputs.customRothScenarios?.[0];

      if (activeCustomScenario && activeCustomScenario.schedule[year] !== undefined) {
        requestedCustomAmount = activeCustomScenario.schedule[year] || 0;
        targetConversion = requestedCustomAmount;
      }
    } 
    // 2. Flat Roth Conversion (pre-determined annual conversion executed on Jan 1)
    else if (inputs.rothConversionStrategy === 'flat' && year >= startYear && year <= endYear) {
      if (flatConversionBaseCpiFactor === null) flatConversionBaseCpiFactor = cpiFactor;
      const conversionInflationFactor = cpiFactor / flatConversionBaseCpiFactor;
      targetConversion = inputs.annualRothConversion * conversionInflationFactor;
    }

    if (targetConversion > 0) {
      // An RMD cannot be converted and must come out of its owner's own IRA, so each spouse's
      // convertible amount is their balance minus their own statutory RMD.
      const yourConvertibleLimit = youDeceased ? 0 : Math.max(0, yourPreTax - yourRMD);
      const wifeConvertibleLimit = wifeDeceased ? 0 : Math.max(0, wifePreTax - wifeRMD);
      const totalAvailablePreTax = isSoleSurvivorWife ? wifeConvertibleLimit : isSoleSurvivorYou ? yourConvertibleLimit : (yourConvertibleLimit + wifeConvertibleLimit);

      if (inputs.rothConversionStrategy === 'custom') {
        if (targetConversion > totalAvailablePreTax + 0.01) {
          isRothConversionCapped = true;
          rothConversionShortfall = Math.max(0, targetConversion - totalAvailablePreTax);
        } else {
          isRothConversionCapped = false;
        }
      }

      // Cap conversion by available pre-tax assets
      targetConversion = Math.min(targetConversion, totalAvailablePreTax);

      if (inputs.rothConversionStrategy === 'flat') {
        const estLiving = baseLivingExpensesAnnual * cpiFactor;
        const reserveFloor = (targetRunwayMonths / 12) * estLiving;
        const totalTaxable = (yourCash + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeCash)) +
          (yourTaxable + (wifeDeceased ? 0 : wifeTaxable));

        const estYourSS = !youDeceased
          ? (wifeDeceased && !inputs.isSingleFiler
              ? Math.max(yourSSAnnualBase, yourSurvivorSSBenefit)
              : yourSSAnnualBase + yourExcessSpousalSSAnnual)
          : 0;
        const estWifeSS = !wifeDeceased
          ? (youDeceased
              ? Math.max(wifeSSAnnualBase, wifeSurvivorSSBenefit)
              : wifeSSAnnualBase + excessSpousalSSAnnual)
          : 0;

        const estPensionExcl = calculatePensionExclusion(activeState, [
          { age: yourAge, isAlive: !youDeceased, socialSecurityBenefit: estYourSS, eligibleDistributions: yourRMD },
          { age: wifeAge, isAlive: !wifeDeceased, socialSecurityBenefit: estWifeSS, eligibleDistributions: wifeRMD },
        ], cpiFactor);

        const estDiv = (yourTaxable + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeTaxable)) * taxableDividendYield;
        const estInterest = (yourCash + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeCash)) * cashRate;
        const estBaselineOrdinary = (taxableYourSalary + taxableWifeSalary) + (yourRMD + wifeRMD) +
          (estDiv * taxableNonQualifiedPortion) + estInterest;
        const estCapitalGains = estDiv * (1 - taxableNonQualifiedPortion);
        const estTotalSS = estYourSS + estWifeSS;

        const estAgedFilerCount = countAgedFilers(isSingle, !!inputs.isSingleFiler, yourAge, wifeAge, youDeceased);

        targetConversion = applyBucketLiquidityConstraintToConversion(
          targetConversion,
          totalTaxable,
          reserveFloor,
          estBaselineOrdinary,
          estCapitalGains,
          estTotalSS,
          isSingle,
          cpiFactor,
          { year, agedFilerCount: estAgedFilerCount, propertyTax: saltEligiblePropertyTaxNominal, federal },
          nonQcdTithe,
          activeState,
          estPensionExcl,
          effectiveLocalRate
        );
      }

      if (targetConversion > 0) {
        if (isSoleSurvivorWife) {
          wifeConverted = Math.min(targetConversion, wifeConvertibleLimit);
          wifePreTax -= wifeConverted;
          wifeRoth += wifeConverted;
        } else if (isSoleSurvivorYou) {
          yourConverted = Math.min(targetConversion, yourConvertibleLimit);
          yourPreTax -= yourConverted;
          yourRoth += yourConverted;
        } else {
          const split = splitRothConversion(
            targetConversion,
            yourConvertibleLimit,
            wifeConvertibleLimit,
            inputs.rothConversionSourceMode,
            inputs.rothConversionYourSharePercent
          );
          yourConverted = split.your;
          yourPreTax -= split.your;
          yourRoth += split.your;
          wifeConverted = split.wife;
          wifePreTax -= split.wife;
          wifeRoth += split.wife;
        }
        combinedRothConversion = yourConverted + wifeConverted;
      }
    }

    // Surcharges (lookback) with Form SSA-44 Life-Changing Event (Work Stoppage) support
    const isSSA44Enabled = inputs.fileSSA44LifeChangingEvent !== false && inputs.you.healthcare?.fileSSA44LifeChangingEvent !== false;
    let magiTwoYearsAgo = 0;
    let rawLookbackMAGI = 0;
    let isSSA44Applied = false;

    const isYouRetiredThisYear = youDeceased || (yourAge >= youRetireAge && yourWorkingMonthsThisYear < 12);
    const isWifeRetiredThisYear = wifeDeceased || inputs.isSingleFiler || (wifeAge >= wifeRetireAge && wifeWorkingMonthsThisYear < 12);

    const lookbackIndex = ledger.length - 2;
    if (lookbackIndex >= 0) {
      const lookbackRow = ledger[lookbackIndex];
      rawLookbackMAGI = lookbackRow.magi;
      const lookbackSalary = (lookbackRow.yourSalary ?? 0) + (lookbackRow.wifeSalary ?? 0);

      // Check if Form SSA-44 Life-Changing Event (Work Stoppage) resets the lookback MAGI
      if (isSSA44Enabled && lookbackSalary > 0 && (isYouRetiredThisYear || isWifeRetiredThisYear)) {
        // Exclude ceased pre-retirement wages from the 2-year lookback determination
        magiTwoYearsAgo = Math.max(0, rawLookbackMAGI - lookbackSalary);
        isSSA44Applied = true;
      } else {
        magiTwoYearsAgo = rawLookbackMAGI;
      }
    } else {
      const lookbackYear = year - 2;
      const explicitPriorMAGI = inputs.priorTaxReturnMAGI?.[lookbackYear] ?? inputs.actualTracking?.[lookbackYear]?.magi;
      if (explicitPriorMAGI !== undefined && explicitPriorMAGI !== null) {
        rawLookbackMAGI = explicitPriorMAGI;
        magiTwoYearsAgo = explicitPriorMAGI;
      } else {
        const lookbackYourAge = yourAge - 2;
        const lookbackWifeAge = wifeAge - 2;

        let estSS = 0;
        if (!youDeceased) {
          if (wifeDeceased && !inputs.isSingleFiler) {
            const lookbackOwnSS = lookbackYourAge >= yourTargetSSAge ? yourSSAnnualBase : 0;
            const lookbackSurvivorSS = lookbackYourAge >= SS_SURVIVOR_EARLIEST_AGE ? yourSurvivorSSBenefit : 0;
            estSS += Math.max(lookbackOwnSS, lookbackSurvivorSS);
          } else if (lookbackYourAge >= yourTargetSSAge) {
            estSS += yourSSAnnualBase + (!inputs.isSingleFiler && lookbackWifeAge >= wifeTargetSSAge ? yourExcessSpousalSSAnnual : 0);
          }
        }
        if (!wifeDeceased) {
          if (youDeceased) {
            const lookbackOwnSS = lookbackWifeAge >= wifeTargetSSAge ? wifeSSAnnualBase : 0;
            const lookbackSurvivorSS = lookbackWifeAge >= SS_SURVIVOR_EARLIEST_AGE ? wifeSurvivorSSBenefit : 0;
            estSS += Math.max(lookbackOwnSS, lookbackSurvivorSS);
          } else if (lookbackWifeAge >= wifeTargetSSAge) {
            estSS += wifeSSAnnualBase + (lookbackYourAge >= yourTargetSSAge ? excessSpousalSSAnnual : 0);
          }
        }

        let estRMD = 0;
        if (!youDeceased && lookbackYourAge >= yourRmdStartAge) estRMD += yourRMD;
        if (!wifeDeceased && lookbackWifeAge >= wifeRmdStartAge) estRMD += wifeRMD;

        const preSimYourSalary = inputs.you.activeSalary ?? 0;
        const preSimWifeSalary = (!inputs.isSingleFiler ? inputs.wife.activeSalary : 0) ?? 0;
        const preSimSalary = preSimYourSalary + preSimWifeSalary;

        const cashRate = inputs.growthAssumptions.cashYieldRate ?? inputs.growthAssumptions.fixedIncomeReturnRate;
        const estInterest = (yourCash + (wifeDeceased ? 0 : wifeCash)) * cashRate;
        const estDividends = (yourTaxable + (wifeDeceased ? 0 : wifeTaxable)) * taxableDividendYield;
        const baseNonSalaryIncome = estSS * 0.85 + estRMD + estDividends + estInterest;
        rawLookbackMAGI = preSimSalary + baseNonSalaryIncome;

        if (isSSA44Enabled && preSimSalary > 0 && (isYouRetiredThisYear || isWifeRetiredThisYear)) {
          magiTwoYearsAgo = baseNonSalaryIncome;
          isSSA44Applied = true;
        } else {
          magiTwoYearsAgo = rawLookbackMAGI;
        }
      }
    }

    let yourPartBSurcharge = 0;
    let yourPartDSurcharge = 0;
    let wifePartBSurcharge = 0;
    let wifePartDSurcharge = 0;
    let surchargeTier = 0;
    // SSA uses the filing status of the lookback (year minus 2) return, so MFJ tiers persist for two years after a death
    const irmaaUsesSingleTiers = lookbackIndex >= 0
      ? (ledger[lookbackIndex].isSingleReturn ?? !!inputs.isSingleFiler)
      : !!inputs.isSingleFiler;
    // Tiers are for this (premium) year and compared to year-2 MAGI. A published table is used as is,
    // and a year without one is estimated from the latest published table.
    const irmaaTierSet = getIrmaaTiersForYear(year, {
      cpiFactor,
      healthcareFactor,
      simStartYear,
      cpiRate: inputs.growthAssumptions.cpiInflationRate,
      healthcareRate: inputs.growthAssumptions.healthcareInflationRate,
    }).tiers;
    const irmaaTiers = irmaaUsesSingleTiers ? irmaaTierSet.single : irmaaTierSet.mfj;
    for (let i = irmaaTiers.length - 1; i >= 0; i--) {
      const prevTier = irmaaTiers[i - 1];
      const prevLimit = prevTier ? prevTier.limit : 0;
      if (magiTwoYearsAgo > prevLimit) {
        surchargeTier = irmaaTiers[i].tierNumber;
        const basePartB = irmaaTiers[i].partBSurcharge;
        const basePartD = irmaaTiers[i].partDSurcharge;
        yourPartBSurcharge = basePartB;
        yourPartDSurcharge = basePartD;
        wifePartBSurcharge = basePartB;
        wifePartDSurcharge = basePartD;
        break;
      }
    }

    if (actualRec?.surchargeTier !== undefined && actualRec?.surchargeTier !== null) {
      surchargeTier = actualRec.surchargeTier;
      const tierDef = irmaaTiers.find((t) => t.tierNumber === surchargeTier) || irmaaTiers[0];
      const basePartB = tierDef.partBSurcharge;
      const basePartD = tierDef.partDSurcharge;
      yourPartBSurcharge = basePartB;
      yourPartDSurcharge = basePartD;
      wifePartBSurcharge = basePartB;
      wifePartDSurcharge = basePartD;
    }

    // Running monthly accumulators for ledger rollups
    let annualYourSalary = 0;
    let annualWifeSalary = 0;
    let annualYourSS = 0;
    let annualWifeSS = 0;
    let annualYourDividends = 0;
    let annualWifeDividends = 0;
    let annualYourInterest = 0;
    let annualWifeInterest = 0;
    let annualPreMedicarePremium = 0;
    let annualMedicareStandardAmounts = 0;
    let annualMedicareSurcharges = 0;
    let annualPlannedPremiums = 0;
    let annualLivingExpenses = 0;
    let annualHealthcareOOP = 0;
    let annualDrawdownCash = 0;
    let annualDrawdownTaxable = 0;
    let annualDrawdownPreTax = 0;
    let annualDrawdownRoth = 0;
    // Taxable-income accumulators start from the income created by funding last year's tax settlement
    const priorYearTaxFundingGains = Math.max(0, carriedTaxFundingGains);
    const priorYearTaxFundingPreTaxDraw = carriedYourTaxFundingDraw + carriedWifeTaxFundingDraw;
    let annualYourTradDraw = carriedYourTaxFundingDraw;
    let annualWifeTradDraw = carriedWifeTaxFundingDraw;
    // Realized gains and losses net against each other and against the carried-forward loss, so
    // annualCapitalGainsTriggered is never negative; any unused loss stays in annualNetCapitalLoss.
    let annualCapitalGainsTriggered = 0;
    let annualNetCapitalLoss = capitalLossCarryforward;
    const realizeCapitalGain = (gain: number) => {
      if (gain >= 0) {
        const absorbed = Math.min(annualNetCapitalLoss, gain);
        annualNetCapitalLoss -= absorbed;
        annualCapitalGainsTriggered += gain - absorbed;
      } else {
        const offsetAgainstGains = Math.min(annualCapitalGainsTriggered, -gain);
        annualCapitalGainsTriggered -= offsetAgainstGains;
        annualNetCapitalLoss += -gain - offsetAgainstGains;
      }
    };
    realizeCapitalGain(carriedTaxFundingGains);
    carriedTaxFundingGains = 0;
    carriedYourTaxFundingDraw = 0;
    carriedWifeTaxFundingDraw = 0;

    let annualPreTaxGrowth = 0;
    let annualRothGrowth = 0;
    let annualTaxableGrowth = 0;

    let annualCashBuffer = 0;
    let yourMedicareMonthCount = 0;
    let wifeMedicareMonthCount = 0;
    let annualQcdAmount = 0;
    let yourAnnualQCD = 0;
    let wifeAnnualQCD = 0;
    // Cash actually distributed to satisfy each spouse's own RMD (excludes that spouse's QCDs)
    let annualYourRmdDraw = 0;
    let annualWifeRmdDraw = 0;
    let annualNonQcdTithe = 0;

    // Pre-compute baseline predictable tax and quarterly estimated tax vouchers
    const predictableSalary = Math.max(0, (annualYourGrossSalary + annualWifeGrossSalary) - annualTotal401k);
    const predictableSS = (!youDeceased && (startYearMonthIdx + 11 >= yourSSClaimMonthIdx) ? yourSSAnnualBase : 0) +
      (!wifeDeceased && (startYearMonthIdx + 11 >= wifeSSClaimMonthIdx) ? wifeSSAnnualBase : 0);
    const estTaxableTotal = yourTaxable + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeTaxable);
    const estDividends = estTaxableTotal * taxableDividendYield;
    const estOrdDividends = estDividends * taxableNonQualifiedPortion;
    const estCapGains = estDividends * (1 - taxableNonQualifiedPortion);
    const estCashTotal = yourCash + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeCash);
    const estInterest = estCashTotal * monthlyCashRate * 12;
    const predictableConversion = (inputs.rothConversionStrategy === 'flat' || inputs.rothConversionStrategy === 'custom') ? targetConversion : 0;

    const baseOrdinary = predictableSalary + (yourRMD + wifeRMD) + estOrdDividends + estInterest + predictableConversion;
    const baseOtherAGI = baseOrdinary + estCapGains;
    const estTaxableSS = calculateTaxableSS(predictableSS, baseOtherAGI, isSingle);
    const estFedAGI = baseOrdinary + estTaxableSS + estCapGains;

    const agedFilerCountYear = countAgedFilers(isSingle, !!inputs.isSingleFiler, yourAge, wifeAge, youDeceased);

    const estPensionExclusion = calculatePensionExclusion(activeState, [
      { age: yourAge, isAlive: !youDeceased, socialSecurityBenefit: yourSSAnnualBase, eligibleDistributions: yourRMD },
      { age: wifeAge, isAlive: !wifeDeceased, socialSecurityBenefit: wifeSSAnnualBase, eligibleDistributions: wifeRMD },
    ], cpiFactor);

    const estStateTaxResult = calculateStateAndLocalTax(
      activeState,
      {
        fedAGI: estFedAGI,
        taxableSS: estTaxableSS,
        isSingle,
        cpiFactor,
        taxYear: year,
        agedFilerCount: agedFilerCountYear,
        pensionExclusion: estPensionExclusion,
        ordinaryIncome: Math.max(0, estFedAGI - estCapGains),
        capitalGains: estCapGains,
        retirementDistributions: yourRMD + wifeRMD,
      },
      effectiveLocalRate
    );
    const estStateTax = estStateTaxResult.totalTax;
    const { totalDeduction: estDeduction } = calculateFederalDeduction({
      year,
      isSingle,
      federal,
      agedFilerCount: agedFilerCountYear,
      fedAGI: estFedAGI,
      stateIncomeTax: estStateTax,
      propertyTax: saltEligiblePropertyTaxNominal,
      nonQcdTithe: 0,
    });

    const estTaxableOrdinary = Math.max(0, estFedAGI - estCapGains - estDeduction);
    const { totalTax: estFedBaseTax } = calculateFedTaxWithLTCG(estTaxableOrdinary, estCapGains, isSingle, federal);
    const expectedAnnualTax = estFedBaseTax + estStateTax;

    const expectedNetTaxDue = Math.max(0, expectedAnnualTax - annualTotalTaxWithholding);
    const quarterlyEstimatedTax = expectedNetTaxDue / 4;
    let quarterlyEstimatedTaxesPaid = 0;

    // Monthly Loop: Months 0 to 11 (Unified across all 12 months)
    for (let month = 0; month < 12; month++) {
      const monthIdx = (year - simStartYear) * 12 + month;

      // Working flags
      const isYouWorking = !youDeceased && (monthIdx < yourRetireMonthIdx) && ((inputs.you.activeSalary ?? 0) > 0);
      const isWifeWorking = !wifeDeceased && !inputs.isSingleFiler && (monthIdx < wifeRetireMonthIdx) && ((inputs.wife.activeSalary ?? 0) > 0);

      // In working months, deposit 401(k) pre-tax contribution into pre-tax accounts
      if (isYouWorking && monthlyYour401k > 0) {
        yourPreTax += monthlyYour401k;
      }
      if (isWifeWorking && monthlyWife401k > 0) {
        wifePreTax += monthlyWife401k;
      }

      // Gross salaries for ledger rollups
      const curYourSalary = isYouWorking ? monthlyYourGrossSalary : 0;
      const curWifeSalary = isWifeWorking ? monthlyWifeGrossSalary : 0;
      annualYourSalary += curYourSalary;
      annualWifeSalary += curWifeSalary;

      // Social Security benefit
      let monthlyYourSS = 0;
      let monthlyWifeSS = 0;

      if (!youDeceased) {
        if (wifeDeceased && !inputs.isSingleFiler) {
          // Survivor and own benefits are claimed independently; paid the larger one entitled to
          const ownSS = monthIdx >= yourSSClaimMonthIdx ? yourSSAnnualBase / 12 : 0;
          const survivorSS = monthIdx >= yourSurvivorMonthIdx ? yourSurvivorSSBenefit / 12 : 0;
          monthlyYourSS = Math.max(ownSS, survivorSS);
        } else if (monthIdx >= yourSSClaimMonthIdx) {
          const ownSS = yourSSAnnualBase / 12;
          // Deemed filing: own benefit plus the excess spousal amount once the spouse has filed
          monthlyYourSS = (!inputs.isSingleFiler && monthIdx >= wifeSSClaimMonthIdx)
            ? ownSS + yourExcessSpousalSSAnnual / 12
            : ownSS;
        }
      }
      if (!wifeDeceased) {
        if (youDeceased) {
          // Survivor and own benefits are claimed independently; she is paid the larger one she is entitled to
          const ownSS = monthIdx >= wifeSSClaimMonthIdx ? wifeSSAnnualBase / 12 : 0;
          const survivorSS = monthIdx >= wifeSurvivorMonthIdx ? wifeSurvivorSSBenefit / 12 : 0;
          monthlyWifeSS = Math.max(ownSS, survivorSS);
        } else if (monthIdx >= wifeSSClaimMonthIdx) {
          const ownSS = wifeSSAnnualBase / 12;
          // Deemed filing: own benefit plus the excess spousal amount once the husband has filed
          monthlyWifeSS = monthIdx >= yourSSClaimMonthIdx ? ownSS + excessSpousalSSAnnual / 12 : ownSS;
        }
      }

      annualYourSS += monthlyYourSS;
      annualWifeSS += monthlyWifeSS;

      // Dividends
      const monthlyYourDividends = youDeceased ? 0 : yourTaxable * taxableDividendYield / 12;
      const monthlyWifeDividends = wifeDeceased ? 0 : wifeTaxable * taxableDividendYield / 12;
      annualYourDividends += monthlyYourDividends;
      annualWifeDividends += monthlyWifeDividends;

      yourTaxable = Math.max(0, yourTaxable - monthlyYourDividends);
      wifeTaxable = Math.max(0, wifeTaxable - monthlyWifeDividends);

      // Tithing Engine (Positive Gains Reserve with Yale Hybrid Smoothed Rule on Growth)
      let monthlyQcd = 0;
      let monthlyNonQcd = 0;

      if (inputs.charitySettings?.enabled) {
        const targetRate = inputs.charitySettings.growthPercentage ?? 0.10;
        const totalTaxable = yourTaxable + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeTaxable);
        const totalPreTax = yourPreTax + (wifeDeceased || inputs.isSingleFiler ? 0 : wifePreTax);
        const totalRoth = yourRoth + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeRoth);
        const totalCash = yourCash + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeCash);
        const currentPortfolio = totalTaxable + totalPreTax + totalRoth + totalCash;

        // Portfolio expected annual return rate (weighted across accounts)
        // Growth rates are total returns; dividends are a payout from that return, not additional to it
        const expectedAnnualReturnRate = currentPortfolio > 0
          ? ((totalTaxable * taxableGrowthRate) +
             (totalPreTax * preTaxGrowthRate) +
             (totalRoth * rothGrowthRate) +
             (totalCash * cashRate)) / currentPortfolio
          : 0;

        // Baseline rate for reserve runway / initial capitalization
        const baselineRate = Math.max(0.05, expectedAnnualReturnRate);

        if (!isTitheInitialized) {
          const initialTargetAnnual = targetRate * currentPortfolio * baselineRate;
          const initialFloor = (inputs.charitySettings.minAnnualTithe ?? 0) * cpiFactor;
          titheReserveBank = Math.max(initialFloor, initialTargetAnnual);
          priorMonthlyTithe = titheReserveBank / 12;
          if (inputs.charitySettings.maxAnnualTithe !== null && inputs.charitySettings.maxAnnualTithe !== undefined && inputs.charitySettings.maxAnnualTithe > 0) {
            priorMonthlyTithe = Math.min(priorMonthlyTithe, (inputs.charitySettings.maxAnnualTithe * cpiFactor) / 12);
          }
          isTitheInitialized = true;
        }

        const monthlyInflation = Math.pow(1 + annualInflation, 1 / 12) - 1;
        // Target monthly tithe based on growth (first fruits) rather than total portfolio principal
        const targetAnnualGrowthTithe = targetRate * currentPortfolio * Math.max(0, expectedAnnualReturnRate);
        const targetMonthlyTithe = targetAnnualGrowthTithe / 12;

        const rawMonthlyTithe = (0.70 * priorMonthlyTithe * (1 + monthlyInflation)) + (0.30 * targetMonthlyTithe);
        let smoothedMonthlyTithe = rawMonthlyTithe;
        let monthlyFloor = 0;
        if (inputs.charitySettings.minAnnualTithe !== null && inputs.charitySettings.minAnnualTithe !== undefined && inputs.charitySettings.minAnnualTithe > 0) {
          monthlyFloor = (inputs.charitySettings.minAnnualTithe * cpiFactor) / 12;
          smoothedMonthlyTithe = Math.max(smoothedMonthlyTithe, monthlyFloor);
        }
        if (inputs.charitySettings.maxAnnualTithe !== null && inputs.charitySettings.maxAnnualTithe !== undefined && inputs.charitySettings.maxAnnualTithe > 0) {
          const maxMonthly = (inputs.charitySettings.maxAnnualTithe * cpiFactor) / 12;
          smoothedMonthlyTithe = Math.min(smoothedMonthlyTithe, maxMonthly);
          monthlyFloor = Math.min(monthlyFloor, maxMonthly);
        }

        // Bounded by available accumulated Tithe Reserve Bank, but guaranteeing at least the configured minimum floor as long as portfolio has assets
        let monthlyTithe = Math.max(monthlyFloor, Math.min(smoothedMonthlyTithe, titheReserveBank));
        if (currentPortfolio <= 0) {
          monthlyTithe = 0;
        } else {
          monthlyTithe = Math.min(monthlyTithe, currentPortfolio);
        }
        titheReserveBank = Math.max(0, titheReserveBank - monthlyTithe);
        priorMonthlyTithe = monthlyTithe > 0 ? monthlyTithe : (priorMonthlyTithe * 0.90);

        let remTithe = monthlyTithe;
        const useQCD = inputs.charitySettings.useQCD !== false;
        const your70_5_MonthIdx = (yourBirthYear + 70 - simStartYear) * 12 + yourBirthMonth + 6;
        const wife70_5_MonthIdx = (wifeBirthYear + 70 - simStartYear) * 12 + wifeBirthMonth + 6;
        const isYouQCDEligible = !youDeceased && (monthIdx >= your70_5_MonthIdx);
        const isWifeQCDEligible = !wifeDeceased && !inputs.isSingleFiler && (monthIdx >= wife70_5_MonthIdx);
        const qcdLimit = federal.rules.qcdAnnualLimit * federal.indexFactor;

        if (useQCD && remTithe > 0) {
          // Primary Traditional IRA QCD
          if (isYouQCDEligible && yourPreTax > 0 && yourAnnualQCD < qcdLimit) {
            const draw = Math.min(remTithe, qcdLimit - yourAnnualQCD, yourPreTax);
            yourPreTax -= draw;
            yourAnnualQCD += draw;
            remTithe -= draw;
            monthlyQcd += draw;
          }
          // Secondary Spouse Traditional IRA QCD
          if (remTithe > 0 && isWifeQCDEligible && wifePreTax > 0 && wifeAnnualQCD < qcdLimit) {
            const draw = Math.min(remTithe, qcdLimit - wifeAnnualQCD, wifePreTax);
            wifePreTax -= draw;
            wifeAnnualQCD += draw;
            remTithe -= draw;
            monthlyQcd += draw;
          }
        }
        monthlyNonQcd = remTithe;
      }
      annualQcdAmount += monthlyQcd;
      annualNonQcdTithe += monthlyNonQcd;

      // Pro-rated monthly RMD distributions. Each spouse's RMD is satisfied only by their own QCDs
      // and their own cash draws, so the cash due is the RMD accrued to date less what that spouse
      // has already given by QCD or already drawn. This carries uneven QCDs forward correctly.
      let monthlyYourRmdDraw = 0;
      let monthlyWifeRmdDraw = 0;
      const rmdYearFractionDue = (month + 1) / 12;
      if (yourRMD > 0 && yourPreTax > 0) {
        const cashRmdDraw = Math.max(0, yourRMD * rmdYearFractionDue - yourAnnualQCD - annualYourRmdDraw);
        monthlyYourRmdDraw = Math.min(cashRmdDraw, yourPreTax);
        yourPreTax -= monthlyYourRmdDraw;
        annualYourRmdDraw += monthlyYourRmdDraw;
      }
      if (wifeRMD > 0 && wifePreTax > 0) {
        const cashRmdDraw = Math.max(0, wifeRMD * rmdYearFractionDue - wifeAnnualQCD - annualWifeRmdDraw);
        monthlyWifeRmdDraw = Math.min(cashRmdDraw, wifePreTax);
        wifePreTax -= monthlyWifeRmdDraw;
        annualWifeRmdDraw += monthlyWifeRmdDraw;
      }

      // Base expenses
      const monthlyBaseExpenses = monthlyLivingExpensesBase[month];
      let monthlyYourOOP = 0;
      let monthlyWifeOOP = 0;
      if (actualRec) {
        const monthlyActualOOP = realizedHealthcareOOP / 12;
        monthlyYourOOP = (wifeDeceased || inputs.isSingleFiler) ? monthlyActualOOP : (monthlyActualOOP / 2);
        monthlyWifeOOP = (!wifeDeceased && !inputs.isSingleFiler) ? (monthlyActualOOP / 2) : 0;
      } else {
        if (!youDeceased && !isYouWorking) {
          if (monthIdx < yourMedicareMonthIdx) {
            if (inputs.you.healthcare?.coveredByWorkingSpousePlan && isWifeWorking) {
              monthlyYourOOP = 0;
            } else {
              monthlyYourOOP = yourPreMedicareOOP / 12;
            }
          } else {
            monthlyYourOOP = yourMedicareOOP / 12;
          }
        }
        if (!wifeDeceased && !isWifeWorking) {
          if (monthIdx < wifeMedicareMonthIdx) {
            if (inputs.wife.healthcare?.coveredByWorkingSpousePlan && isYouWorking) {
              monthlyWifeOOP = 0;
            } else {
              monthlyWifeOOP = wifePreMedicareOOP / 12;
            }
          } else {
            monthlyWifeOOP = wifeMedicareOOP / 12;
          }
        }
      }
      annualHealthcareOOP += monthlyYourOOP + monthlyWifeOOP;
      const monthlyLiving = monthlyBaseExpenses + monthlyYourOOP + monthlyWifeOOP;
      annualLivingExpenses += monthlyLiving;

      // Premiums & IRMAA Surcharges (Strict qualification: Medicare enrolled & not active employer plan)
      const youEligibleForMedicare = !youDeceased && (monthIdx >= yourMedicareMonthIdx) && !isYouWorking && !(inputs.you.healthcare?.coveredByWorkingSpousePlan && isWifeWorking);
      const wifeEligibleForMedicare = !wifeDeceased && !inputs.isSingleFiler && (monthIdx >= wifeMedicareMonthIdx) && !isWifeWorking && !(inputs.wife.healthcare?.coveredByWorkingSpousePlan && isYouWorking);

      let monthlyYourPremium = 0;
      let monthlyYourSurcharge = 0;
      if (youEligibleForMedicare) {
        monthlyYourPremium = yourMedicarePremiums / 12;
        monthlyYourSurcharge = yourPartBSurcharge + yourPartDSurcharge;
        yourMedicareMonthCount++;
      } else if (!youDeceased && !isYouWorking && !(inputs.you.healthcare?.coveredByWorkingSpousePlan && isWifeWorking)) {
        monthlyYourPremium = yourPreMedicareAnnual / 12;
        monthlyYourSurcharge = 0;
      }

      let monthlyWifePremium = 0;
      let monthlyWifeSurcharge = 0;
      if (wifeEligibleForMedicare) {
        monthlyWifePremium = wifeMedicarePremiums / 12;
        monthlyWifeSurcharge = wifePartBSurcharge + wifePartDSurcharge;
        wifeMedicareMonthCount++;
      } else if (!wifeDeceased && !isWifeWorking && !(inputs.wife.healthcare?.coveredByWorkingSpousePlan && isYouWorking)) {
        monthlyWifePremium = wifePreMedicareAnnual / 12;
        monthlyWifeSurcharge = 0;
      }

      const monthlyPlannedYourPremium = youEligibleForMedicare
        ? plannedYourMedicarePremiums / 12
        : (!youDeceased && !isYouWorking && !(inputs.you.healthcare?.coveredByWorkingSpousePlan && isWifeWorking) ? plannedYourPreMedicareAnnual / 12 : 0);
      const monthlyPlannedWifePremium = wifeEligibleForMedicare
        ? plannedWifeMedicarePremiums / 12
        : (!wifeDeceased && !isWifeWorking && !(inputs.wife.healthcare?.coveredByWorkingSpousePlan && isYouWorking) ? plannedWifePreMedicareAnnual / 12 : 0);
      annualPlannedPremiums += monthlyPlannedYourPremium + monthlyPlannedWifePremium;

      const monthlyPreMed = (!youEligibleForMedicare && !youDeceased && !isYouWorking && !(inputs.you.healthcare?.coveredByWorkingSpousePlan && isWifeWorking) ? monthlyYourPremium : 0) +
        (!wifeEligibleForMedicare && !wifeDeceased && !isWifeWorking && !(inputs.wife.healthcare?.coveredByWorkingSpousePlan && isYouWorking) ? monthlyWifePremium : 0);
      const monthlyMedicare = (youEligibleForMedicare ? monthlyYourPremium : 0) + (wifeEligibleForMedicare ? monthlyWifePremium : 0);

      annualPreMedicarePremium += monthlyPreMed;
      annualMedicareStandardAmounts += monthlyMedicare;
      annualMedicareSurcharges += monthlyYourSurcharge + monthlyWifeSurcharge;

      // Quarterly Estimated Tax Vouchers in April (month 3), June (5), September (8), and December (11)
      const isVoucherMonth = (month === 3 || month === 5 || month === 8 || month === 11);
      const voucherTax = isVoucherMonth ? quarterlyEstimatedTax : 0;
      quarterlyEstimatedTaxesPaid += voucherTax;

      // Monthly cash inflows available to spend
      const monthlyTakeHomeInflow = (isYouWorking ? monthlyYourNetSalary : 0) + (isWifeWorking ? monthlyWifeNetSalary : 0);
      const totalInflows = monthlyTakeHomeInflow + monthlyYourSS + monthlyWifeSS + monthlyYourRmdDraw + monthlyWifeRmdDraw + monthlyYourDividends + monthlyWifeDividends;
      const totalOutflows = monthlyLiving + monthlyPreMed + monthlyMedicare + monthlyYourSurcharge + monthlyWifeSurcharge + monthlyNonQcd + voucherTax;

      const netMonthlyCash = totalInflows - totalOutflows;
      if (netMonthlyCash > 0) {
        annualCashBuffer += netMonthlyCash;
      } else if (netMonthlyCash < 0) {
        let deficit = -netMonthlyCash;

        // Step 0: Draw from salary / RMD cash accumulated earlier this year in the transition buffer
        if (annualCashBuffer > 0) {
          const bufferDraw = Math.min(deficit, annualCashBuffer);
          annualCashBuffer -= bufferDraw;
          deficit -= bufferDraw;
        }

        // Step 1: Draw from pre-existing Cash savings
        // In bear markets (prior year's equity return was negative), freeze equity sales from brokerage and
        // allow cash runway to deplete to absorb living deficits. Otherwise, protect the minCashReserveTarget floor.
        if (deficit > 0) {
          const currentTotalCash = (youDeceased ? 0 : yourCash) + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeCash);
          const availableCashForDraw = isBearMarket ? currentTotalCash : Math.max(0, currentTotalCash - minCashReserveTarget);

          if (availableCashForDraw > 0) {
            if (!youDeceased && yourCash > 0) {
              const draw = Math.min(deficit, availableCashForDraw, yourCash);
              annualDrawdownCash += draw;
              deficit -= draw;
              yourCash -= draw;
            }
            if (deficit > 0 && !wifeDeceased && wifeCash > 0) {
              const remAvail = isBearMarket ? wifeCash : Math.max(0, (yourCash + wifeCash) - minCashReserveTarget);
              const draw = Math.min(deficit, remAvail, wifeCash);
              annualDrawdownCash += draw;
              deficit -= draw;
              wifeCash -= draw;
            }
          }
        }

        // Step 2: Brokerage second
        if (deficit > 0) {
          if (!youDeceased && yourTaxable > 0) {
            const draw = Math.min(deficit, yourTaxable);
            const basisRatio = yourTaxable > 0 ? (yourBasis / yourTaxable) : 0;
            realizeCapitalGain(draw * (1 - basisRatio));
            annualDrawdownTaxable += draw;
            deficit -= draw;
            yourTaxable -= draw;
            yourBasis -= draw * basisRatio;
          }
          if (deficit > 0 && wifeTaxable > 0) {
            const draw = Math.min(deficit, wifeTaxable);
            const basisRatio = wifeTaxable > 0 ? (wifeBasis / wifeTaxable) : 0;
            realizeCapitalGain(draw * (1 - basisRatio));
            annualDrawdownTaxable += draw;
            deficit -= draw;
            wifeTaxable -= draw;
            wifeBasis -= draw * basisRatio;
          }
        }

        // Step 3: Discretionary Pre-tax IRA drawdowns
        if (deficit > 0) {
          if (!youDeceased && yourPreTax > 0) {
            const draw = Math.min(deficit, yourPreTax);
            annualYourTradDraw += draw;
            annualDrawdownPreTax += draw;
            deficit -= draw;
            yourPreTax -= draw;
          }
          if (deficit > 0 && !wifeDeceased && wifePreTax > 0) {
            const draw = Math.min(deficit, wifePreTax);
            annualWifeTradDraw += draw;
            annualDrawdownPreTax += draw;
            deficit -= draw;
            wifePreTax -= draw;
          }
        }

        // Step 4: Roth fourth
        if (deficit > 0) {
          if (!youDeceased && yourRoth > 0) {
            const draw = Math.min(deficit, yourRoth);
            annualDrawdownRoth += draw;
            deficit -= draw;
            yourRoth -= draw;
          }
          if (deficit > 0 && wifeRoth > 0) {
            const draw = Math.min(deficit, wifeRoth);
            annualDrawdownRoth += draw;
            deficit -= draw;
            wifeRoth -= draw;
          }
        }

        // Step 5: Emergency Cash Fallback (if Brokerage, Pre-Tax, and Roth are exhausted, draw remaining core cash reserve)
        if (deficit > 0) {
          if (!youDeceased && yourCash > 0) {
            const draw = Math.min(deficit, yourCash);
            annualDrawdownCash += draw;
            deficit -= draw;
            yourCash -= draw;
          }
          if (deficit > 0 && wifeCash > 0) {
            const draw = Math.min(deficit, wifeCash);
            annualDrawdownCash += draw;
            deficit -= draw;
            wifeCash -= draw;
          }
        }
      }

      // Apply monthly growth at the end of the month
      const startPreTax = yourPreTax + wifePreTax;
      const startRoth = yourRoth + wifeRoth;
      const startTaxable = yourTaxable + wifeTaxable;

      yourTaxable = yourTaxable * (1 + monthlyTaxableRate);
      yourBasis = Math.max(0, yourBasis);
      yourPreTax = yourPreTax * (1 + monthlyPreTaxRate);
      yourRoth = yourRoth * (1 + monthlyRothRate);

      const yourInterest = youDeceased ? 0 : yourCash * monthlyCashRate;
      annualYourInterest += yourInterest;
      yourCash = yourCash + yourInterest;

      wifeTaxable = wifeTaxable * (1 + monthlyTaxableRate);
      wifeBasis = Math.max(0, wifeBasis);
      wifePreTax = wifePreTax * (1 + monthlyPreTaxRate);
      wifeRoth = wifeRoth * (1 + monthlyRothRate);

      const wifeInterest = wifeDeceased ? 0 : wifeCash * monthlyCashRate;
      annualWifeInterest += wifeInterest;
      wifeCash = wifeCash + wifeInterest;

      // Unspent intra-year cash buffer and dividend float earns monthly cash yield
      let bufferInterest = 0;
      if (annualCashBuffer > 0 && monthlyCashRate > 0) {
        bufferInterest = annualCashBuffer * monthlyCashRate;
        annualCashBuffer += bufferInterest;
        if (!youDeceased) {
          annualYourInterest += bufferInterest;
        } else if (!wifeDeceased && !inputs.isSingleFiler) {
          annualWifeInterest += bufferInterest;
        }
      }

      const monthlyPreTaxGain = (yourPreTax + wifePreTax) - startPreTax;
      const monthlyRothGain = (yourRoth + wifeRoth) - startRoth;
      const monthlyTaxableGain = (yourTaxable + wifeTaxable) - startTaxable;
      const monthlyDivGain = monthlyYourDividends + monthlyWifeDividends;
      const monthlyIntGain = yourInterest + wifeInterest + bufferInterest;
      const totalMonthlyInvestmentReturn = monthlyPreTaxGain + monthlyRothGain + monthlyTaxableGain + monthlyDivGain + monthlyIntGain;

      if (inputs.charitySettings?.enabled && totalMonthlyInvestmentReturn > 0) {
        const targetRate = inputs.charitySettings.growthPercentage ?? 0.10;
        titheReserveBank += targetRate * totalMonthlyInvestmentReturn;
      }

      annualPreTaxGrowth += monthlyPreTaxGain;
      annualRothGrowth += monthlyRothGain;
      annualTaxableGrowth += monthlyTaxableGain;
    }

    // ---------------------------------------------------------
    // Post-Compounding Year-End Settlement (Month 11 true-up)
    // ---------------------------------------------------------

    // Taxable RMD income is the cash actually distributed. QCDs satisfy the RMD dollar-for-dollar and
    // never reach taxable income, and an account that ran dry mid-year cannot be taxed on money it
    // never paid out.
    const taxableYourRMD = annualYourRmdDraw;
    const taxableWifeRMD = annualWifeRmdDraw;
    const taxableCombinedRMD = taxableYourRMD + taxableWifeRMD;

    // 1. Fill-to-Target Roth Conversion (executed with full hindsight of realized income/gains)
    if (year >= startYear && year <= endYear && inputs.rothConversionStrategy === 'fill-to-target' && inputs.rothConversionTargetValue !== null) {
      const presetInfo = getTargetPresetInfo(inputs.rothConversionTargetValue);
      const isBracketTarget = presetInfo?.type === 'bracket';

      const totalDividendsRealized = annualYourDividends + annualWifeDividends;
      const qualifiedDividendsRealized = totalDividendsRealized * (1 - taxableNonQualifiedPortion);
      const ordinaryDividendsRealized = totalDividendsRealized * taxableNonQualifiedPortion;
      const currentCapitalGains = annualCapitalGainsTriggered + qualifiedDividendsRealized;
      const currentTradDraw = annualYourTradDraw + annualWifeTradDraw;
      const currentInterest = annualYourInterest + annualWifeInterest;
      const currentBaselineOrdinary = (annualYourSalary + annualWifeSalary - annualTotal401k) +
        taxableCombinedRMD + ordinaryDividendsRealized + currentInterest + currentTradDraw;

      const midAgedFilerCount = countAgedFilers(isSingle, !!inputs.isSingleFiler, yourAge, wifeAge, youDeceased);
      // State tax depends on the conversion being sized, so estimate it at each candidate AGI.
      const midTotalSS = annualYourSS + annualWifeSS;
      const midPensionExclusion = calculatePensionExclusion(activeState, [
        { age: yourAge, isAlive: !youDeceased, socialSecurityBenefit: annualYourSS, eligibleDistributions: taxableYourRMD + annualYourTradDraw },
        { age: wifeAge, isAlive: !wifeDeceased, socialSecurityBenefit: annualWifeSS, eligibleDistributions: taxableWifeRMD + annualWifeTradDraw },
      ], cpiFactor);
      const deductionAtAGI = (agi: number): number => {
        let taxableSSAtAGI = 0;
        for (let i = 0; i < TARGET_AGI_DEDUCTION_ITERATIONS; i++) {
          taxableSSAtAGI = calculateTaxableSS(midTotalSS, Math.max(0, agi - taxableSSAtAGI), isSingle);
        }
        const midStateTax = calculateStateAndLocalTax(
          activeState,
          {
            fedAGI: agi,
            taxableSS: taxableSSAtAGI,
            isSingle,
            cpiFactor,
            taxYear: year,
            agedFilerCount: midAgedFilerCount,
            pensionExclusion: midPensionExclusion,
            ordinaryIncome: Math.max(0, agi - currentCapitalGains),
            capitalGains: currentCapitalGains,
            retirementDistributions: Math.max(0, agi - taxableSSAtAGI - currentCapitalGains),
          },
          effectiveLocalRate
        ).totalTax;
        return calculateFederalDeduction({
          year,
          isSingle,
          federal,
          agedFilerCount: midAgedFilerCount,
          fedAGI: agi,
          stateIncomeTax: midStateTax,
          propertyTax: saltEligiblePropertyTaxNominal,
          nonQcdTithe: annualNonQcdTithe,
        }).totalDeduction;
      };

      let targetAGI: number;
      if (isBracketTarget && presetInfo) {
        const targetTaxable = (isSingle ? presetInfo.singleBase : presetInfo.jointBase) * presetIndexFactor(presetInfo, cpiFactor, federal.indexFactor);
        // The deduction itself depends on AGI (senior phase-out, SALT phase-down, charity floor), so
        // iterate until the target AGI and the deduction taken at that AGI agree.
        targetAGI = targetTaxable + deductionAtAGI(currentBaselineOrdinary + currentCapitalGains);
        for (let iter = 0; iter < TARGET_AGI_DEDUCTION_ITERATIONS; iter++) {
          targetAGI = targetTaxable + deductionAtAGI(targetAGI);
        }
      } else if (presetInfo) {
        // An IRMAA tier preset aims at the limit in force when this MAGI is judged, two years on
        const irmaaTargetMAGI = getIrmaaPresetTargetMAGI(presetInfo, {
          year,
          isSingle,
          cpiFactor,
          simStartYear,
          cpiRate: inputs.growthAssumptions.cpiInflationRate,
          healthcareRate: inputs.growthAssumptions.healthcareInflationRate,
        });
        const targetMAGI = irmaaTargetMAGI ??
          (isSingle ? presetInfo.singleBase : presetInfo.jointBase) * presetIndexFactor(presetInfo, cpiFactor, federal.indexFactor);
        targetAGI = targetMAGI;
      } else {
        targetAGI = inputs.rothConversionTargetValue * cpiFactor;
      }

      targetConversion = solveRothConversionForTargetAGI(
        targetAGI,
        currentBaselineOrdinary,
        currentCapitalGains,
        annualYourSS + annualWifeSS,
        isSingle
      );

      // Bucket 1 Liquidity Constraint
      if (targetConversion > 0) {
        const estLiving = baseLivingExpensesAnnual * cpiFactor;
        const reserveFloor = (targetRunwayMonths / 12) * estLiving;
        const totalTaxable = (yourCash + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeCash)) +
          (yourTaxable + (wifeDeceased ? 0 : wifeTaxable));

        const estPensionExcl = calculatePensionExclusion(activeState, [
          { age: yourAge, isAlive: !youDeceased, socialSecurityBenefit: annualYourSS, eligibleDistributions: taxableYourRMD + annualYourTradDraw },
          { age: wifeAge, isAlive: !wifeDeceased, socialSecurityBenefit: annualWifeSS, eligibleDistributions: taxableWifeRMD + annualWifeTradDraw },
        ], cpiFactor);

        targetConversion = applyBucketLiquidityConstraintToConversion(
          targetConversion,
          totalTaxable,
          reserveFloor,
          currentBaselineOrdinary,
          currentCapitalGains,
          annualYourSS + annualWifeSS,
          isSingle,
          cpiFactor,
          { year, agedFilerCount: midAgedFilerCount, propertyTax: saltEligiblePropertyTaxNominal, federal },
          annualNonQcdTithe,
          activeState,
          estPensionExcl,
          effectiveLocalRate
        );
      }

      if (targetConversion > 0) {
        const totalAvailablePreTax = isSoleSurvivorWife ? wifePreTax : isSoleSurvivorYou ? yourPreTax : (yourPreTax + (wifeDeceased ? 0 : wifePreTax));
        if (targetConversion > totalAvailablePreTax + 0.01) {
          isRothConversionCapped = true;
          rothConversionShortfall = Math.max(0, targetConversion - totalAvailablePreTax);
          targetConversion = totalAvailablePreTax;
        } else {
          isRothConversionCapped = false;
        }

        if (isSoleSurvivorWife) {
          wifeConverted = Math.min(targetConversion, wifePreTax);
          wifePreTax -= wifeConverted;
          wifeRoth += wifeConverted;
        } else if (isSoleSurvivorYou) {
          yourConverted = Math.min(targetConversion, yourPreTax);
          yourPreTax -= yourConverted;
          yourRoth += yourConverted;
        } else {
          // The year's RMDs were already drawn monthly, so the remaining balances are fully convertible.
          const split = splitRothConversion(
            targetConversion,
            youDeceased ? 0 : yourPreTax,
            wifeDeceased ? 0 : wifePreTax,
            inputs.rothConversionSourceMode,
            inputs.rothConversionYourSharePercent
          );
          yourConverted += split.your;
          yourPreTax -= split.your;
          yourRoth += split.your;
          wifeConverted += split.wife;
          wifePreTax -= split.wife;
          wifeRoth += split.wife;
        }
      }
      combinedRothConversion = yourConverted + wifeConverted;
    }

    // 2. Compute Exact Final Taxes
    const totalSS = annualYourSS + annualWifeSS;
    const grossSalary = annualYourSalary + annualWifeSalary;
    const taxableSalary = Math.max(0, grossSalary - annualTotal401k);
    const rmd = taxableCombinedRMD;
    const rothConv = combinedRothConversion;
    const tradDraw = annualYourTradDraw + annualWifeTradDraw;
    const totalDividends = annualYourDividends + annualWifeDividends;
    const ordinaryDividends = totalDividends * taxableNonQualifiedPortion;
    const qualifiedDividends = totalDividends * (1 - taxableNonQualifiedPortion);
    const totalCashInterest = annualYourInterest + annualWifeInterest;

    // A net capital loss offsets a limited amount of ordinary income; the rest carries forward
    const capitalLossOrdinaryOffset = Math.min(annualNetCapitalLoss, CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT);
    capitalLossCarryforward = annualNetCapitalLoss - capitalLossOrdinaryOffset;

    const nonSSOrdinary = taxableSalary + rmd + rothConv + ordinaryDividends + totalCashInterest + tradDraw - capitalLossOrdinaryOffset;
    const capitalGains = annualCapitalGainsTriggered + qualifiedDividends;
    const otherAGI = nonSSOrdinary + capitalGains;
    const taxableSS = calculateTaxableSS(totalSS, otherAGI, isSingle);
    const fedAGI = nonSSOrdinary + taxableSS + capitalGains;

    const agedFilerCountFinal = countAgedFilers(isSingle, !!inputs.isSingleFiler, yourAge, wifeAge, youDeceased);

    const pensionExclusionFinal = calculatePensionExclusion(activeState, [
      { age: yourAge, isAlive: !youDeceased, socialSecurityBenefit: annualYourSS, eligibleDistributions: taxableYourRMD + annualYourTradDraw },
      { age: wifeAge, isAlive: !wifeDeceased, socialSecurityBenefit: annualWifeSS, eligibleDistributions: taxableWifeRMD + annualWifeTradDraw },
    ], cpiFactor);

    const stateTaxResult = calculateStateAndLocalTax(
      activeState,
      {
        fedAGI,
        taxableSS,
        isSingle,
        cpiFactor,
        taxYear: year,
        agedFilerCount: agedFilerCountFinal,
        pensionExclusion: pensionExclusionFinal,
        ordinaryIncome: Math.max(0, fedAGI - capitalGains),
        capitalGains,
        retirementDistributions: taxableYourRMD + taxableWifeRMD + annualYourTradDraw + annualWifeTradDraw + combinedRothConversion,
      },
      effectiveLocalRate
    );
    const stateIncomeTax = stateTaxResult.totalTax;

    const { totalDeduction: stdDeduction } = calculateFederalDeduction({
      year,
      isSingle,
      federal,
      agedFilerCount: agedFilerCountFinal,
      fedAGI,
      stateIncomeTax,
      propertyTax: saltEligiblePropertyTaxNominal,
      nonQcdTithe: annualNonQcdTithe,
    });

    const taxableOrdinary = Math.max(0, fedAGI - capitalGains - stdDeduction);
    const { totalTax: fedBaseTax } = calculateFedTaxWithLTCG(taxableOrdinary, capitalGains, isSingle, federal);
    let fedIncomeTax = fedBaseTax;

    const niitThreshold = isSingle ? STATUTORY_NIIT_THRESHOLD_SINGLE : STATUTORY_NIIT_THRESHOLD_MFJ;
    const excessMAGI = Math.max(0, fedAGI - niitThreshold);
    // Net investment income includes taxable interest (cash), not just gains and dividends
    const netInvestmentIncome = annualCapitalGainsTriggered + totalDividends + totalCashInterest;
    const niitBase = Math.min(netInvestmentIncome, excessMAGI);
    const niitTax = niitBase * STATUTORY_NIIT_RATE;
    fedIncomeTax += niitTax;

    const totalTaxBill = fedIncomeTax + stateIncomeTax;

    // 3. Settle Net Tax Due / Refund
    const totalTaxesPaidDuringYear = annualTotalTaxWithholding + quarterlyEstimatedTaxesPaid;
    const netTaxSettlement = totalTaxBill - totalTaxesPaidDuringYear;

    if (netTaxSettlement > 0) {
      let deficit = netTaxSettlement;
      // Step 0: Buffer
      if (annualCashBuffer > 0) {
        const draw = Math.min(deficit, annualCashBuffer);
        annualCashBuffer -= draw;
        deficit -= draw;
      }
      // Step 1: Cash savings (in bear markets per last year's return, pay from cash first; otherwise protect minCashReserveTarget floor)
      if (deficit > 0) {
        const currentTotalCash = (youDeceased ? 0 : yourCash) + (wifeDeceased || inputs.isSingleFiler ? 0 : wifeCash);
        const availableCashForDraw = isBearMarket ? currentTotalCash : Math.max(0, currentTotalCash - minCashReserveTarget);
        if (availableCashForDraw > 0) {
          if (!youDeceased && yourCash > 0) {
            const draw = Math.min(deficit, availableCashForDraw, yourCash);
            annualDrawdownCash += draw;
            deficit -= draw;
            yourCash -= draw;
          }
          if (deficit > 0 && !wifeDeceased && wifeCash > 0) {
            const remAvail = isBearMarket ? wifeCash : Math.max(0, (yourCash + wifeCash) - minCashReserveTarget);
            const draw = Math.min(deficit, remAvail, wifeCash);
            annualDrawdownCash += draw;
            deficit -= draw;
            wifeCash -= draw;
          }
        }
      }
      // Step 2: Brokerage (realized gains are taxed next year as prior-year tax-funding income)
      if (deficit > 0) {
        if (!youDeceased && yourTaxable > 0) {
          const draw = Math.min(deficit, yourTaxable);
          const basisRatio = yourTaxable > 0 ? (yourBasis / yourTaxable) : 0;
          carriedTaxFundingGains += draw * (1 - basisRatio);
          annualDrawdownTaxable += draw;
          deficit -= draw;
          yourTaxable -= draw;
          yourBasis -= draw * basisRatio;
        }
        if (deficit > 0 && wifeTaxable > 0) {
          const draw = Math.min(deficit, wifeTaxable);
          const basisRatio = wifeTaxable > 0 ? (wifeBasis / wifeTaxable) : 0;
          carriedTaxFundingGains += draw * (1 - basisRatio);
          annualDrawdownTaxable += draw;
          deficit -= draw;
          wifeTaxable -= draw;
          wifeBasis -= draw * basisRatio;
        }
      }
      // Step 3: Discretionary Pre-Tax (draws are taxed next year as prior-year tax-funding income)
      if (deficit > 0) {
        if (!youDeceased && yourPreTax > 0) {
          const draw = Math.min(deficit, yourPreTax);
          carriedYourTaxFundingDraw += draw;
          annualDrawdownPreTax += draw;
          deficit -= draw;
          yourPreTax -= draw;
        }
        if (deficit > 0 && !wifeDeceased && wifePreTax > 0) {
          const draw = Math.min(deficit, wifePreTax);
          carriedWifeTaxFundingDraw += draw;
          annualDrawdownPreTax += draw;
          deficit -= draw;
          wifePreTax -= draw;
        }
      }
      // Step 4: Roth
      if (deficit > 0) {
        if (!youDeceased && yourRoth > 0) {
          const draw = Math.min(deficit, yourRoth);
          annualDrawdownRoth += draw;
          deficit -= draw;
          yourRoth -= draw;
        }
        if (deficit > 0 && wifeRoth > 0) {
          const draw = Math.min(deficit, wifeRoth);
          annualDrawdownRoth += draw;
          deficit -= draw;
          wifeRoth -= draw;
        }
      }
      // Step 5: Core Emergency Cash Fallback
      if (deficit > 0) {
        if (!youDeceased && yourCash > 0) {
          const draw = Math.min(deficit, yourCash);
          annualDrawdownCash += draw;
          deficit -= draw;
          yourCash -= draw;
        }
        if (deficit > 0 && wifeCash > 0) {
          const draw = Math.min(deficit, wifeCash);
          annualDrawdownCash += draw;
          deficit -= draw;
          wifeCash -= draw;
        }
      }
    } else if (netTaxSettlement < 0) {
      // Overpayment refund credited to buffer
      annualCashBuffer += (-netTaxSettlement);
    }

    // An actual-record year is reconciled to real balances and real tax below, so its simulated
    // settlement funding never happened and must not create taxable income next year.
    if (actualRec) {
      carriedTaxFundingGains = 0;
      carriedYourTaxFundingDraw = 0;
      carriedWifeTaxFundingDraw = 0;
    }

    // 4. Sweep remaining unspent annual surplus into Taxable Brokerage
    let reinvestedSurplus = 0;
    if (annualCashBuffer > 0) {
      reinvestedSurplus = annualCashBuffer;
      if (youDeceased && !wifeDeceased && !inputs.isSingleFiler) {
        wifeTaxable += annualCashBuffer;
        wifeBasis += annualCashBuffer;
      } else if (inputs.isSingleFiler || wifeDeceased) {
        yourTaxable += annualCashBuffer;
        yourBasis += annualCashBuffer;
      } else {
        const half = annualCashBuffer / 2;
        yourTaxable += half;
        yourBasis += half;
        wifeTaxable += half;
        wifeBasis += half;
      }
      annualCashBuffer = 0;
    }

    // Balance reconciliation overrides if this year is an actual record
    if (actualRec) {
      if (actualRec.endYourPreTaxIRA !== undefined && actualRec.endYourPreTaxIRA !== null) yourPreTax = actualRec.endYourPreTaxIRA;
      if (actualRec.endYourRothIRA !== undefined && actualRec.endYourRothIRA !== null) yourRoth = actualRec.endYourRothIRA;
      if (actualRec.endYourTaxableBrokerage !== undefined && actualRec.endYourTaxableBrokerage !== null) yourTaxable = actualRec.endYourTaxableBrokerage;
      if (actualRec.endYourTaxableBasis !== undefined && actualRec.endYourTaxableBasis !== null) yourBasis = actualRec.endYourTaxableBasis;
      if (actualRec.endYourCash !== undefined && actualRec.endYourCash !== null) yourCash = actualRec.endYourCash;

      if (actualRec.endWifePreTaxIRA !== undefined && actualRec.endWifePreTaxIRA !== null) wifePreTax = actualRec.endWifePreTaxIRA;
      if (actualRec.endWifeRothIRA !== undefined && actualRec.endWifeRothIRA !== null) wifeRoth = actualRec.endWifeRothIRA;
      if (actualRec.endWifeTaxableBrokerage !== undefined && actualRec.endWifeTaxableBrokerage !== null) wifeTaxable = actualRec.endWifeTaxableBrokerage;
      if (actualRec.endWifeTaxableBasis !== undefined && actualRec.endWifeTaxableBasis !== null) wifeBasis = actualRec.endWifeTaxableBasis;
      if (actualRec.endWifeCash !== undefined && actualRec.endWifeCash !== null) wifeCash = actualRec.endWifeCash;
    }

    // Negative checking safety
    if (yourTaxable < 0.01) { yourTaxable = 0; yourBasis = 0; }
    if (yourPreTax < 0.01) yourPreTax = 0;
    if (yourRoth < 0.01) yourRoth = 0;
    if (yourCash < 0.01) yourCash = 0;
    if (wifeTaxable < 0.01) { wifeTaxable = 0; wifeBasis = 0; }
    if (wifePreTax < 0.01) wifePreTax = 0;
    if (wifeRoth < 0.01) wifeRoth = 0;
    if (wifeCash < 0.01) wifeCash = 0;

    const totalPortfolioValue = yourTaxable + yourPreTax + yourRoth + yourCash + wifeTaxable + wifePreTax + wifeRoth + wifeCash;
    const portfolioGrowth = annualPreTaxGrowth + annualRothGrowth + annualTaxableGrowth + totalDividends + totalCashInterest;

    const plannedHealthcarePremiums = annualPlannedPremiums + annualMedicareSurcharges;
    if (actualRec?.irmaaSurcharges !== undefined && actualRec?.irmaaSurcharges !== null) {
      annualMedicareSurcharges = actualRec.irmaaSurcharges;
    }

    const magi = (actualRec?.magi !== undefined && actualRec?.magi !== null) ? actualRec.magi : fedAGI;
    drawdownCash = annualDrawdownCash;
    drawdownTaxable = annualDrawdownTaxable;
    drawdownPreTax = annualDrawdownPreTax;
    drawdownRoth = annualDrawdownRoth;
    capitalGainsTriggered = annualCapitalGainsTriggered;

    let qcdTaxSavings = 0;
    if (annualQcdAmount > 0) {
      const marginalFedRate = fedAGI > (isSingle ? 100000 * cpiFactor : 200000 * cpiFactor) ? 0.22 : 0.12;
      const qcdProfile = getStateTaxProfile(activeState);
      const stateRate = qcdProfile?.hasIncomeTax ? (qcdProfile.effectiveTaxRateEstimate + effectiveLocalRate) : (effectiveLocalRate > 0 ? effectiveLocalRate : 0);
      qcdTaxSavings = annualQcdAmount * (marginalFedRate + stateRate);
    }

    let finalTotalTax = fedIncomeTax + stateIncomeTax;
    let finalFedTax = fedIncomeTax;
    let finalStateTax = stateIncomeTax;
    if (actualRec?.totalIncomeTax !== undefined && actualRec?.totalIncomeTax !== null) {
      finalTotalTax = actualRec.totalIncomeTax;
      finalFedTax = actualRec.totalIncomeTax;
      finalStateTax = 0;
    }

    const charitableTithe = annualQcdAmount + annualNonQcdTithe;
    const qcdAmount = annualQcdAmount;
    nonQcdTithe = annualNonQcdTithe;

    const totalExpenses = annualLivingExpenses + nonQcdTithe + finalTotalTax + annualMedicareStandardAmounts + annualMedicareSurcharges + annualPreMedicarePremium;
    const incomeInflow = totalSS + taxableCombinedRMD + grossSalary + totalDividends;
    const deficit = Math.max(0, totalExpenses - incomeInflow);
    const netTakeHomeSalary = Math.max(0, grossSalary - annualTotal401k - annualTotalFICA - annualTotalTaxWithholding);

    // Guardrails calculation
    const plannedLivingExpenses = (plannedBaseLivingExpensesAnnual + oneTimeCosts) * cpiFactor + plannedHealthcareOOP;
    // Healthcare-inclusive spending scope: living + out-of-pocket + premiums + IRMAA (taxes excluded)
    const plannedTotalSpending = plannedLivingExpenses + plannedHealthcarePremiums;
    const modeledTotalSpending = annualLivingExpenses + annualPreMedicarePremium + annualMedicareStandardAmounts + annualMedicareSurcharges;
    // When expenses are logged for the year, their total is the single source of truth for actual spending
    const totalSpending = actualRec?.loggedTotalSpending ?? modeledTotalSpending;
    const hasActualSpendRecorded = Boolean(actualRec && (
      (actualRec.totalLivingExpenses !== undefined && actualRec.totalLivingExpenses !== null) ||
      (actualRec.healthcareOOP !== undefined && actualRec.healthcareOOP !== null)
    ));
    const spendingVariance = hasActualSpendRecorded
      ? (plannedTotalSpending - totalSpending)
      : 0;
    const modeledGrowthRate = (preTaxEquityPortion * inputs.growthAssumptions.equityReturnRate) + ((1 - preTaxEquityPortion) * inputs.growthAssumptions.fixedIncomeReturnRate);
    const startYearPortfolio = (ledger.length > 0) ? ledger[ledger.length - 1].totalPortfolioValue : (
      (inputs.portfolio.yourPreTaxIRA || 0) + (inputs.portfolio.yourRothIRA || 0) + (inputs.portfolio.yourTaxableBrokerage || 0) + (inputs.portfolio.yourCash || 0) +
      (inputs.isSingleFiler ? 0 : ((inputs.portfolio.wifePreTaxIRA || 0) + (inputs.portfolio.wifeRothIRA || 0) + (inputs.portfolio.wifeTaxableBrokerage || 0) + (inputs.portfolio.wifeCash || 0)))
    );
    const estimatedBaselineGrowth = startYearPortfolio * modeledGrowthRate;
    const surplusGrowth = Math.max(0, portfolioGrowth - estimatedBaselineGrowth);
    const marketSurplusShare = (inputs.guardrailSettings?.marketSurplusSharePct ?? 0.10) * surplusGrowth;
    const actualSurplusGap = actualRec ? (spendingVariance + marketSurplusShare) : 0;
    const upperGuardrailLimit = plannedTotalSpending * (1 + (inputs.guardrailSettings?.upperGuardrailPct ?? 0.15));
    const lowerGuardrailLimit = plannedTotalSpending * (1 - (inputs.guardrailSettings?.lowerGuardrailPct ?? 0.15));
    const permittedSpendingBonus = actualRec ? Math.min(Math.max(0, actualSurplusGap), upperGuardrailLimit - plannedTotalSpending) : 0;

    ledger.push({
      year,
      yourAge,
      wifeAge,
      yourSS: annualYourSS,
      wifeSS: annualWifeSS,
      yourRMD: taxableYourRMD,
      wifeRMD: taxableWifeRMD,
      yourSalary: annualYourSalary,
      wifeSalary: annualWifeSalary,
      employee401kContribution: annualTotal401k,
      ficaTaxesPaid: annualTotalFICA,
      incomeTaxWithheld: annualTotalTaxWithholding,
      quarterlyEstimatedTaxesPaid,
      netTakeHomeSalary,
      reinvestedSurplus,
      capitalGainsTriggered,
      intentionalRothConversion: combinedRothConversion,
      requestedCustomRothConversion: requestedCustomAmount,
      isRothConversionCapped,
      rothConversionShortfall,
      otherTaxableIncome: annualYourTradDraw + annualWifeTradDraw,
      priorYearTaxFundingGains,
      capitalLossCarryforward,
      priorYearTaxFundingPreTaxDraw,
      magi,
      fedAGI,
      standardDeduction: stdDeduction,
      isSingleReturn: isSingle,
      irmaaUsesSingleTiers,
      taxableIncome: Math.max(0, fedAGI - stdDeduction),
      fedIncomeTax: finalFedTax,
      stateIncomeTax: finalStateTax,
      totalIncomeTax: finalTotalTax,
      niitTax,
      taxableSS,
      taxableDividends: totalDividends,
      qualifiedDividends,
      taxableInterest: totalCashInterest,
      cpiFactor,
      federalIndexFactor: federal.indexFactor,
      ssPaymentLevel,
      activeState,
      activeCounty,
      effectiveLocalTaxRate: effectiveLocalRate,
      magiTwoYearsAgo,
      rawLookbackMAGI,
      isSSA44Applied,
      surchargeTier,
      yourPartBSurcharge: yourMedicareMonthCount > 0 && !isYouWorkingDec ? yourPartBSurcharge : 0,
      yourPartDSurcharge: yourMedicareMonthCount > 0 && !isYouWorkingDec ? yourPartDSurcharge : 0,
      wifePartBSurcharge: wifeMedicareMonthCount > 0 && !isWifeWorkingDec ? wifePartBSurcharge : 0,
      wifePartDSurcharge: wifeMedicareMonthCount > 0 && !isWifeWorkingDec ? wifePartDSurcharge : 0,
      combinedSurchargeMonthly: (yourMedicareMonthCount > 0 && !isYouWorkingDec ? yourPartBSurcharge + yourPartDSurcharge : 0) + (wifeMedicareMonthCount > 0 && !isWifeWorkingDec ? wifePartBSurcharge + wifePartDSurcharge : 0),
      combinedSurchargeAnnual: annualMedicareSurcharges,
      livingExpenses: annualLivingExpenses,
      plannedBaseLivingExpenses: (plannedBaseLivingExpensesAnnual + oneTimeCosts) * cpiFactor,
      plannedLivingExpenses,
      plannedHealthcarePremiums,
      plannedTotalSpending,
      totalSpending,
      healthcareOOP: annualHealthcareOOP,
      plannedHealthcareOOP,
      medicareBasePremiums: annualMedicareStandardAmounts,
      preMedicareHealthcareCost: annualPreMedicarePremium,
      totalExpenses,
      incomeInflow,
      deficit,
      drawdownTaxable,
      drawdownPreTax,
      drawdownRoth,
      drawdownCash,
      portfolioGrowth,
      charitableTithe,
      qcdAmount,
      nonQcdTithe,
      qcdTaxSavings,
      titheReserveBank,
      endYourPreTaxIRA: yourPreTax,
      endYourRothIRA: yourRoth,
      endYourTaxableBrokerage: yourTaxable,
      endYourTaxableBasis: yourBasis,
      endYourCash: yourCash,
      endWifePreTaxIRA: wifePreTax,
      endWifeRothIRA: wifeRoth,
      endWifeTaxableBrokerage: wifeTaxable,
      endWifeTaxableBasis: wifeBasis,
      endWifeCash: wifeCash,
      totalPortfolioValue,
      isActual: Boolean(actualRec),
      isBridged: Boolean(isBridged),
      actualSurplusGap,
      guardrailUpperLimit: upperGuardrailLimit,
      guardrailLowerLimit: lowerGuardrailLimit,
      permittedSpendingBonus,
    });

    // This year's return becomes next year's observable bear-market signal
    priorYearEquityRate = equityRate;
  }

  return ledger;
}
