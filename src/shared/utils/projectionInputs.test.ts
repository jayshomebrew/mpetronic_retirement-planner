import { describe, it, expect } from 'vitest';
import type { AppStateInputs } from '../../types';
import { createTaxWorksheet } from '../../engine/taxWorksheetEngine';
import { isSameForProjection } from './projectionInputs';

const plan = { isConfigured: true, annualLivingExpenses: 80000, you: { birthDate: '1963-06-15' } } as AppStateInputs;

describe('isSameForProjection', () => {
  it('ignores changes to tax worksheets', () => {
    const edited = { ...plan, taxWorksheets: { 2026: createTaxWorksheet(2026) } };
    expect(isSameForProjection(plan, edited)).toBe(true);
  });

  it('detects a change to any other field', () => {
    expect(isSameForProjection(plan, { ...plan, annualLivingExpenses: 90000 })).toBe(false);
    expect(isSameForProjection(plan, { ...plan, you: { ...plan.you } })).toBe(false);
  });

  it('detects a field being added', () => {
    expect(isSameForProjection(plan, { ...plan, priorTaxReturnMAGI: { 2025: 1 } })).toBe(false);
  });
});
