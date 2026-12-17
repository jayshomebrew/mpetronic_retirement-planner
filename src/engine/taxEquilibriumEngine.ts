import { AppStateInputs, SimulationResultRow, LockedReturnSequence, getSimulationStartYear } from '../types';
import { getIrmaaTiersForRow, runRetirementSimulation } from './simulationEngine';
import {
  STATUTORY_NIIT_RATE,
  STATUTORY_NIIT_THRESHOLD_SINGLE,
  STATUTORY_NIIT_THRESHOLD_MFJ,
  STATUTORY_MAX_TAXABLE_SS_PORTION,
  STATUTORY_SS_TORPEDO_MULTIPLIER,
  STATUTORY_IRMAA_LOOKBACK_YEARS,
  STATUTORY_MEDICARE_ELIGIBILITY_AGE,
} from './taxRates';
import { getStateTaxProfile } from './stateTaxRegistry';
import { getFederalRules } from './federalTaxRules';

/**
 * Conversion Search Step Sizes for Coarse-to-Fine Convergence
 */
export const COARSE_CONVERSION_STEP = 10000;
export const MEDIUM_CONVERSION_STEP = 2500;
export const FINE_CONVERSION_STEP = 1000;
export const CONVERGENCE_TEST_STEPS = [
  COARSE_CONVERSION_STEP,
  MEDIUM_CONVERSION_STEP,
  FINE_CONVERSION_STEP,
] as const;

/**
 * Heuristic threshold for detecting an IRMAA cliff jump in marginal effective rate (30% additional drag)
 */
export const IRMAA_CLIFF_DRAG_DETECTION_THRESHOLD = 0.30;

/**
 * Default fallback rates and timeline parameters
 */
export const DEFAULT_TAX_EQUILIBRIUM_FLOOR_RATE = getFederalRules().brackets.mfj[1].rate; // 12% bracket rate
export const DEFAULT_AVERAGE_BENCHMARK_RATE = getFederalRules().brackets.mfj[2].rate; // 22% bracket rate
export const DEFAULT_ESTIMATED_STATE_INCOME_TAX_RATE = 0.05;
export const DEFAULT_SAFETY_RUNWAY_MONTHS = 6;
export const MONTHS_PER_YEAR = 12;
export const DEFAULT_CONVERSION_WINDOW_START_OFFSET_YEARS = 1;
export const DEFAULT_CONVERSION_WINDOW_DURATION_YEARS = 8;

export type TELimitingFactor =
  | 'Matched Future TE Benchmark'
  | 'IRMAA Cliff Boundary'
  | 'Capital Gains 0% Threshold'
  | 'Bracket Boundary'
  | 'Capped by Cash Reserves'
  | 'Pre-Tax IRA Depleted'
  | 'Conversion Window Complete';

export interface YearlyTaxEquilibriumPoint {
  year: number;
  yourAge: number;
  wifeAge: number;
  baseOrdinaryIncome: number;
  realizedGains: number;
  optimalConversion: number;
  marginalRate: number; // Marginal effective tax + IRMAA rate on the last conversion dollar
  futureBenchmarkRate: number; // Hurdle rate at this iteration
  limitingFactor: TELimitingFactor;
  limitingTier?: number; // Specific Medicare IRMAA tier number (e.g. 1, 2, 3...) when limited by IRMAA
  limitingThreshold?: number; // MAGI ceiling threshold for the limiting IRMAA tier
  limitingDetail?: string; // Clear human-readable explanation of why conversions stopped
  projectedAnnualTax: number;
  projectedAnnualIRMAA: number;
}

export interface TaxEquilibriumResult {
  schedule: Record<number, number>; // year -> conversion amount
  yearlyDetails: YearlyTaxEquilibriumPoint[];
  averageBenchmarkRate: number;
  lifetimeImpact: {
    baselineLifetimeTaxes: number;
    optimizedLifetimeTaxes: number;
    lifetimeTaxSavings: number;
    baselineFirstRMD: number;
    optimizedFirstRMD: number;
    firstRMDDelta: number;
    baselineEndingEstate: number;
    optimizedEndingEstate: number;
    endingEstateDelta: number;
  };
}

/**
 * Calculates the dynamic weighted-average marginal tax cost of forced RMDs across all future RMD years.
 * Evaluates:
 * - Top federal tax bracket for taxable income
 * - Social Security "tax torpedo" multiplier (up to 1.85x if in the 85% phase-in zone)
 * - State and local income taxes
 * - Net Investment Income Tax (NIIT) impact
 * - Single-filer tax brackets during survivor years
 */
export function calculateDynamicRMDHurdleRate(ledger: SimulationResultRow[], currentState: string): number {
  const rmdRows = ledger.filter((r) => (r.yourRMD ?? 0) > 0 || (r.wifeRMD ?? 0) > 0);
  if (rmdRows.length === 0) {
    return DEFAULT_TAX_EQUILIBRIUM_FLOOR_RATE;
  }

  const stateProfile = getStateTaxProfile(currentState);
  const baseStateRate = stateProfile?.hasIncomeTax ? (stateProfile.effectiveTaxRateEstimate || DEFAULT_ESTIMATED_STATE_INCOME_TAX_RATE) : 0;

  let totalWeightedRate = 0;
  let totalRMDVolume = 0;

  for (const row of rmdRows) {
    const annualRMD = (row.yourRMD ?? 0) + (row.wifeRMD ?? 0);
    if (annualRMD <= 0) continue;

    const federalRules = getFederalRules(row.year);
    const isSingle = row.isSingleReturn;
    const brackets = isSingle ? federalRules.brackets.single : federalRules.brackets.mfj;
    // Ledger values are nominal future dollars, so bracket limits must be inflated to match.
    // Capital gains and qualified dividends sit on top of ordinary income and use preferential
    // rates, so they are excluded from the base used to find the ordinary marginal bracket.
    const cpiFactor = row.federalIndexFactor ?? (row.cpiFactor || 1);
    const preferentialIncome = (row.capitalGainsTriggered ?? 0) + (row.qualifiedDividends ?? 0);
    const ordinaryTaxableIncome = Math.max(0, (row.taxableIncome || 0) - preferentialIncome);

    // Find marginal federal bracket for top ordinary dollar
    let fedRate = brackets[0].rate;
    for (const b of brackets) {
      if (ordinaryTaxableIncome <= b.limit * cpiFactor) {
        fedRate = b.rate;
        break;
      }
    }

    // Social Security tax torpedo check:
    // If Social Security is being collected and is not yet at statutory max (85%) taxed,
    // each additional $1 of ordinary income adds up to $0.85 of taxable Social Security,
    // multiplying the federal marginal tax rate by 1.85!
    const totalSS = (row.yourSS ?? 0) + (row.wifeSS ?? 0);
    const taxableSS = row.taxableSS ?? 0;
    // Only the part of the RMD that lands inside the SS phase-in zone triggers the torpedo; each
    // extra ordinary dollar there makes STATUTORY_MAX_TAXABLE_SS_PORTION of a dollar of SS taxable.
    let ssMultiplier = 1.0;
    if (totalSS > 0) {
      const remainingTaxableSS = Math.max(0, STATUTORY_MAX_TAXABLE_SS_PORTION * totalSS - taxableSS);
      const phaseInHeadroom = remainingTaxableSS / STATUTORY_MAX_TAXABLE_SS_PORTION;
      const torpedoShare = Math.min(1, phaseInHeadroom / annualRMD);
      ssMultiplier = 1 + (STATUTORY_SS_TORPEDO_MULTIPLIER - 1) * torpedoShare;
    }

    const effectiveFedRate = fedRate * ssMultiplier;
    const effectiveLocal = row.effectiveLocalTaxRate || 0;
    const stateRate = baseStateRate + effectiveLocal;

    // NIIT drag (3.8% if MAGI exceeds statutory limits and investment income is present)
    const niitThreshold = isSingle ? STATUTORY_NIIT_THRESHOLD_SINGLE : STATUTORY_NIIT_THRESHOLD_MFJ;
    const niitRate = (row.magi > niitThreshold && (row.taxableDividends > 0 || (row.taxableInterest ?? 0) > 0 || row.capitalGainsTriggered > 0)) ? STATUTORY_NIIT_RATE : 0;

    const totalMarginalRate = effectiveFedRate + stateRate + niitRate;

    totalWeightedRate += totalMarginalRate * annualRMD;
    totalRMDVolume += annualRMD;
  }

  if (totalRMDVolume <= 0) return DEFAULT_TAX_EQUILIBRIUM_FLOOR_RATE;
  return totalWeightedRate / totalRMDVolume;
}

/**
 * Executes a candidate simulation for a specific year's conversion schedule
 * and extracts total taxes, NIIT, and 2-year lookback IRMAA.
 */
function evaluatePlanTaxCostForYear(
  baseInputs: AppStateInputs,
  activeSequence: LockedReturnSequence | null | undefined,
  activeSchedule: Record<number, number>,
  targetYear: number
): {
  conversionYearTax: number;
  lookbackIRMAA: number;
  totalDrag: number;
  ledgerRow: SimulationResultRow | undefined;
  irmaaRow: SimulationResultRow | undefined;
  ledger: SimulationResultRow[];
} {
  const customScenario = {
    id: 'te-eval-scenario',
    name: 'TE Evaluation Schedule',
    schedule: { ...activeSchedule },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const testInputs: AppStateInputs = {
    ...baseInputs,
    rothConversionStrategy: 'custom',
    customRothScenarios: [customScenario],
    activeCustomScenarioId: customScenario.id,
  };

  const ledger = runRetirementSimulation(testInputs, activeSequence);
  const ledgerRow = ledger.find((r) => r.year === targetYear);
  const irmaaRow = ledger.find((r) => r.year === targetYear + STATUTORY_IRMAA_LOOKBACK_YEARS);

  const conversionYearTax = (ledgerRow?.totalIncomeTax ?? 0) + (ledgerRow?.niitTax ?? 0);
  const lookbackIRMAA = irmaaRow?.combinedSurchargeAnnual ?? 0;
  const totalDrag = conversionYearTax + lookbackIRMAA;

  return {
    conversionYearTax,
    lookbackIRMAA,
    totalDrag,
    ledgerRow,
    irmaaRow,
    ledger,
  };
}

/**
 * Computes the optimal Year-by-Year Tax Equilibrium (TE) Roth conversion schedule.
 */
export function calculateTaxEquilibriumSchedule(
  inputs: AppStateInputs,
  overrideSequence?: LockedReturnSequence | null
): TaxEquilibriumResult {
  const simStartYear = getSimulationStartYear(inputs);
  const startYear = inputs.rothConversionStartYear !== undefined
    ? inputs.rothConversionStartYear
    : (simStartYear + DEFAULT_CONVERSION_WINDOW_START_OFFSET_YEARS);
  const endYear = inputs.rothConversionEndYear !== undefined
    ? inputs.rothConversionEndYear
    : (simStartYear + DEFAULT_CONVERSION_WINDOW_DURATION_YEARS);

  // 1. Run baseline 0-conversion simulation to establish initial future RMD metrics
  const baselineSchedule: Record<number, number> = {};
  for (let y = startYear; y <= endYear; y++) {
    baselineSchedule[y] = 0;
  }

  const baselineEval = evaluatePlanTaxCostForYear(inputs, overrideSequence, baselineSchedule, startYear);
  const baselineLedger = baselineEval.ledger;

  const baselineLifetimeTaxes = baselineLedger.reduce((sum, r) => sum + r.totalIncomeTax + (r.niitTax || 0) + (r.combinedSurchargeAnnual || 0), 0);
  const baselineFirstRMD = baselineLedger.find((r) => (r.yourRMD ?? 0) > 0 || (r.wifeRMD ?? 0) > 0);
  const baselineFirstRMDVal = baselineFirstRMD ? (baselineFirstRMD.yourRMD ?? 0) + (baselineFirstRMD.wifeRMD ?? 0) : 0;
  const baselineEndingEstate = baselineLedger.length > 0 ? baselineLedger[baselineLedger.length - 1].totalPortfolioValue : 0;

  if (!inputs.isConfigured || baselineLedger.length === 0) {
    return {
      schedule: {},
      yearlyDetails: [],
      averageBenchmarkRate: 0,
      lifetimeImpact: {
        baselineLifetimeTaxes: 0,
        optimizedLifetimeTaxes: 0,
        lifetimeTaxSavings: 0,
        baselineFirstRMD: 0,
        optimizedFirstRMD: 0,
        firstRMDDelta: 0,
        baselineEndingEstate: 0,
        optimizedEndingEstate: 0,
        endingEstateDelta: 0,
      },
    };
  }

  const currentState = inputs.jurisdiction.currentState;
  const solvedSchedule: Record<number, number> = {};
  const yearlyDetails: YearlyTaxEquilibriumPoint[] = [];
  let totalBenchmarkSum = 0;
  let benchmarkCount = 0;

  // 2. Year-by-Year Optimization Window
  for (let year = startYear; year <= endYear; year++) {
    // Current state of schedule solved up to this year
    solvedSchedule[year] = 0;

    // Evaluate dynamic RMD hurdle rate based on current cumulative plan
    const currentRun = evaluatePlanTaxCostForYear(inputs, overrideSequence, solvedSchedule, year);
    const dynamicHurdleRate = calculateDynamicRMDHurdleRate(currentRun.ledger, currentState);
    totalBenchmarkSum += dynamicHurdleRate;
    benchmarkCount++;

    const baseRow = currentRun.ledgerRow;
    if (!baseRow) continue;

    // Available pre-tax assets in this year
    const availablePreTax = (baseRow.endYourPreTaxIRA ?? 0) + (baseRow.endWifePreTaxIRA ?? 0);
    // Liquid non-retirement assets (cash + taxable brokerage)
    const availableLiquidity = (baseRow.endYourCash ?? 0) + (baseRow.endWifeCash ?? 0) +
      (baseRow.endYourTaxableBrokerage ?? 0) + (baseRow.endWifeTaxableBrokerage ?? 0);

    // Approximate safety floor: target runway months of living expenses
    const runwayMonths = inputs.bucketSettings?.cash?.targetRunwayMonths ?? DEFAULT_SAFETY_RUNWAY_MONTHS;
    const reserveFloor = (runwayMonths / MONTHS_PER_YEAR) * baseRow.livingExpenses;
    const maxUsableTaxLiquidity = Math.max(0, availableLiquidity - reserveFloor);

    // 3-Phase Coarse-to-Fine Search
    let currentOptimalConversion = 0;
    let limitingFactor: TELimitingFactor = 'Matched Future TE Benchmark';
    let lastMarginalRate = 0;
    let limitingTier: number | undefined;
    let limitingThreshold: number | undefined;
    let limitingDetail: string | undefined;

    for (let phaseIdx = 0; phaseIdx < CONVERGENCE_TEST_STEPS.length; phaseIdx++) {
      const step = CONVERGENCE_TEST_STEPS[phaseIdx];

      while (true) {
        const nextConversion = currentOptimalConversion + step;

        // Check pre-tax balance constraint
        if (nextConversion > availablePreTax) {
          limitingFactor = 'Pre-Tax IRA Depleted';
          limitingTier = undefined;
          limitingThreshold = undefined;
          limitingDetail = 'Traditional pre-tax IRA balance fully converted to Roth. No remaining pre-tax assets to convert.';
          break;
        }

        // Test next increment
        solvedSchedule[year] = nextConversion;
        const nextEval = evaluatePlanTaxCostForYear(inputs, overrideSequence, solvedSchedule, year);
        
        // Check liquidity / cash reserve constraint
        // If conversion tax draws liquid reserves below floor or creates a cash deficit
        const totalConversionTax = nextEval.conversionYearTax - currentRun.conversionYearTax;
        if (totalConversionTax > maxUsableTaxLiquidity && maxUsableTaxLiquidity > 0) {
          limitingFactor = 'Capped by Cash Reserves';
          limitingTier = undefined;
          limitingThreshold = undefined;
          limitingDetail = `Conversion taxes would deplete non-retirement cash and brokerage below your target safety runway (${runwayMonths} months of living expenses).`;
          break;
        }

        // Compute marginal rate on this step
        solvedSchedule[year] = currentOptimalConversion;
        const curEval = evaluatePlanTaxCostForYear(inputs, overrideSequence, solvedSchedule, year);
        // Judge the step by the cost of its top-dollar increment, not its block average. A coarse
        // step that crosses a bracket boundary would otherwise pass on its blended rate.
        const topIncrement = Math.min(step, FINE_CONVERSION_STEP);
        let topCost = nextEval.totalDrag - curEval.totalDrag;
        if (topIncrement < step) {
          solvedSchedule[year] = nextConversion - topIncrement;
          const belowTopEval = evaluatePlanTaxCostForYear(inputs, overrideSequence, solvedSchedule, year);
          topCost = nextEval.totalDrag - belowTopEval.totalDrag;
        }
        const marginalRate = topCost / topIncrement;
        solvedSchedule[year] = currentOptimalConversion;

        // Did we hit an IRMAA cliff or 0% LTCG threshold?
        const deltaIRMAA = nextEval.lookbackIRMAA - curEval.lookbackIRMAA;
        if (deltaIRMAA > 0 && deltaIRMAA / step > IRMAA_CLIFF_DRAG_DETECTION_THRESHOLD) {
          limitingFactor = 'IRMAA Cliff Boundary';
          const isSingle = curEval.irmaaRow?.irmaaUsesSingleTiers ?? inputs.isSingleFiler;
          // The surcharge is billed in the premium year, so its tier limits are that year's, as the
          // simulation assigned them (published table if one exists, otherwise an inflated estimate).
          const lookbackYear = year + STATUTORY_IRMAA_LOOKBACK_YEARS;
          const irmaaTierSet = getIrmaaTiersForRow(
            { year: lookbackYear, cpiFactor: nextEval.irmaaRow?.cpiFactor || 1 },
            inputs
          ).tiers;
          const tiers = isSingle ? irmaaTierSet.single : irmaaTierSet.mfj;
          const nextTierNum = nextEval.irmaaRow?.surchargeTier && nextEval.irmaaRow.surchargeTier > 0 
            ? nextEval.irmaaRow.surchargeTier 
            : 1;
          limitingTier = nextTierNum;
          const prevTierIndex = Math.max(0, nextTierNum - 1);
          limitingThreshold = (tiers[prevTierIndex] ?? tiers[0]).limit;
          const formattedThreshold = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(limitingThreshold);
          const formattedDelta = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(deltaIRMAA);
          limitingDetail = `Converting more would push MAGI across the IRMAA Tier ${nextTierNum} boundary (${formattedThreshold}), adding ${formattedDelta}/yr in Medicare Part B & D surcharges in ${lookbackYear} (2-year lookback).`;
          break;
        }

        if (marginalRate > dynamicHurdleRate) {
          limitingFactor = 'Matched Future TE Benchmark';
          limitingTier = undefined;
          limitingThreshold = undefined;
          const acceptedText = lastMarginalRate > 0
            ? `The last converted dollar cost ${(lastMarginalRate * 100).toFixed(1)}%, but the `
            : 'The ';
          limitingDetail = `${acceptedText}next $${FINE_CONVERSION_STEP.toLocaleString('en-US')} of conversion would cost ${(marginalRate * 100).toFixed(1)}%, above the dynamic future RMD hurdle rate (${(dynamicHurdleRate * 100).toFixed(1)}%). Converting more would pay higher taxes now than taking future RMDs.`;
          break;
        }

        currentOptimalConversion = nextConversion;
        lastMarginalRate = marginalRate;
      }

      // Back up one step if not the final phase, so the finer step can approach precisely
      solvedSchedule[year] = currentOptimalConversion;
    }

    if (!limitingDetail) {
      if (limitingFactor === 'Matched Future TE Benchmark') {
        limitingDetail = `Baseline ordinary income places you at or above the future TE hurdle rate (${(dynamicHurdleRate * 100).toFixed(1)}%). No conversion recommended.`;
      } else {
        limitingDetail = limitingFactor;
      }
    }

    // Capture finalized optimal amount for this year
    solvedSchedule[year] = currentOptimalConversion;
    const finalYearEval = evaluatePlanTaxCostForYear(inputs, overrideSequence, solvedSchedule, year);
    const finalRow = finalYearEval.ledgerRow;

    const baseOrdinary = (finalRow?.yourSalary ?? 0) + (finalRow?.wifeSalary ?? 0) +
      (finalRow?.taxableDividends ?? 0) + (finalRow?.taxableInterest ?? 0) +
      (finalRow?.taxableSS ?? 0);
    const realizedGains = finalRow?.capitalGainsTriggered ?? 0;

    yearlyDetails.push({
      year,
      yourAge: finalRow?.yourAge ?? STATUTORY_MEDICARE_ELIGIBILITY_AGE,
      wifeAge: finalRow?.wifeAge ?? STATUTORY_MEDICARE_ELIGIBILITY_AGE,
      baseOrdinaryIncome: baseOrdinary,
      realizedGains,
      optimalConversion: currentOptimalConversion,
      marginalRate: lastMarginalRate > 0 ? lastMarginalRate : DEFAULT_TAX_EQUILIBRIUM_FLOOR_RATE,
      futureBenchmarkRate: dynamicHurdleRate,
      limitingFactor,
      limitingTier,
      limitingThreshold,
      limitingDetail,
      projectedAnnualTax: finalYearEval.conversionYearTax,
      projectedAnnualIRMAA: finalYearEval.lookbackIRMAA,
    });
  }

  // 3. Final Simulation with the Full Solved TE Schedule
  const optimizedEval = evaluatePlanTaxCostForYear(inputs, overrideSequence, solvedSchedule, startYear);
  const optimizedLedger = optimizedEval.ledger;

  const optimizedLifetimeTaxes = optimizedLedger.reduce((sum, r) => sum + r.totalIncomeTax + (r.niitTax || 0) + (r.combinedSurchargeAnnual || 0), 0);
  const optimizedFirstRMD = optimizedLedger.find((r) => (r.yourRMD ?? 0) > 0 || (r.wifeRMD ?? 0) > 0);
  const optimizedFirstRMDVal = optimizedFirstRMD ? (optimizedFirstRMD.yourRMD ?? 0) + (optimizedFirstRMD.wifeRMD ?? 0) : 0;
  const optimizedEndingEstate = optimizedLedger.length > 0 ? optimizedLedger[optimizedLedger.length - 1].totalPortfolioValue : 0;

  const averageBenchmarkRate = benchmarkCount > 0 ? totalBenchmarkSum / benchmarkCount : DEFAULT_AVERAGE_BENCHMARK_RATE;

  return {
    schedule: solvedSchedule,
    yearlyDetails,
    averageBenchmarkRate,
    lifetimeImpact: {
      baselineLifetimeTaxes,
      optimizedLifetimeTaxes,
      lifetimeTaxSavings: Math.max(0, baselineLifetimeTaxes - optimizedLifetimeTaxes),
      baselineFirstRMD: baselineFirstRMDVal,
      optimizedFirstRMD: optimizedFirstRMDVal,
      firstRMDDelta: Math.max(0, baselineFirstRMDVal - optimizedFirstRMDVal),
      baselineEndingEstate,
      optimizedEndingEstate,
      endingEstateDelta: optimizedEndingEstate - baselineEndingEstate,
    },
  };
}
