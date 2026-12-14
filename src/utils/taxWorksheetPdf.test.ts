import { describe, it, expect } from 'vitest';
import type { AppStateInputs, TaxWorksheet } from '../types';
import { createTaxWorksheet, evaluateTaxWorksheet } from '../engine/taxWorksheetEngine';
import { buildTaxLedger } from '../engine/taxWorksheetLedger';
import { generateTaxWorksheetPdfBlob } from './taxWorksheetPdf';

const INPUTS = {
  isSingleFiler: false,
  you: { birthDate: '1958-06-15' },
  wife: { birthDate: '1960-06-15' },
  jurisdiction: { currentState: 'FL', targetState: 'FL', relocationYear: null },
} as AppStateInputs;

describe('generateTaxWorksheetPdfBlob', () => {
  it('renders a worksheet ledger to a PDF file', async () => {
    const worksheet: TaxWorksheet = {
      ...createTaxWorksheet(2026),
      rows: {
        pension: [{ id: 'a', name: 'State pension', actual: 20000, expected: 2000 }],
        taxableInterest: [{ id: 'b', name: 'Bank', actual: 5000, expected: null }],
        propertyTaxes: [{ id: 'c', name: 'County', actual: 9000, expected: null }],
      },
    };
    const ledger = buildTaxLedger(worksheet, evaluateTaxWorksheet(INPUTS, worksheet), 'January 1, 2027');
    const blob = await generateTaxWorksheetPdfBlob(ledger);

    expect(blob.type).toBe('application/pdf');
    const header = new TextDecoder().decode((await blob.arrayBuffer()).slice(0, 5));
    expect(header).toBe('%PDF-');
    expect(blob.size).toBeGreaterThan(2000);
  }, 30000);
});
