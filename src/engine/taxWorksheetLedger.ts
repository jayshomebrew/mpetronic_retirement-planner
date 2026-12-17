// The year-end worksheet laid out as a printable ledger: every input, and the arithmetic that turns the
// inputs into income, deductions, tax, IRMAA and conversion room. Built as plain data so it can be
// tested, and rendered to PDF elsewhere.
import type { TaxWorksheet } from '../types';
import { CATEGORY_GROUPS } from '../constants/taxWorksheetCategories';
import type { FederalIndexing } from './federalTaxRules';
import { STATUTORY_IRMAA_LOOKBACK_YEARS, STATUTORY_NIIT_RATE } from './taxRates';
import type {
  ConversionLimitBasis,
  TaxReturnResult,
  TaxWorksheetEvaluation,
} from './taxWorksheetEngine';
import {
  explainMagi,
  explainPayments,
  explainRoom,
  explainTaxableIncome,
  describeIrmaaEstimate,
  describeIrmaaTableUse,
  type Explanation,
} from './taxWorksheetExplanations';

export const BASIS_LABELS: Record<ConversionLimitBasis, string> = {
  magi: 'MAGI',
  taxableIncome: 'Taxable income',
  ordinaryTaxableIncome: 'Ordinary taxable income',
};

const PERCENT_DECIMALS = 2;
const MONTHS_PER_YEAR = 12;

const ledgerMoneyFormatter = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
/** Dollars and cents, so the shown amounts add up exactly. */
export const formatLedgerMoney = (value: number) => ledgerMoneyFormatter.format(value || 0); // `|| 0` avoids "-$0.00"
const formatRate = (rate: number) => `${+(rate * 100).toFixed(PERCENT_DECIMALS)}%`;
const formatLimit = (limit: number) => (Number.isFinite(limit) ? formatLedgerMoney(limit) : 'and above');

export interface BreakdownRow {
  label: string;
  /** Null when the row does not apply to that return. */
  value: (r: TaxReturnResult) => number | null;
  /** A rate is a fraction shown as a percentage, and its change is in percentage points. */
  format?: 'rate';
  strong?: boolean;
}

const BREAKDOWN_RATE_DECIMALS = 1;
const NOT_APPLICABLE = '—';

const toPercent = (rate: number) => {
  const scale = 10 ** BREAKDOWN_RATE_DECIMALS;
  return (Math.round(rate * 100 * scale) / scale || 0).toFixed(BREAKDOWN_RATE_DECIMALS); // `|| 0` avoids "-0.0"
};

/** One cell of the comparison: the value for a single return. */
export function formatBreakdownValue(
  row: BreakdownRow,
  value: number | null,
  formatMoney: (amount: number) => string
): string {
  if (value === null) return NOT_APPLICABLE;
  return row.format === 'rate' ? `${toPercent(value)}%` : formatMoney(value);
}

/** The change cell of the comparison: with the conversion less without it. */
export function formatBreakdownChange(
  row: BreakdownRow,
  before: number | null,
  after: number | null,
  formatMoney: (amount: number) => string
): string {
  if (before === null || after === null) return NOT_APPLICABLE;
  return row.format === 'rate' ? `${toPercent(after - before)} pts` : formatMoney(after - before);
}

/**
 * The with-and-without comparison rows, shared by the screen and the ledger. `baseline` is the return
 * with no further conversion, which the rate on the conversion is measured against.
 */
export function getBreakdownRows(stateCode: string, irmaaYear: number, baseline: TaxReturnResult): BreakdownRow[] {
  const shareOfAgi = (tax: number, agi: number) => (agi > 0 ? tax / agi : 0);
  return [
    { label: 'Adjusted gross income (AGI)', value: (r) => r.agi },
    { label: 'MAGI (for IRMAA)', value: (r) => r.magi },
    { label: 'Taxable Social Security', value: (r) => r.taxableSocialSecurity },
    { label: 'Deductions', value: (r) => r.deduction },
    { label: 'Taxable income', value: (r) => r.taxableIncome },
    { label: 'Federal tax on ordinary income', value: (r) => r.federalOrdinaryTax },
    { label: 'Federal tax on gains & qualified dividends', value: (r) => r.capitalGainsTax },
    { label: 'Net investment income tax', value: (r) => r.niitTax },
    { label: `State tax (${stateCode})`, value: (r) => r.stateTax },
    { label: 'County / local tax', value: (r) => r.localTax },
    { label: 'Total income tax', value: (r) => r.totalIncomeTax, strong: true },
    { label: 'Federal effective rate (of AGI)', value: (r) => shareOfAgi(r.federalTax, r.agi), format: 'rate' },
    {
      label: 'State and local effective rate (of AGI)',
      value: (r) => shareOfAgi(r.stateTax + r.localTax, r.agi),
      format: 'rate',
    },
    { label: 'Combined effective rate (of AGI)', value: (r) => shareOfAgi(r.totalIncomeTax, r.agi), format: 'rate' },
    {
      label: 'Effective rate on the conversion (IRMAA not included)',
      value: (r) => (r.conversion > 0 ? (r.totalIncomeTax - baseline.totalIncomeTax) / r.conversion : null),
      format: 'rate',
    },
    { label: `IRMAA surcharges in ${irmaaYear}`, value: (r) => r.irmaaSurcharge },
  ];
}

export interface BracketRow {
  rate: number;
  from: number;
  /** Infinity for the top bracket. */
  to: number;
  /** Income that falls in this bracket. */
  income: number;
  tax: number;
  /** Where the income sits on the taxable income scale. Gains sit above the ordinary income beneath them. */
  fillFrom: number;
  fillTo: number;
}

/** Ordinary income run through the brackets. Brackets the income does not reach are left out. */
export function ordinaryBracketRows(taxableIncome: number, isSingle: boolean, federal: FederalIndexing): BracketRow[] {
  const brackets = isSingle ? federal.rules.brackets.single : federal.rules.brackets.mfj;
  const rows: BracketRow[] = [];
  let from = 0;
  for (const bracket of brackets) {
    const to = bracket.limit * federal.indexFactor;
    const income = Math.max(0, Math.min(taxableIncome, to) - from);
    if (income > 0) {
      rows.push({ rate: bracket.rate, from, to, income, tax: income * bracket.rate, fillFrom: from, fillTo: from + income });
    }
    from = to;
    if (taxableIncome <= to) break;
  }
  return rows;
}

/**
 * Long-term gains and qualified dividends stacked on top of ordinary taxable income, then split across
 * the capital gains brackets.
 */
export function capitalGainsBracketRows(
  ordinaryTaxableIncome: number,
  preferentialIncome: number,
  isSingle: boolean,
  federal: FederalIndexing
): BracketRow[] {
  if (preferentialIncome <= 0) return [];
  const brackets = isSingle ? federal.rules.ltcgBrackets.single : federal.rules.ltcgBrackets.mfj;
  const stackTop = ordinaryTaxableIncome + preferentialIncome;
  const rows: BracketRow[] = [];
  let from = 0;
  for (const bracket of brackets) {
    const to = bracket.limit * federal.indexFactor;
    const fillFrom = Math.max(ordinaryTaxableIncome, from);
    const income = Math.max(0, Math.min(stackTop, to) - fillFrom);
    if (income > 0) {
      rows.push({ rate: bracket.rate, from, to, income, tax: income * bracket.rate, fillFrom, fillTo: fillFrom + income });
    }
    from = to;
  }
  return rows;
}

export type LedgerBlock =
  | { kind: 'text'; text: string; /** Shown bold with space above, to start a new part of a section. */ heading?: boolean }
  | { kind: 'lines'; explanation: Explanation }
  | {
      kind: 'table';
      title?: string;
      headers: string[];
      rows: string[][];
      /** Relative column widths. */
      widths: number[];
      /** Indexes of rows shown in bold, such as subtotals and totals. */
      boldRows?: number[];
    };

export interface LedgerSection {
  title: string;
  blocks: LedgerBlock[];
}

export interface TaxLedger {
  title: string;
  subtitle: string;
  sections: LedgerSection[];
}

/** With `showFill`, an extra column shows where the income sits within the bracket. */
const bracketTable = (title: string, rows: BracketRow[], showFill: boolean = false): LedgerBlock => {
  const fillCell = (text: string) => (showFill ? [text] : []);
  return {
    kind: 'table',
    title,
    headers: ['Bracket from', 'Bracket to', ...fillCell('Your income fills'), 'Income in bracket', 'Rate', 'Tax'],
    widths: showFill ? [2, 2, 3.6, 2.2, 1, 2] : [2, 2, 2.5, 1, 2],
    rows: [
      ...rows.map((r) => [
        formatLedgerMoney(r.from),
        formatLimit(r.to),
        ...fillCell(`${formatLedgerMoney(r.fillFrom)} to ${formatLedgerMoney(r.fillTo)}`),
        formatLedgerMoney(r.income),
        formatRate(r.rate),
        formatLedgerMoney(r.tax),
      ]),
      [
        'Total',
        '',
        ...fillCell(''),
        formatLedgerMoney(rows.reduce((sum, r) => sum + r.income, 0)),
        '',
        formatLedgerMoney(rows.reduce((sum, r) => sum + r.tax, 0)),
      ],
    ],
    boldRows: [rows.length],
  };
};

function federalTaxBlocks(caseLabel: string, r: TaxReturnResult, evaluation: TaxWorksheetEvaluation): LedgerBlock[] {
  const { context } = evaluation;
  const ordinaryRows = ordinaryBracketRows(r.ordinaryTaxableIncome, context.isSingle, context.federal);
  const gainsRows = capitalGainsBracketRows(
    r.ordinaryTaxableIncome,
    r.preferentialTaxableIncome,
    context.isSingle,
    context.federal
  );
  const niitBase = Math.min(r.netInvestmentIncome, Math.max(0, r.agi - r.niitThreshold));

  const blocks: LedgerBlock[] = [
    {
      kind: 'text',
      heading: true,
      text: `${caseLabel.toUpperCase()}: taxable income of ${formatLedgerMoney(
        r.taxableIncome
      )} is split into ${formatLedgerMoney(r.ordinaryTaxableIncome)} taxed as ordinary income and ${formatLedgerMoney(
        r.preferentialTaxableIncome
      )} of qualified dividends and long-term gains taxed at capital gains rates.`,
    },
    bracketTable('Federal tax on ordinary income', ordinaryRows),
  ];
  if (gainsRows.length > 0) {
    blocks.push(
      {
        kind: 'text',
        text: `Gains and qualified dividends are stacked on top of ordinary taxable income, so they start at ${formatLedgerMoney(
          r.ordinaryTaxableIncome
        )} and each dollar is taxed at the rate of the bracket it lands in. The brackets shown are the full bracket ranges. The last column of each row shows the part of them your income fills.`,
      },
      bracketTable('Federal tax on gains and qualified dividends', gainsRows, true)
    );
  }
  blocks.push({
    kind: 'lines',
    explanation: {
      title: 'Net investment income tax',
      lines: [
        { label: 'Net investment income', amount: r.netInvestmentIncome, info: true },
        {
          label: `AGI of ${formatLedgerMoney(r.agi)} less the ${formatLedgerMoney(r.niitThreshold)} threshold`,
          amount: Math.max(0, r.agi - r.niitThreshold),
          info: true,
        },
        { label: 'Amount taxed (the smaller of the two)', amount: niitBase, info: true },
        { label: `Net investment income tax (${formatRate(STATUTORY_NIIT_RATE)} of the amount taxed)`, amount: r.niitTax, total: true },
      ],
    },
  });
  return blocks;
}

function stateTaxBlocks(caseLabel: string, r: TaxReturnResult, evaluation: TaxWorksheetEvaluation): LedgerBlock[] {
  const treasury = evaluation.totals.treasuryInterest;
  return [
    {
      kind: 'lines',
      explanation: {
        title: `${caseLabel}: state and county tax (${evaluation.context.stateCode})`,
        lines: [
          { label: 'Federal AGI', amount: r.agi },
          ...(treasury !== 0 ? [{ label: 'Less US Treasury interest, exempt from state tax', amount: -treasury }] : []),
          { label: 'Income the state starts from', amount: r.agi - treasury, total: true },
          { label: 'State tax', amount: r.stateTax },
          { label: 'County / local tax', amount: r.localTax },
          { label: 'State and local tax', amount: r.stateTax + r.localTax, total: true },
        ],
      },
    },
  ];
}

const NOTES = [
  'This is a planning estimate. It leaves out the alternative minimum tax, tax credits and underpayment penalties.',
  'A capital loss carried over from last year is treated as a long-term loss.',
  'Municipal bond interest is treated as exempt from state tax, and state retirement income exclusions are split evenly between spouses.',
  'IRMAA is counted for a full year for anyone who will be on Medicare at any point in the surcharge year.',
  'Federal figures are the published figures for the rules year shown in the summary, not inflated estimates.',
  'IRMAA limits come from the latest published CMS table. When none is published for the surcharge year, the earlier table is used and the real limits are likely higher.',
  'A Roth conversion cannot be undone. Confirm the figures with your tax preparer before converting.',
];

export function buildTaxLedger(
  worksheet: TaxWorksheet,
  evaluation: TaxWorksheetEvaluation,
  generatedOn: string
): TaxLedger {
  const { context, totals, baseline, options, selected } = evaluation;
  const withConversion = selected.result;
  const irmaaYear = context.taxYear + STATUTORY_IRMAA_LOOKBACK_YEARS;
  const buffer = worksheet.safetyBuffer ?? 0;
  const basisLabel = BASIS_LABELS[selected.target.basis];

  const summary: LedgerSection = {
    title: 'Summary',
    blocks: [
      {
        kind: 'table',
        headers: ['Item', 'Value'],
        widths: [3, 3],
        rows: [
          ['Tax year', String(context.taxYear)],
          ['Filing status', context.isSingle ? 'Single' : 'Married filing jointly'],
          ['State', context.stateCode],
          ['Federal figures used', `${context.rulesYear} published figures`],
          ['IRMAA thresholds', describeIrmaaTableUse(context)],
          ['Selected target', `${selected.target.label} (${basisLabel} up to ${formatLedgerMoney(selected.target.limit)})`],
          ['Safety buffer', formatLedgerMoney(buffer)],
          ['You can still convert', formatLedgerMoney(selected.room)],
          ['Added income tax from converting', formatLedgerMoney(selected.extraIncomeTax)],
          [`Added IRMAA in ${irmaaYear}`, formatLedgerMoney(selected.extraIrmaaSurcharge)],
        ],
        boldRows: [7],
      },
    ],
  };

  // Notes are printed below the tables, each tied to its source by a number
  const noteBlocks: LedgerBlock[] = [];
  let noteCount = 0;
  const inputRows = CATEGORY_GROUPS.map((group): LedgerBlock | null => {
    const rows: string[][] = [];
    const boldRows: number[] = [];
    for (const category of group.categories) {
      const entries = worksheet.rows[category.id] ?? [];
      if (entries.length === 0) continue;
      boldRows.push(rows.length);
      rows.push([category.label, '', '', formatLedgerMoney(totals[category.id])]);
      for (const entry of entries) {
        const name = entry.name.trim() || '(unnamed)';
        const note = entry.note?.trim();
        let marker = '';
        if (note) {
          noteCount += 1;
          marker = ` [${noteCount}]`;
          noteBlocks.push({ kind: 'text', heading: true, text: `[${noteCount}] ${category.label}: ${name}` });
          // One block per line, so a long note can continue onto the next page
          for (const line of note.split('\n')) {
            if (line.trim()) noteBlocks.push({ kind: 'text', text: line.trimEnd() });
          }
        }
        rows.push([
          `   ${name}${marker}`,
          formatLedgerMoney(entry.actual ?? 0),
          formatLedgerMoney(entry.expected ?? 0),
          formatLedgerMoney((entry.actual ?? 0) + (entry.expected ?? 0)),
        ]);
      }
    }
    if (rows.length === 0) return null;
    return {
      kind: 'table',
      title: group.title,
      headers: ['Category and source', 'Actual to date', 'Expected rest', 'Total'],
      widths: [4, 2, 2, 2],
      rows,
      boldRows,
    };
  }).filter((block): block is LedgerBlock => block !== null);

  const inputs: LedgerSection = {
    title: '1. Amounts entered',
    blocks: [
      { kind: 'text', text: 'Each category total is the sum of actual to date and expected rest across its sources.' },
      ...(inputRows.length > 0 ? inputRows : [{ kind: 'text' as const, text: 'No amounts have been entered.' }]),
      ...(noteBlocks.length > 0
        ? [{ kind: 'text' as const, heading: true, text: 'Notes on sources' }, ...noteBlocks]
        : []),
    ],
  };

  const income: LedgerSection = {
    title: '2. Income, AGI and MAGI',
    blocks: [{ kind: 'lines', explanation: explainMagi(totals, baseline) }],
  };

  const deductions: LedgerSection = {
    title: '3. Deductions and taxable income',
    blocks: [{ kind: 'lines', explanation: explainTaxableIncome(totals, baseline) }],
  };

  const cases: [string, TaxReturnResult][] = [
    ['Without a further conversion', baseline],
    ['With the conversion', withConversion],
  ];

  const federal: LedgerSection = {
    title: '4. Federal income tax',
    blocks: cases.flatMap(([label, r]) => federalTaxBlocks(label, r, evaluation)),
  };

  const state: LedgerSection = {
    title: '5. State and county tax',
    blocks: [
      ...cases.flatMap(([label, r]) => stateTaxBlocks(label, r, evaluation)),
      {
        kind: 'text',
        text: 'Each state applies its own exclusions, deductions and rates. The result above comes from the state rules built into the app.',
      },
    ],
  };

  const tierRows = context.irmaaTiers.map((tier, index) => {
    const isYourLimit = tier.limit !== context.irmaaPublishedTiers[index].limit;
    const hit = [
      baseline.irmaaTier === tier.tierNumber ? 'Without conversion' : '',
      withConversion.irmaaTier === tier.tierNumber ? 'With conversion' : '',
    ]
      .filter(Boolean)
      .join(', ');
    return [
      tier.tierNumber === 0 ? 'Tier 0 (standard premium)' : `Tier ${tier.tierNumber}`,
      isYourLimit ? `${formatLimit(tier.limit)} (your estimate)` : formatLimit(tier.limit),
      formatLedgerMoney(tier.partBSurcharge + tier.partDSurcharge),
      hit,
    ];
  });
  const irmaa: LedgerSection = {
    title: `6. Medicare IRMAA surcharge in ${irmaaYear}`,
    blocks: [
      ...(context.irmaaIsEstimate
        ? [{ kind: 'text' as const, heading: true, text: `Estimate: ${describeIrmaaEstimate(context)}` }]
        : []),
      {
        kind: 'text',
        text: `Medicare looks at your MAGI from ${STATUTORY_IRMAA_LOOKBACK_YEARS} years earlier, so ${context.taxYear} income sets the ${irmaaYear} surcharge. MAGI is ${formatLedgerMoney(
          baseline.magi
        )} without the conversion and ${formatLedgerMoney(withConversion.magi)} with it.`,
      },
      {
        kind: 'table',
        title: 'Surcharge tiers',
        headers: ['Tier', 'MAGI up to', 'Monthly Part B and D surcharge per person', 'Your MAGI falls in'],
        widths: [2.6, 2.2, 3.5, 3],
        rows: tierRows,
      },
      {
        kind: 'table',
        title: 'Yearly surcharge',
        headers: ['Case', 'Monthly per person', 'Months', 'People on Medicare', 'Yearly surcharge'],
        widths: [3, 2.5, 1.5, 2.5, 2.5],
        rows: [
          ...cases.map(([label, r]) => [
            label,
            formatLedgerMoney(r.irmaaMonthlySurcharge),
            String(MONTHS_PER_YEAR),
            String(r.irmaaPeopleOnMedicare),
            formatLedgerMoney(r.irmaaSurcharge),
          ]),
          ['Added by converting', '', '', '', formatLedgerMoney(selected.extraIrmaaSurcharge)],
        ],
        boldRows: [2],
      },
    ],
  };

  const room: LedgerSection = {
    title: '7. Conversion room',
    blocks: [
      { kind: 'lines', explanation: explainRoom(selected, baseline, basisLabel, buffer) },
      {
        kind: 'table',
        title: 'Every target compared',
        headers: ['Target', 'Measured on', 'Limit', 'Before converting', 'Room', 'Added tax', 'Added IRMAA'],
        widths: [3.4, 3.3, 2, 2.2, 2, 2, 2],
        rows: options.map((option) => [
          option.target.label,
          BASIS_LABELS[option.target.basis],
          formatLedgerMoney(option.target.limit),
          formatLedgerMoney(baseline[option.target.basis]),
          formatLedgerMoney(option.room),
          formatLedgerMoney(option.extraIncomeTax),
          formatLedgerMoney(option.extraIrmaaSurcharge),
        ]),
        boldRows: [options.findIndex((o) => o.target.id === selected.target.id)],
      },
    ],
  };

  const breakdownRows = getBreakdownRows(context.stateCode, irmaaYear, baseline);
  const results: LedgerSection = {
    title: '8. With and without the conversion',
    blocks: [
      {
        kind: 'table',
        headers: ['', 'Without conversion', 'With conversion', 'Change'],
        widths: [4, 2.5, 2.5, 2.5],
        rows: breakdownRows.map((row) => {
          const before = row.value(baseline);
          const after = row.value(withConversion);
          return [
            row.label,
            formatBreakdownValue(row, before, formatLedgerMoney),
            formatBreakdownValue(row, after, formatLedgerMoney),
            formatBreakdownChange(row, before, after, formatLedgerMoney),
          ];
        }),
        boldRows: breakdownRows.flatMap((row, index) => (row.strong ? [index] : [])),
      },
    ],
  };

  const balanceBlocks = (
    title: string,
    payments: Explanation,
    tax: (r: TaxReturnResult) => number,
    paid: (r: TaxReturnResult) => number
  ): LedgerBlock[] => [
    { kind: 'lines', explanation: payments },
    {
      kind: 'table',
      title,
      headers: ['', 'Without conversion', 'With conversion'],
      widths: [3, 3, 3],
      rows: [
        ['Tax', formatLedgerMoney(tax(baseline)), formatLedgerMoney(tax(withConversion))],
        ['Less payments made', formatLedgerMoney(-paid(baseline)), formatLedgerMoney(-paid(withConversion))],
        [
          'Balance (owed, or a refund if negative)',
          formatLedgerMoney(tax(baseline) - paid(baseline)),
          formatLedgerMoney(tax(withConversion) - paid(withConversion)),
        ],
      ],
      boldRows: [2],
    },
  ];

  const payments: LedgerSection = {
    title: '9. Payments made and balance',
    blocks: [
      ...balanceBlocks(
        'Federal balance',
        explainPayments(
          'Federal payments made',
          'Federal withholding',
          'Federal estimated payments',
          totals.federalWithholding,
          totals.federalEstimated
        ),
        (r) => r.federalTax,
        (r) => r.federalPayments
      ),
      ...balanceBlocks(
        `State and county balance (${context.stateCode})`,
        explainPayments(
          'State payments made',
          'State withholding',
          'State estimated payments',
          totals.stateWithholding,
          totals.stateEstimated
        ),
        (r) => r.stateTax + r.localTax,
        (r) => r.statePayments
      ),
    ],
  };

  const notes: LedgerSection = {
    title: 'Notes',
    blocks: NOTES.map((text) => ({ kind: 'text' as const, text: `- ${text}` })),
  };

  return {
    title: `Year-End Tax Worksheet ${context.taxYear}`,
    subtitle: `Generated ${generatedOn}`,
    sections: [summary, inputs, income, deductions, federal, state, irmaa, room, results, payments, notes],
  };
}
