import { describe, it, expect } from 'vitest';
import type { AppStateInputs, TaxWorksheet, TaxWorksheetCategoryId } from '../types';
import { getPublishedIrmaaTableYears } from './federalTaxRules';
import { STATUTORY_IRMAA_LOOKBACK_YEARS } from './taxRates';
import { createTaxWorksheet, evaluateTaxWorksheet } from './taxWorksheetEngine';
import {
  buildTaxLedger,
  capitalGainsBracketRows,
  formatBreakdownChange,
  getBreakdownRows,
  ordinaryBracketRows,
  type LedgerBlock,
} from './taxWorksheetLedger';

const TAX_YEAR = 2026;

const INPUTS = {
  isSingleFiler: false,
  you: { birthDate: '1958-06-15' },
  wife: { birthDate: '1960-06-15' },
  jurisdiction: { currentState: 'FL', targetState: 'FL', relocationYear: null },
} as AppStateInputs;

function makeWorksheet(amounts: Partial<Record<TaxWorksheetCategoryId, number>>): TaxWorksheet {
  const rows: TaxWorksheet['rows'] = {};
  for (const [id, amount] of Object.entries(amounts)) {
    rows[id as TaxWorksheetCategoryId] = [
      { id: `${id}-1`, name: `${id} source`, actual: amount * 0.75, expected: amount * 0.25 },
    ];
  }
  return { ...createTaxWorksheet(TAX_YEAR), rows };
}

const WORKSHEET = makeWorksheet({
  pension: 20000,
  socialSecurity: 40000,
  iraWithdrawals: 30000,
  taxableInterest: 6000,
  ordinaryDividends: 9000,
  qualifiedDividends: 7000,
  shortTermGains: 1000,
  longTermGains: 12000,
  propertyTaxes: 9000,
  federalWithholding: 8000,
});

const evaluation = evaluateTaxWorksheet(INPUTS, WORKSHEET);
const { context, baseline, selected } = evaluation;
const withConversion = selected.result;

describe('bracket rows', () => {
  it.each([
    ['without the conversion', baseline],
    ['with the conversion', withConversion],
  ])('add up to the ordinary and gains tax the engine reports %s', (_label, r) => {
    const ordinary = ordinaryBracketRows(r.ordinaryTaxableIncome, context.isSingle, context.federal);
    const gains = capitalGainsBracketRows(
      r.ordinaryTaxableIncome,
      r.preferentialTaxableIncome,
      context.isSingle,
      context.federal
    );
    expect(ordinary.reduce((sum, row) => sum + row.tax, 0)).toBeCloseTo(r.federalOrdinaryTax, 2);
    expect(ordinary.reduce((sum, row) => sum + row.income, 0)).toBeCloseTo(r.ordinaryTaxableIncome, 2);
    expect(gains.reduce((sum, row) => sum + row.tax, 0)).toBeCloseTo(r.capitalGainsTax, 2);
    expect(gains.reduce((sum, row) => sum + row.income, 0)).toBeCloseTo(r.preferentialTaxableIncome, 2);
  });

  it('leaves out brackets the income does not reach', () => {
    const rows = ordinaryBracketRows(30000, false, context.federal);
    expect(rows).toHaveLength(2);
    expect(rows[0].income).toBe(rows[0].to);
    expect(rows[1].income).toBe(30000 - rows[0].to);
  });

  it('shows where gains sit above the ordinary income beneath them', () => {
    const ordinary = 40000;
    const gains = 100000;
    const rows = capitalGainsBracketRows(ordinary, gains, false, context.federal);
    expect(rows[0].fillFrom).toBe(ordinary);
    expect(rows[rows.length - 1].fillTo).toBe(ordinary + gains);
    for (let i = 1; i < rows.length; i++) expect(rows[i].fillFrom).toBe(rows[i - 1].fillTo);
    // Each filled range stays inside its own bracket
    for (const row of rows) {
      expect(row.fillFrom).toBeGreaterThanOrEqual(row.from);
      expect(row.fillTo).toBeLessThanOrEqual(row.to);
    }
  });

  it('places gains wholly inside one bracket when ordinary income is already above the lower ones', () => {
    const [row, ...others] = capitalGainsBracketRows(200011, 13627.39, false, context.federal);
    expect(others).toHaveLength(0);
    expect(row.rate).toBe(0.15);
    expect(row.fillFrom).toBe(200011);
    expect(row.fillTo).toBeCloseTo(213638.39, 2);
    expect(row.from).toBeLessThan(row.fillFrom);
    expect(row.to).toBeGreaterThan(row.fillTo);
  });

  it('shows no capital gains brackets when there are no gains', () => {
    expect(capitalGainsBracketRows(50000, 0, false, context.federal)).toEqual([]);
  });

  it('stacks gains above ordinary income', () => {
    const rows = capitalGainsBracketRows(40000, 100000, false, context.federal);
    const zeroRate = rows.find((row) => row.rate === 0);
    // Ordinary income has used part of the 0% bracket, leaving the rest for gains
    expect(zeroRate?.income).toBe(zeroRate!.to - 40000);
    expect(rows.reduce((sum, row) => sum + row.income, 0)).toBe(100000);
  });
});

describe('tax ledger', () => {
  const ledger = buildTaxLedger(WORKSHEET, evaluation, 'January 1, 2027');
  const section = (prefix: string) => {
    const found = ledger.sections.find((s) => s.title.startsWith(prefix));
    if (!found) throw new Error(`No section ${prefix}`);
    return found;
  };
  const tables = (blocks: LedgerBlock[]) =>
    blocks.filter((b): b is Extract<LedgerBlock, { kind: 'table' }> => b.kind === 'table');

  it('covers every step from inputs to payments', () => {
    expect(ledger.title).toBe('Year-End Tax Worksheet 2026');
    expect(ledger.sections.map((s) => s.title)).toEqual([
      'Summary',
      '1. Amounts entered',
      '2. Income, AGI and MAGI',
      '3. Deductions and taxable income',
      '4. Federal income tax',
      '5. State and county tax',
      `6. Medicare IRMAA surcharge in ${TAX_YEAR + 2}`,
      '7. Conversion room',
      '8. With and without the conversion',
      '9. Payments made and balance',
      'Notes',
    ]);
  });

  it('lists each entered source with its category subtotal', () => {
    const rows = tables(section('1.').blocks).flatMap((t) => t.rows);
    const pension = rows.findIndex((r) => r[0] === 'Pension');
    expect(rows[pension][3]).toBe('$20,000.00');
    expect(rows[pension + 1]).toEqual(['   pension source', '$15,000.00', '$5,000.00', '$20,000.00']);
  });

  it('prints each note below the amounts, numbered to match its source', () => {
    const sheet: TaxWorksheet = {
      ...createTaxWorksheet(TAX_YEAR),
      rows: {
        taxableInterest: [
          { id: 'a', name: 'Bank', actual: 5000, expected: null, note: 'Paid monthly.\n\nDecember lands on the 15th.' },
          { id: 'b', name: 'Credit union', actual: 100, expected: null },
          { id: 'c', name: 'CD', actual: 800, expected: null, note: '   ' },
        ],
        pension: [{ id: 'd', name: 'State pension', actual: 20000, expected: 2000, note: 'Includes the COLA.' }],
      },
    };
    const noted = buildTaxLedger(sheet, evaluateTaxWorksheet(INPUTS, sheet), 'January 1, 2027');
    const blocks = noted.sections.find((s) => s.title === '1. Amounts entered')!.blocks;
    const sources = blocks.flatMap((b) => (b.kind === 'table' ? b.rows.map((row) => row[0].trim()) : []));
    const texts = blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : []));
    const notes = texts.slice(texts.indexOf('Notes on sources') + 1);

    expect(sources).toContain('Credit union');
    expect(sources).toContain('CD');
    expect(sources.filter((name) => /\[\d+\]$/.test(name))).toHaveLength(2);
    for (const source of sources.filter((name) => /\[\d+\]$/.test(name))) {
      const marker = source.match(/\[\d+\]$/)![0];
      expect(notes.some((text) => text.startsWith(marker))).toBe(true);
    }
    expect(notes).toContain('Paid monthly.');
    expect(notes).toContain('December lands on the 15th.');
    expect(notes).toContain('Includes the COLA.');
    expect(notes).not.toContain('');
  });

  it('adds no notes heading when no source has a note', () => {
    const blocks = ledger.sections.flatMap((s) => s.blocks);
    expect(blocks.some((b) => b.kind === 'text' && b.text === 'Notes on sources')).toBe(false);
  });

  it('skips groups with nothing entered', () => {
    const titles = tables(section('1.').blocks).map((t) => t.title);
    expect(titles).toContain('Work & Retirement Income');
    expect(titles).not.toContain('Other Income');
  });

  it('shows a bracket table and its total for both cases', () => {
    const federal = tables(section('4.').blocks).filter((t) => t.title === 'Federal tax on ordinary income');
    expect(federal).toHaveLength(2);
    const lastRow = federal[1].rows[federal[1].rows.length - 1];
    expect(lastRow[0]).toBe('Total');
    expect(lastRow[4]).toBe(
      new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(withConversion.federalOrdinaryTax)
    );
  });

  it('states the NIIT threshold, the AGI used and the rate', () => {
    const niit = ledger.sections
      .find((s) => s.title.startsWith('4.'))
      ?.blocks.filter((b): b is Extract<LedgerBlock, { kind: 'lines' }> => b.kind === 'lines')
      .map((b) => b.explanation)
      .find((e) => e.title === 'Net investment income tax');
    const labels = niit?.lines.map((l) => l.label) ?? [];
    expect(labels.some((l) => l.includes('$250,000.00 threshold') && l.startsWith('AGI of $'))).toBe(true);
    expect(labels.some((l) => l.includes('3.8% of the amount taxed'))).toBe(true);
  });

  describe('IRMAA threshold source', () => {
    const latestTableYear = Math.max(...getPublishedIrmaaTableYears());
    const ledgerFor = (taxYear: number, irmaaLimitOverrides?: Record<number, number>) => {
      const sheet = { ...WORKSHEET, taxYear, irmaaLimitOverrides };
      return buildTaxLedger(sheet, evaluateTaxWorksheet(INPUTS, sheet), 'January 1, 2030');
    };
    const irmaaSection = (l: ReturnType<typeof ledgerFor>) => l.sections.find((s) => s.title.startsWith('6.'))!;
    const textOf = (l: ReturnType<typeof ledgerFor>) =>
      irmaaSection(l)
        .blocks.filter((b): b is Extract<LedgerBlock, { kind: 'text' }> => b.kind === 'text')
        .map((b) => b.text)
        .join('\n');
    const thresholdRow = (l: ReturnType<typeof ledgerFor>) =>
      tables(l.sections[0].blocks)
        .flatMap((t) => t.rows)
        .find((r) => r[0] === 'IRMAA thresholds');

    it('warns that the thresholds are an estimate when none is published for the surcharge year', () => {
      const unpublished = ledgerFor(latestTableYear + 1);
      expect(textOf(unpublished)).toContain('have not been published');
      expect(thresholdRow(unpublished)?.[1]).toContain('estimate');
    });

    it('does not warn when a table is published for the surcharge year', () => {
      const published = ledgerFor(latestTableYear - STATUTORY_IRMAA_LOOKBACK_YEARS);
      expect(textOf(published)).not.toContain('have not been published');
      expect(thresholdRow(published)?.[1]).toContain('published');
    });

    it('labels the limits you entered', () => {
      const yours = ledgerFor(latestTableYear + 1, { 1: 999000 });
      expect(textOf(yours)).toContain('Your own limits are used for tier 1');
      const tiers = tables(irmaaSection(yours).blocks).find((t) => t.title === 'Surcharge tiers');
      expect(tiers?.rows[1][1]).toContain('(your estimate)');
      expect(tiers?.rows[0][1]).not.toContain('(your estimate)');
    });
  });

  it('marks the IRMAA tier each case falls in', () => {
    const tiers = tables(section('6.').blocks).find((t) => t.title === 'Surcharge tiers');
    const marked = tiers?.rows.map((r) => r[3]).join(' ') ?? '';
    expect(marked).toContain('Without conversion');
    expect(marked).toContain('With conversion');
  });

  it('compares every conversion target and bolds the selected one', () => {
    const targets = tables(section('7.').blocks).find((t) => t.title === 'Every target compared');
    expect(targets?.rows).toHaveLength(evaluation.options.length);
    const selectedIndex = evaluation.options.findIndex((o) => o.target.id === selected.target.id);
    expect(targets?.boldRows).toEqual([selectedIndex]);
  });

  it('reports the balance owed in both cases', () => {
    const federal = tables(section('9.').blocks).find((t) => t.title === 'Federal balance');
    const format = (v: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(v);
    expect(federal?.rows[2][1]).toBe(format(baseline.federalTax - baseline.federalPayments));
    expect(federal?.rows[2][2]).toBe(format(withConversion.federalTax - withConversion.federalPayments));
  });

  it('uses the same comparison rows as the on-screen breakdown', () => {
    const rows = getBreakdownRows('FL', TAX_YEAR + 2, baseline);
    const table = tables(section('8.').blocks)[0];
    expect(table.rows.map((r) => r[0])).toEqual(rows.map((r) => r.label));
  });

  describe('effective rates', () => {
    const rows = getBreakdownRows('FL', TAX_YEAR + 2, baseline);
    const row = (prefix: string) => rows.find((r) => r.label.startsWith(prefix))!;

    it('divides each tax by AGI', () => {
      expect(row('Federal effective').value(baseline)).toBeCloseTo(baseline.federalTax / baseline.agi);
      expect(row('State and local effective').value(baseline)).toBeCloseTo(
        (baseline.stateTax + baseline.localTax) / baseline.agi
      );
      expect(row('Combined effective').value(baseline)).toBeCloseTo(baseline.totalIncomeTax / baseline.agi);
    });

    it('measures the rate on the conversion as added tax over the amount converted', () => {
      expect(withConversion.conversion).toBeGreaterThan(0);
      expect(row('Effective rate on the conversion').value(withConversion)).toBeCloseTo(
        selected.extraIncomeTax / selected.room
      );
    });

    it('shows a dash for the rate on the conversion when nothing is converted', () => {
      const printed = tables(section('8.').blocks)[0].rows.find((r) => r[0].startsWith('Effective rate on'))!;
      expect(printed[1]).toBe('—');
      expect(printed[2]).toMatch(/^\d+\.\d%$/);
      expect(printed[3]).toBe('—');
    });

    it('shows changes in a rate as percentage points', () => {
      expect(formatBreakdownChange(row('Combined effective'), 0.1, 0.125, String)).toBe('2.5 pts');
      expect(formatBreakdownChange(row('Combined effective'), 0.1, 0.0999999, String)).toBe('0.0 pts');
    });

    it('is zero when there is no AGI', () => {
      const empty = createTaxWorksheet(TAX_YEAR);
      const { baseline: nothing } = evaluateTaxWorksheet(INPUTS, empty);
      expect(row('Combined effective').value(nothing)).toBe(0);
    });
  });

  it('says so when nothing has been entered', () => {
    const empty = createTaxWorksheet(TAX_YEAR);
    const emptyLedger = buildTaxLedger(empty, evaluateTaxWorksheet(INPUTS, empty), 'January 1, 2027');
    const inputs = emptyLedger.sections.find((s) => s.title.startsWith('1.'));
    expect(inputs?.blocks.some((b) => b.kind === 'text' && b.text === 'No amounts have been entered.')).toBe(true);
  });
});
