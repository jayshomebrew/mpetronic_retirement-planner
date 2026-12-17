import type { TaxWorksheetCategoryId } from '../types';

export interface CategoryDefinition {
  id: TaxWorksheetCategoryId;
  label: string;
  hint?: string;
}

export const CATEGORY_GROUPS: { title: string; categories: CategoryDefinition[] }[] = [
  {
    title: 'Work & Retirement Income',
    categories: [
      { id: 'wages', label: 'Taxable wages', hint: 'W-2 box 1: pay after pre-tax deductions such as 401(k), HSA and health premiums' },
      { id: 'pension', label: 'Pension' },
      { id: 'socialSecurity', label: 'Social Security benefits', hint: 'Gross benefit. The taxable part is calculated for you.' },
      { id: 'iraWithdrawals', label: 'Traditional IRA / 401(k) withdrawals', hint: 'Including RMDs and any amount sent to charity as a QCD' },
      { id: 'rothConversions', label: 'Roth conversions already done', hint: 'Conversions completed earlier this year' },
    ],
  },
  {
    title: 'Investment Income',
    categories: [
      { id: 'taxableInterest', label: 'Taxable interest', hint: 'Banks, CDs, money markets, corporate bonds' },
      { id: 'treasuryInterest', label: 'US Treasury interest', hint: 'Exempt from state tax. Do not also list it above.' },
      { id: 'taxExemptInterest', label: 'Tax-exempt interest', hint: 'Municipal bonds. Counts toward IRMAA.' },
      { id: 'ordinaryDividends', label: 'Ordinary dividends', hint: 'Total dividends, including the qualified ones (1099-DIV box 1a)' },
      { id: 'qualifiedDividends', label: 'Qualified portion of those dividends', hint: '1099-DIV box 1b' },
      { id: 'shortTermGains', label: 'Short-term capital gains', hint: 'Enter a net loss as a negative number' },
      { id: 'longTermGains', label: 'Long-term capital gains', hint: 'Including fund capital gain distributions. Enter a net loss as negative.' },
      { id: 'capitalLossCarryover', label: 'Capital loss carried over from last year', hint: 'Enter as a positive number' },
    ],
  },
  {
    title: 'Other Income',
    categories: [{ id: 'otherIncome', label: 'Other taxable income' }],
  },
  {
    title: 'Adjustments & Deductions',
    categories: [
      { id: 'hsaContributions', label: 'HSA contributions', hint: 'Only those not already taken out of wages' },
      { id: 'iraContributions', label: 'Deductible IRA contributions' },
      { id: 'qcds', label: 'Qualified charitable distributions (QCDs)', hint: 'The part of your IRA withdrawals paid directly to charity' },
      { id: 'propertyTaxes', label: 'Property taxes', hint: 'Real estate and personal property taxes only' },
      { id: 'mortgageInterest', label: 'Mortgage interest' },
      { id: 'charitableGifts', label: 'Charitable gifts', hint: 'Gifts other than QCDs' },
    ],
  },
  {
    title: 'Tax Payments Made',
    categories: [
      { id: 'federalWithholding', label: 'Federal withholding' },
      { id: 'federalEstimated', label: 'Federal estimated payments' },
      { id: 'stateWithholding', label: 'State withholding' },
      { id: 'stateEstimated', label: 'State estimated payments' },
    ],
  },
];
