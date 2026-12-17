import { describe, it, expect } from 'vitest';
import type { AppStateInputs, TaxWorksheet, TaxWorksheetCategoryId } from '../types';
import { createTaxWorksheet, evaluateTaxWorksheet } from './taxWorksheetEngine';
import {
  explainAddedIrmaa,
  explainAddedTax,
  explainBalance,
  explainMagi,
  explainPayments,
  explainRoom,
  explainTaxableIncome,
  explainTotalTax,
  sumUntilFirstTotal,
} from './taxWorksheetExplanations';

const TAX_YEAR = 2026;
const IRMAA_YEAR = TAX_YEAR + 2;

const INPUTS = {
  isSingleFiler: false,
  you: { birthDate: '1958-06-15' },
  wife: { birthDate: '1960-06-15' },
  jurisdiction: { currentState: 'FL', targetState: 'FL', relocationYear: null },
} as AppStateInputs;

function makeWorksheet(amounts: Partial<Record<TaxWorksheetCategoryId, number>>): TaxWorksheet {
  const rows: TaxWorksheet['rows'] = {};
  for (const [id, amount] of Object.entries(amounts)) {
    rows[id as TaxWorksheetCategoryId] = [{ id, name: id, actual: amount, expected: null }];
  }
  return { ...createTaxWorksheet(TAX_YEAR), rows };
}

const WORKSHEET = makeWorksheet({
  pension: 20000,
  socialSecurity: 40000,
  iraWithdrawals: 30000,
  qcds: 5000,
  rothConversions: 4000,
  taxableInterest: 6000,
  treasuryInterest: 1500,
  taxExemptInterest: 2500,
  ordinaryDividends: 9000,
  qualifiedDividends: 7000,
  shortTermGains: 1000,
  longTermGains: 12000,
  otherIncome: 800,
  hsaContributions: 1200,
  propertyTaxes: 9000,
  mortgageInterest: 6000,
  charitableGifts: 2000,
  federalWithholding: 8000,
  federalEstimated: 3000,
  stateWithholding: 100,
  stateEstimated: 200,
});

describe('worksheet explanations', () => {
  const evaluation = evaluateTaxWorksheet(INPUTS, WORKSHEET);
  const { baseline, totals, selected } = evaluation;
  const withConversion = selected.result;

  it('adds the income lines up to AGI and then MAGI', () => {
    const explanation = explainMagi(totals, baseline);
    const toAgi = sumUntilFirstTotal(explanation);
    expect(toAgi.total).toBeCloseTo(baseline.agi, 2);
    expect(toAgi.sum).toBeCloseTo(baseline.agi, 2);

    const magiLine = explanation.lines[explanation.lines.length - 1];
    expect(magiLine.amount).toBeCloseTo(baseline.magi, 2);
    expect(baseline.agi + totals.taxExemptInterest).toBeCloseTo(baseline.magi, 2);
  });

  it('takes the QCD out of the IRA withdrawals shown', () => {
    const line = explainMagi(totals, baseline).lines.find((l) => l.label.startsWith('Traditional IRA'));
    expect(line?.amount).toBe(25000);
    expect(line?.label).toContain('after $5,000 of QCDs');
  });

  it('states the QCD limit when the entered QCDs exceed what is allowed', () => {
    const overLimit = makeWorksheet({ iraWithdrawals: 300000, qcds: 250000 });
    const result = evaluateTaxWorksheet(INPUTS, overLimit);
    const line = explainMagi(result.totals, result.baseline).lines.find((l) =>
      l.label.startsWith('Traditional IRA')
    );
    expect(line?.label).toContain('limited to');
    expect(line?.label).toContain(`$${result.baseline.qcdLimitPerPerson.toLocaleString('en-US')} per person`);
  });

  it('explains the Social Security taxability levels', () => {
    const { note, lines } = explainMagi(totals, baseline);
    const label = lines.find((l) => l.label.startsWith('Taxable Social Security'))?.label ?? '';
    expect(label).toContain('$40,000 received');
    expect(label).toContain('at most 85% taxable');
    expect(note).toContain('$32,000');
    expect(note).toContain('$44,000');
    expect(note).toContain('Up to 50%');
  });

  it('states the single filer Social Security levels for a single return', () => {
    const single = { ...INPUTS, isSingleFiler: true } as AppStateInputs;
    const result = evaluateTaxWorksheet(single, WORKSHEET);
    const { note } = explainMagi(result.totals, result.baseline);
    expect(note).toContain('$25,000');
    expect(note).toContain('$34,000');
  });

  it('shows the limit on a capital loss deduction', () => {
    const loss = makeWorksheet({ longTermGains: -10000 });
    const result = evaluateTaxWorksheet(INPUTS, loss);
    const line = explainMagi(result.totals, result.baseline).lines.find((l) => l.label.startsWith('Capital loss'));
    expect(line?.label).toContain('limit $3,000 a year');
    expect(line?.amount).toBe(-3000);
  });

  it('breaks the standard deduction into its base and age additions', () => {
    const lines = explainTaxableIncome(totals, baseline).lines;
    const comparison = lines.find((l) => l.label.startsWith('Standard deduction for comparison'));
    expect(comparison?.label).toContain(`$${baseline.standardBase.toLocaleString('en-US')} base`);
    expect(comparison?.label).toContain('for 2 filers age 65 or older');
    expect(baseline.standardBase + baseline.standardAgedAddition).toBeCloseTo(baseline.standardDeduction, 2);
  });

  it('describes the senior deduction and its phase-out', () => {
    const plain = explainTaxableIncome(totals, baseline).lines.find((l) => l.label.startsWith('Senior deduction'));
    expect(plain?.label).toContain('$6,000 for each of 2 filers age 65 or older');
    expect(plain?.label).not.toContain('less');

    const rich = evaluateTaxWorksheet(INPUTS, makeWorksheet({ wages: 300000 }));
    const reduced = explainTaxableIncome(rich.totals, rich.baseline).lines.find((l) =>
      l.label.startsWith('Senior deduction')
    );
    expect(reduced?.label).toContain('6% of MAGI over $150,000');
    expect(reduced?.label).toContain(`less $${(rich.baseline.seniorDeductionGross - rich.baseline.seniorDeduction).toLocaleString('en-US')}`);
  });

  it('names the SALT cap in the itemized line', () => {
    const line = explainTaxableIncome(totals, baseline).lines.find((l) => l.label.includes('SALT cap'));
    expect(line?.label).toContain(`$${Math.round(baseline.saltCap).toLocaleString('en-US')} SALT cap`);
  });

  it('gives the percentage behind the charitable AGI floor', () => {
    const line = explainTaxableIncome(totals, baseline).lines.find((l) => l.label.includes('charitable gifts'));
    expect(line?.label).toContain('0.5% of AGI floor');
  });

  it('gives the MAGI range of each IRMAA tier', () => {
    const labels = explainAddedIrmaa(baseline, withConversion, 2028).lines.map((l) => l.label).join('|');
    expect(labels).toContain(`MAGI up to $${baseline.irmaaTierLimit.toLocaleString('en-US')}`);
  });

  it('subtracts the deductions from AGI to reach taxable income', () => {
    const explanation = explainTaxableIncome(totals, baseline);
    const { sum, total } = sumUntilFirstTotal(explanation);
    expect(total).toBeCloseTo(baseline.taxableIncome, 2);
    expect(sum).toBeCloseTo(baseline.taxableIncome, 2);
  });

  it('lists the itemized pieces so they add up to the itemized total', () => {
    const lines = explainTaxableIncome(totals, baseline).lines.filter(
      (l) => l.info && l.label.startsWith('Itemized:')
    );
    const itemizedTotal = lines.reduce((sum, l) => sum + l.amount, 0);
    expect(itemizedTotal).toBeCloseTo(baseline.itemizedDeduction, 2);
    expect(lines.map((l) => l.label).join('|')).toContain('charitable gifts');
  });

  it('states the AGI floor that reduces the charitable gifts', () => {
    const gifts = explainTaxableIncome(totals, baseline).lines.find((l) => l.label.includes('charitable gifts'));
    const floor = totals.charitableGifts - (gifts?.amount ?? 0);
    expect(floor).toBeGreaterThan(0);
    expect(gifts?.label).toContain('AGI floor');
    expect(gifts?.label).toContain('$2,000');
  });

  it('breaks the total tax into its parts', () => {
    const { sum, total } = sumUntilFirstTotal(explainTotalTax(withConversion, 'FL'));
    expect(total).toBeCloseTo(withConversion.totalIncomeTax, 2);
    expect(sum).toBeCloseTo(withConversion.totalIncomeTax, 2);
  });

  it('shows the added tax as with-conversion minus without', () => {
    const { sum, total } = sumUntilFirstTotal(explainAddedTax(baseline, withConversion));
    expect(total).toBeCloseTo(selected.extraIncomeTax, 2);
    expect(sum).toBeCloseTo(selected.extraIncomeTax, 2);
  });

  it('shows the added IRMAA as the difference between the two surcharges', () => {
    const { sum, total } = sumUntilFirstTotal(explainAddedIrmaa(baseline, withConversion, IRMAA_YEAR));
    expect(total).toBe(selected.extraIrmaaSurcharge);
    expect(sum).toBe(selected.extraIrmaaSurcharge);
  });

  it('adds withholding and estimated payments, then nets them against the tax', () => {
    const payments = explainPayments('Federal', 'Withholding', 'Estimated', totals.federalWithholding, totals.federalEstimated);
    expect(sumUntilFirstTotal(payments).total).toBe(11000);

    const balance = explainBalance('Federal balance', 'Federal tax', withConversion.federalTax, withConversion.federalPayments);
    const { sum, total } = sumUntilFirstTotal(balance);
    expect(total).toBeCloseTo(withConversion.federalBalanceDue, 2);
    expect(sum).toBeCloseTo(withConversion.federalBalanceDue, 2);
  });

  it('ends the room explanation on the solved conversion amount', () => {
    const explanation = explainRoom(selected, baseline, 'MAGI', 0);
    const last = explanation.lines[explanation.lines.length - 1];
    expect(last.amount).toBe(selected.room);
    expect(explanation.lines[0].amount).toBe(selected.target.limit);
  });

  it('lists the safety buffer and a ceiling below the limit', () => {
    const explanation = explainRoom(selected, baseline, 'MAGI', 5000);
    expect(explanation.lines.find((l) => l.label === 'Safety buffer')?.amount).toBe(-5000);
    expect(explanation.lines.find((l) => l.label === 'Ceiling')?.amount).toBe(selected.target.limit - 5000);
  });
});
