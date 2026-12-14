// Step-by-step explanations of the figures in the worksheet's conversion summary. Each explanation lists
// the amounts that produce a figure, using the engine's own results so the shown math always matches.
import type {
  ConversionOption,
  TaxReturnResult,
  TaxWorksheetContext,
  TaxWorksheetTotals,
} from './taxWorksheetEngine';
import {
  CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT,
  OBBBA_CHARITABLE_ITEMIZED_AGI_FLOOR_RATE,
  OBBBA_SENIOR_DEDUCTION_PER_FILER,
  OBBBA_SENIOR_DEDUCTION_PHASEOUT_RATE,
  STATUTORY_MAX_TAXABLE_SS_PORTION,
  STATUTORY_SS_FIRST_TIER_TAXABLE_PORTION,
} from './taxRates';

/** Which IRMAA table the thresholds come from, in a few words. */
export function describeIrmaaTableUse(context: TaxWorksheetContext): string {
  return context.irmaaIsEstimate
    ? `${context.irmaaTableYear} table, estimate for ${context.irmaaYear}`
    : `${context.irmaaTableYear} published table`;
}

/** The warning shown when no IRMAA table is published for the premium year, with any limits you entered. */
export function describeIrmaaEstimate(context: TaxWorksheetContext): string {
  const yours = context.irmaaTiers
    .map((tier, index) => ({ tier, published: context.irmaaPublishedTiers[index] }))
    .filter(({ tier, published }) => tier.limit !== published.limit)
    .map(({ tier }) => `tier ${tier.tierNumber} up to ${money(tier.limit)}`);
  const base =
    `IRMAA limits for ${context.irmaaYear} have not been published, so the ${context.irmaaTableYear} limits are used. ` +
    `The ${context.irmaaYear} limits are likely higher, so the ceilings shown are probably lower than the real ones.`;
  return yours.length > 0 ? `${base} Your own limits are used for ${yours.join(', ')}.` : base;
}

export interface ExplanationLine {
  label: string;
  /** Dollar amount. Subtractions are negative. */
  amount: number;
  /** A subtotal or final figure the lines above it add up to. */
  total?: boolean;
  /** Shown for context only, not part of the sum. */
  info?: boolean;
}

export interface Explanation {
  title: string;
  lines: ExplanationLine[];
  note?: string;
}

const PERCENT_DECIMALS = 2;

const money = (value: number) => `$${Math.round(value).toLocaleString('en-US')}`;
const percent = (rate: number) => `${+(rate * 100).toFixed(PERCENT_DECIMALS)}%`;
const filers = (count: number) => `${count} ${count === 1 ? 'filer' : 'filers'}`;

const term = (label: string, amount: number): ExplanationLine[] => (amount === 0 ? [] : [{ label, amount }]);

/** The standard deduction broken into its base amount and the extra for filers age 65 or older. */
function describeStandardDeduction(r: TaxReturnResult): string {
  const base = `${money(r.standardBase)} base`;
  return r.agedFilerCount > 0
    ? `${base} plus ${money(r.standardAgedAddition)} for ${filers(r.agedFilerCount)} age 65 or older`
    : base;
}

function describeIraWithdrawals(totals: TaxWorksheetTotals, r: TaxReturnResult): string {
  const base = 'Traditional IRA / 401(k) withdrawals';
  if (totals.qcds > r.qcdExcluded) {
    return `${base} (after ${money(r.qcdExcluded)} of QCDs, limited to ${money(r.qcdLimitPerPerson)} per person and the amount withdrawn)`;
  }
  return r.qcdExcluded > 0 ? `${base} (after ${money(r.qcdExcluded)} of QCDs)` : base;
}

function describeSocialSecurity(r: TaxReturnResult): string {
  return `Taxable Social Security (${money(r.grossSocialSecurity)} received, at most ${percent(STATUTORY_MAX_TAXABLE_SS_PORTION)} taxable)`;
}

/** The IRMAA tier a MAGI falls in, with the top of its MAGI range. */
function describeIrmaaTier(r: TaxReturnResult): string {
  return Number.isFinite(r.irmaaTierLimit)
    ? `tier ${r.irmaaTier}, MAGI up to ${money(r.irmaaTierLimit)}`
    : `tier ${r.irmaaTier}, the top tier`;
}

export function explainMagi(totals: TaxWorksheetTotals, r: TaxReturnResult): Explanation {
  const socialSecurityNote =
    r.grossSocialSecurity > 0
      ? ` Social Security is taxed by provisional income, which is other income plus half the benefit and is ${money(
          r.provisionalIncome
        )} here. Up to ${percent(STATUTORY_SS_FIRST_TIER_TAXABLE_PORTION)} of the benefit is taxable above ${money(
          r.ssBaseAmount
        )}, and up to ${percent(STATUTORY_MAX_TAXABLE_SS_PORTION)} above ${money(r.ssAdditionalAmount)}.`
      : '';
  return {
    title: 'MAGI before converting',
    lines: [
      ...term('Taxable wages', totals.wages),
      ...term('Pension', totals.pension),
      ...term(describeIraWithdrawals(totals, r), r.taxableIraWithdrawals),
      ...term('Roth conversions already done', totals.rothConversions),
      ...term('Taxable and Treasury interest', totals.taxableInterest + totals.treasuryInterest),
      ...term('Dividends', r.nonQualifiedDividends + r.qualifiedDividends),
      ...term('Net capital gains', r.netCapitalGain),
      ...term('Other income', totals.otherIncome),
      ...term(
        `Capital loss deducted (limit ${money(CAPITAL_LOSS_ORDINARY_OFFSET_LIMIT)} a year)`,
        -r.capitalLossDeduction
      ),
      ...term('HSA and IRA contributions', -r.adjustments),
      ...term(describeSocialSecurity(r), r.taxableSocialSecurity),
      { label: 'Adjusted gross income (AGI)', amount: r.agi, total: true },
      ...term('Tax-exempt interest', totals.taxExemptInterest),
      { label: 'MAGI', amount: r.magi, total: true },
    ],
    note: `MAGI is AGI plus tax-exempt interest. It is the figure IRMAA looks at.${socialSecurityNote}`,
  };
}

export function explainTaxableIncome(totals: TaxWorksheetTotals, r: TaxReturnResult): Explanation {
  const extraStandard = r.baseDeduction - r.standardDeduction;
  const deductionLines: ExplanationLine[] = r.usesItemized
    ? [{ label: 'Itemized deductions', amount: -r.baseDeduction }]
    : [
        { label: `Standard deduction (${describeStandardDeduction(r)})`, amount: -r.standardDeduction },
        ...term('Charitable gifts allowed without itemizing', -extraStandard),
      ];
  // What the engine allowed for gifts, so this line can never drift from the real calculation
  const deductibleGifts = r.itemizedDeduction - r.saltDeduction - totals.mortgageInterest;
  const giftsBelowFloor = totals.charitableGifts - deductibleGifts;
  const giftsLabel =
    giftsBelowFloor > 0
      ? `Itemized: charitable gifts (${money(totals.charitableGifts)} less the ${percent(
          OBBBA_CHARITABLE_ITEMIZED_AGI_FLOOR_RATE
        )} of AGI floor, ${money(giftsBelowFloor)})`
      : 'Itemized: charitable gifts';
  const itemizedDetail: ExplanationLine[] = [
    {
      label: `Itemized: state income tax and property tax, within the ${money(r.saltCap)} SALT cap`,
      amount: r.saltDeduction,
      info: true,
    },
    ...term('Itemized: mortgage interest', totals.mortgageInterest).map((l) => ({ ...l, info: true })),
    ...term(giftsLabel, deductibleGifts).map((l) => ({ ...l, info: true })),
    { label: 'Itemized total', amount: r.itemizedDeduction, info: true },
    {
      label: `Standard deduction for comparison (${describeStandardDeduction(r)})`,
      amount: r.standardDeduction,
      info: true,
    },
  ];
  const seniorReduction = r.seniorDeductionGross - r.seniorDeduction;
  const seniorLabel =
    `Senior deduction (${money(OBBBA_SENIOR_DEDUCTION_PER_FILER)} for each of ${filers(r.agedFilerCount)} age 65 or older` +
    (seniorReduction > 0
      ? `, less ${money(seniorReduction)}: ${percent(OBBBA_SENIOR_DEDUCTION_PHASEOUT_RATE)} of MAGI over ${money(r.seniorPhaseoutThreshold)}`
      : '') +
    ')';
  return {
    title: 'Taxable income before converting',
    lines: [
      { label: 'Adjusted gross income (AGI)', amount: r.agi },
      ...deductionLines,
      ...term(seniorLabel, -r.seniorDeduction),
      { label: 'Taxable income', amount: r.taxableIncome, total: true },
      { label: 'Taxed as ordinary income', amount: r.ordinaryTaxableIncome, info: true },
      { label: 'Taxed at capital gains rates', amount: r.preferentialTaxableIncome, info: true },
      ...itemizedDetail,
    ],
    note: 'The larger of the standard and itemized deductions is used.',
  };
}

export function explainTotalTax(r: TaxReturnResult, stateCode: string): Explanation {
  return {
    title: 'Total income tax with conversion',
    lines: [
      ...term('Federal tax on ordinary income', r.federalOrdinaryTax),
      ...term('Federal tax on gains and qualified dividends', r.capitalGainsTax),
      ...term('Net investment income tax', r.niitTax),
      ...term(`State tax (${stateCode})`, r.stateTax),
      ...term('County / local tax', r.localTax),
      { label: 'Total income tax', amount: r.totalIncomeTax, total: true },
    ],
  };
}

export function explainAddedTax(baseline: TaxReturnResult, r: TaxReturnResult): Explanation {
  const diff = (label: string, after: number, before: number) => term(label, after - before);
  return {
    title: 'Added tax from converting',
    lines: [
      { label: 'Amount converted', amount: r.conversion, info: true },
      ...diff('Federal tax on ordinary income', r.federalOrdinaryTax, baseline.federalOrdinaryTax),
      ...diff('Federal tax on gains and qualified dividends', r.capitalGainsTax, baseline.capitalGainsTax),
      ...diff('Net investment income tax', r.niitTax, baseline.niitTax),
      ...diff('State tax', r.stateTax, baseline.stateTax),
      ...diff('County / local tax', r.localTax, baseline.localTax),
      { label: 'Added tax', amount: r.totalIncomeTax - baseline.totalIncomeTax, total: true },
    ],
    note: 'Each line is the tax with the conversion minus the tax without it. Converting can also make more Social Security taxable.',
  };
}

export function explainAddedIrmaa(baseline: TaxReturnResult, r: TaxReturnResult, irmaaYear: number): Explanation {
  return {
    title: `Added IRMAA in ${irmaaYear}`,
    lines: [
      { label: `Surcharge with conversion (${describeIrmaaTier(r)})`, amount: r.irmaaSurcharge },
      { label: `Surcharge without conversion (${describeIrmaaTier(baseline)})`, amount: -baseline.irmaaSurcharge },
      { label: 'Added surcharge', amount: r.irmaaSurcharge - baseline.irmaaSurcharge, total: true },
      { label: 'Monthly surcharge per person at the new tier', amount: r.irmaaMonthlySurcharge, info: true },
    ],
    note: `Monthly Part B and Part D surcharge, times 12 months, times ${r.irmaaPeopleOnMedicare} ${
      r.irmaaPeopleOnMedicare === 1 ? 'person' : 'people'
    } on Medicare in ${irmaaYear}.`,
  };
}

export function explainPayments(
  title: string,
  withholdingLabel: string,
  estimatedLabel: string,
  withholding: number,
  estimated: number
): Explanation {
  return {
    title,
    lines: [
      ...term(withholdingLabel, withholding),
      ...term(estimatedLabel, estimated),
      { label: 'Payments made', amount: withholding + estimated, total: true },
    ],
  };
}

export function explainBalance(title: string, taxLabel: string, tax: number, payments: number): Explanation {
  return {
    title,
    lines: [
      { label: taxLabel, amount: tax },
      { label: 'Payments made', amount: -payments },
      { label: tax - payments >= 0 ? 'Still owed' : 'Refund', amount: tax - payments, total: true },
    ],
    note: 'Includes the tax on the conversion, so pay this by year end or through estimated payments.',
  };
}

export function explainRoom(
  option: ConversionOption,
  baseline: TaxReturnResult,
  basisLabel: string,
  safetyBuffer: number
): Explanation {
  const { target } = option;
  const ceiling = target.limit - Math.max(0, safetyBuffer);
  const current = baseline[target.basis];
  const simple = Math.max(0, Math.floor(ceiling - current));
  return {
    title: 'You can still convert',
    lines: [
      { label: `${target.label} (${basisLabel})`, amount: target.limit },
      ...term('Safety buffer', -Math.max(0, safetyBuffer)),
      { label: 'Ceiling', amount: ceiling, total: true },
      { label: `Your ${basisLabel === 'MAGI' ? basisLabel : basisLabel.toLowerCase()} before converting`, amount: -current },
      ...(option.room !== simple && !option.isOverLimit
        ? [{ label: 'Ceiling minus current amount', amount: ceiling - current, total: true }]
        : []),
      { label: 'You can still convert', amount: option.room, total: true },
    ],
    note:
      option.room !== simple && !option.isOverLimit
        ? 'This is not simply the ceiling minus your current amount. Converting also makes more Social Security taxable and changes state tax and the deduction, so the solver finds the largest conversion that really fits.'
        : 'The solver finds the largest conversion that keeps the measured amount at or below the ceiling.',
  };
}

/** Sum of the lines that add up to the next subtotal, for checking an explanation against its result. */
export function sumUntilFirstTotal(explanation: Explanation): { sum: number; total: number } {
  let sum = 0;
  for (const line of explanation.lines) {
    if (line.info) continue;
    if (line.total) return { sum, total: line.amount };
    sum += line.amount;
  }
  return { sum, total: sum };
}
