import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X, TrendingUp, TrendingDown, Wallet, Activity, ShieldAlert, Shield, Award } from 'lucide-react';
import { SimulationResultRow, AppStateInputs, DEFAULT_YOUR_LONGEVITY_AGE } from '../types';
import { getIrmaaTiersForRow } from '../engine/simulationEngine';
import { SankeyFlowDiagram } from './SankeyFlowDiagram';

interface RowInspectionDialogProps {
  isOpen: boolean;
  onClose: () => void;
  row: SimulationResultRow | null;
  prevRow: SimulationResultRow | null;
  inputs: AppStateInputs;
  ledger: SimulationResultRow[];
  onSelectRow: (row: SimulationResultRow) => void;
}

export const RowInspectionDialog: React.FC<RowInspectionDialogProps> = ({
  isOpen,
  onClose,
  row,
  prevRow,
  inputs,
  ledger,
  onSelectRow
}) => {
  const [activeTab, setActiveTab] = useState<'income' | 'expenses' | 'assets' | 'irmaa' | 'flow'>('flow'); // Default to 'flow' for beautiful high-level starting visual!

  // Ages and Filer Status
  const isSingle = row ? row.isSingleReturn : false;
  const isSurvivorYear = !inputs.isSingleFiler && isSingle;
  // The survivor is whichever spouse has not reached their longevity age in this row
  const survivorIsWife = !!row && row.yourAge >= (inputs.you.longevityAge ?? DEFAULT_YOUR_LONGEVITY_AGE);
  const survivorLabel = row
    ? (survivorIsWife ? `${inputs.wife.name || 'Spouse'} (Survivor, Age ${row.wifeAge})` : `${inputs.you.name || 'You'} (Survivor, Age ${row.yourAge})`)
    : '';

  const currentIndex = row ? ledger.findIndex(r => r.year === row.year) : -1;
  const handlePrev = useCallback(() => {
    if (currentIndex > 0) {
      onSelectRow(ledger[currentIndex - 1]);
    }
  }, [currentIndex, ledger, onSelectRow]);

  const handleNext = useCallback(() => {
    if (currentIndex >= 0 && currentIndex < ledger.length - 1) {
      onSelectRow(ledger[currentIndex + 1]);
    }
  }, [currentIndex, ledger, onSelectRow]);

  // Keyboard navigation for Up/Down/Left/Right arrow keys and Escape
  useEffect(() => {
    if (!isOpen || !row) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't intercept if user is focused on an interactive input element
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) {
        return;
      }

      if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        handlePrev();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        handleNext();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, row, handlePrev, handleNext, onClose]);

  if (!isOpen || !row) return null;

  const formatCurrency = (val: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 0
    }).format(val);
  };

  // 1. Income & MAGI Calculations
  const salary = (row.yourSalary || 0) + (row.wifeSalary || 0);
  const rmd = row.yourRMD + row.wifeRMD;
  const rothConv = row.intentionalRothConversion;
  const pretaxDrawdown = row.otherTaxableIncome;
  const capitalGains = row.capitalGainsTriggered;
  const totalSS = row.yourSS + row.wifeSS;
  const taxableSS = row.taxableSS;
  const ssTaxedPercent = totalSS > 0 ? Math.round((taxableSS / totalSS) * 100) : 0;

  // 2. Outflows & Expenses
  const medicareSurchargeAnnual = row.combinedSurchargeAnnual;
  const medicareBaseAnnual = row.medicareBasePremiums;
  const preMedicareAnnual = row.preMedicareHealthcareCost;

  // 3. Asset starting balances
  const effectivePrevRow = prevRow || (currentIndex > 0 ? ledger[currentIndex - 1] : null);
  const startYourPreTax = effectivePrevRow ? effectivePrevRow.endYourPreTaxIRA : (inputs.portfolio.yourPreTaxIRA || 0);
  const startWifePreTax = effectivePrevRow ? effectivePrevRow.endWifePreTaxIRA : (inputs.isSingleFiler ? 0 : inputs.portfolio.wifePreTaxIRA || 0);
  const startPreTax = startYourPreTax + startWifePreTax;

  const startYourRoth = effectivePrevRow ? effectivePrevRow.endYourRothIRA : (inputs.portfolio.yourRothIRA || 0);
  const startWifeRoth = effectivePrevRow ? effectivePrevRow.endWifeRothIRA : (inputs.isSingleFiler ? 0 : inputs.portfolio.wifeRothIRA || 0);
  const startRoth = startYourRoth + startWifeRoth;

  const startYourTaxable = effectivePrevRow ? effectivePrevRow.endYourTaxableBrokerage : (inputs.portfolio.yourTaxableBrokerage || 0);
  const startWifeTaxable = effectivePrevRow ? effectivePrevRow.endWifeTaxableBrokerage : (inputs.isSingleFiler ? 0 : inputs.portfolio.wifeTaxableBrokerage || 0);
  const startTaxable = startYourTaxable + startWifeTaxable;

  const startYourCash = effectivePrevRow ? effectivePrevRow.endYourCash : (inputs.portfolio.yourCash || 0);
  const startWifeCash = effectivePrevRow ? effectivePrevRow.endWifeCash : (inputs.isSingleFiler ? 0 : inputs.portfolio.wifeCash || 0);
  const startCash = startYourCash + startWifeCash;

  // Ending balances
  const endPreTax = row.endYourPreTaxIRA + row.endWifePreTaxIRA;
  const endRoth = row.endYourRothIRA + row.endWifeRothIRA;
  const endTaxable = row.endYourTaxableBrokerage + row.endWifeTaxableBrokerage;
  const endCash = row.endYourCash + row.endWifeCash;
  const endBasis = row.endYourTaxableBasis + row.endWifeTaxableBasis;

  // Flows & Growth
  const totalRMD = row.yourRMD + row.wifeRMD;
  const extraDrawdownPreTax = row.drawdownPreTax;
  const preTaxGrowth = endPreTax - startPreTax + totalRMD + extraDrawdownPreTax;

  const rothConversion = row.intentionalRothConversion;
  const rothDrawdown = row.drawdownRoth;
  const rothGrowth = endRoth - startRoth - rothConversion + rothDrawdown;

  const surplus = Math.max(0, row.incomeInflow - row.totalExpenses);
  const netTaxableFlow = surplus - row.drawdownTaxable;
  const taxableGrowth = endTaxable - startTaxable - netTaxableFlow;

  const cashDrawdown = row.drawdownCash;
  const cashInterest = row.taxableInterest;

  // 4. Surcharge Cliffs & Limits
  const irmaaTierSet = getIrmaaTiersForRow(row, inputs).tiers;
  const irmaaTiers = (row.irmaaUsesSingleTiers ?? isSingle) ? irmaaTierSet.single : irmaaTierSet.mfj;
  const currentTier = irmaaTiers.find(t => t.tierNumber === row.surchargeTier) || irmaaTiers[0];

  // Find limits for this year's surcharge tier (based on t-2 MAGI)
  const tierMinLimit = row.surchargeTier === 0 ? 0 : irmaaTiers[row.surchargeTier - 1].limit;
  const tierMaxLimit = currentTier.limit;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm transition-all duration-300">
      <div className="w-full max-w-7xl bg-slate-900/95 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden glass-panel backdrop-blur-xl transition-all duration-300 transform scale-100 flex flex-col h-[85vh] max-h-[900px]">
        
        {/* Header */}
        <div className="p-6 border-b border-slate-800 flex flex-col md:flex-row justify-between md:items-center gap-4 bg-slate-900/50">
          <div>
            <h3 className="text-lg font-black text-slate-100 tracking-tight flex items-center gap-2">
              <Activity className="w-5 h-5 text-emerald-400" />
              Detailed Year {row.year} Financial Inspector
            </h3>
            <p className="text-xs text-slate-400 mt-1 flex flex-wrap gap-x-2 gap-y-1">
              <span>{inputs.isSingleFiler ? 'Single Filer' : isSurvivorYear ? survivorLabel : `${inputs.you.name || 'You'} (Age ${row.yourAge}) & ${inputs.wife.name || 'Spouse'} (Age ${row.wifeAge})`}</span>
              <span className="text-slate-600">|</span>
              <span>CPI Factor: <span className="font-mono">{row.cpiFactor.toFixed(3)}</span></span>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handlePrev}
              disabled={currentIndex <= 0}
              className="px-3 py-1.5 text-slate-400 hover:text-slate-100 disabled:text-slate-600 disabled:opacity-40 bg-slate-800/40 hover:bg-slate-800/80 border border-slate-700/30 rounded-lg transition-all cursor-pointer flex items-center gap-1 text-xs font-bold disabled:cursor-not-allowed"
            >
              <span>← Prev Year</span>
            </button>
            <button
              onClick={handleNext}
              disabled={currentIndex === -1 || currentIndex >= ledger.length - 1}
              className="px-3 py-1.5 text-slate-400 hover:text-slate-100 disabled:text-slate-600 disabled:opacity-40 bg-slate-800/40 hover:bg-slate-800/80 border border-slate-700/30 rounded-lg transition-all cursor-pointer flex items-center gap-1 text-xs font-bold disabled:cursor-not-allowed"
            >
              <span>Next Year →</span>
            </button>
            <div className="w-[1px] h-5 bg-slate-800 mx-1" />
            <button 
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-100 bg-slate-800/40 hover:bg-slate-800 border border-slate-700/30 rounded-lg transition-all cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex flex-wrap border-b border-slate-800/50 bg-slate-900/20 px-6 py-2 gap-2 text-xs font-bold">
          <button
            onClick={() => setActiveTab('flow')}
            className={`px-4 py-2 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer ${
              activeTab === 'flow' 
                ? 'bg-purple-500/10 text-purple-400 border border-purple-500/20' 
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Activity className="w-4 h-4" />
            Sankey Cash Flow
          </button>
          <button
            onClick={() => setActiveTab('income')}
            className={`px-4 py-2 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer ${
              activeTab === 'income' 
                ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' 
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <TrendingUp className="w-4 h-4" />
            Income & MAGI
          </button>
          <button
            onClick={() => setActiveTab('expenses')}
            className={`px-4 py-2 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer ${
              activeTab === 'expenses' 
                ? 'bg-rose-500/10 text-rose-400 border border-rose-500/20' 
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <TrendingDown className="w-4 h-4" />
            Expenses & Outflows
          </button>
          <button
            onClick={() => setActiveTab('assets')}
            className={`px-4 py-2 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer ${
              activeTab === 'assets' 
                ? 'bg-blue-500/10 text-blue-400 border border-blue-500/20' 
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Wallet className="w-4 h-4" />
            Asset Flows
          </button>
          <button
            onClick={() => setActiveTab('irmaa')}
            className={`px-4 py-2 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer ${
              activeTab === 'irmaa' 
                ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20' 
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <ShieldAlert className="w-4 h-4" />
            Medicare & IRMAA
          </button>
        </div>

        {/* Modal Body content (scrollable) */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          
          {activeTab === 'flow' && (
            <SankeyFlowDiagram row={row} />
          )}

          {activeTab === 'income' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* MAGI components card */}
                <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 space-y-3.5">
                  <h4 className="text-sm font-extrabold text-slate-300 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-800 pb-2">
                    <TrendingUp className="w-4 h-4 text-emerald-400" />
                    Income Components
                  </h4>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Gross Salary (Active Work):</span>
                      <span className="font-mono text-slate-200">{formatCurrency(salary)}</span>
                    </div>
                    {row.employee401kContribution !== undefined && row.employee401kContribution > 0 && (
                      <div className="flex justify-between items-center pl-2 text-xs text-rose-400">
                        <span>↳ Less 401(k) Pre-Tax Contribution:</span>
                        <span className="font-mono">-{formatCurrency(row.employee401kContribution)}</span>
                      </div>
                    )}
                    {row.ficaTaxesPaid !== undefined && row.ficaTaxesPaid > 0 && (
                      <div className="flex justify-between items-center pl-2 text-xs text-rose-400">
                        <span>↳ Less FICA Payroll Taxes:</span>
                        <span className="font-mono">-{formatCurrency(row.ficaTaxesPaid)}</span>
                      </div>
                    )}
                    {row.incomeTaxWithheld !== undefined && row.incomeTaxWithheld > 0 && (
                      <div className="flex justify-between items-center pl-2 text-xs text-rose-400">
                        <span>↳ Less Est. Paycheck Tax Withholdings:</span>
                        <span className="font-mono">-{formatCurrency(row.incomeTaxWithheld)}</span>
                      </div>
                    )}
                    {row.netTakeHomeSalary !== undefined && row.netTakeHomeSalary > 0 && (
                      <div className="flex justify-between items-center pl-2 text-xs text-emerald-400 font-semibold border-t border-slate-800/60 pt-1">
                        <span>↳ Net Take-Home Salary:</span>
                        <span className="font-mono">{formatCurrency(row.netTakeHomeSalary)}</span>
                      </div>
                    )}
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Required Minimum Distributions (RMD):</span>
                      <span className="font-mono text-slate-200">{formatCurrency(rmd)}</span>
                    </div>
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Extra Pre-Tax Drawdowns:</span>
                      <span className="font-mono text-slate-200">{formatCurrency(pretaxDrawdown)}</span>
                    </div>
                    {(row.priorYearTaxFundingPreTaxDraw ?? 0) > 0 && (
                      <div className="flex justify-between items-center pl-4 text-xs">
                        <span className="text-slate-500">of which drawn to pay last year's taxes:</span>
                        <span className="font-mono text-slate-400">{formatCurrency(row.priorYearTaxFundingPreTaxDraw ?? 0)}</span>
                      </div>
                    )}
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Roth Conversions:</span>
                      <span className="font-mono text-slate-200">{formatCurrency(rothConv)}</span>
                    </div>
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Realized Capital Gains:</span>
                      <span className="font-mono text-slate-200">{formatCurrency(capitalGains)}</span>
                    </div>
                    {(row.priorYearTaxFundingGains ?? 0) > 0 && (
                      <div className="flex justify-between items-center pl-4 text-xs">
                        <span className="text-slate-500">of which realized to pay last year's taxes:</span>
                        <span className="font-mono text-slate-400">{formatCurrency(row.priorYearTaxFundingGains ?? 0)}</span>
                      </div>
                    )}
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Dividends Yield:</span>
                      <span className="font-mono text-slate-200">{formatCurrency(row.taxableDividends)}</span>
                    </div>
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Cash Interest Income:</span>
                      <span className="font-mono text-slate-200">{formatCurrency(row.taxableInterest)}</span>
                    </div>
                    {row.ssPaymentLevel !== undefined && row.ssPaymentLevel < 1 && (
                      <div className="flex justify-between items-center">
                        <span className="text-slate-400">SS Benefit Reduction:</span>
                        <span className="font-mono text-amber-400">
                          {formatCurrency(totalSS)} paid ({Math.round(row.ssPaymentLevel * 100)}% of scheduled{row.ssPaymentLevel > 0 ? ` ${formatCurrency(totalSS / row.ssPaymentLevel)}` : ''})
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Taxable Social Security:</span>
                      <span className="font-mono text-slate-200">
                        {formatCurrency(taxableSS)}
                        {totalSS > 0 && <span className="text-xs text-slate-500 font-normal ml-1">({ssTaxedPercent}% of {formatCurrency(totalSS)})</span>}
                      </span>
                    </div>
                    <div className="flex justify-between items-center border-t border-slate-800 pt-3 mt-1.5 font-bold text-base">
                      <span className="text-slate-200">Total MAGI (Income):</span>
                      <span className="font-mono text-emerald-400">{formatCurrency(row.magi)}</span>
                    </div>
                  </div>
                </div>

                {/* Tax summary card */}
                <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 space-y-3.5 flex flex-col justify-between">
                  <div className="space-y-3.5">
                    <h4 className="text-sm font-extrabold text-slate-300 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-800 pb-2">
                      <Award className="w-4 h-4 text-emerald-400" />
                      Taxable Income & Deductions
                    </h4>
                    <div className="space-y-2 text-sm">
                      <div className="flex justify-between items-center">
                        <span className="text-slate-400">Federal AGI:</span>
                        <span className="font-mono text-slate-200">{formatCurrency(row.fedAGI)}</span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-slate-400">Standard Deduction ({isSingle ? 'Single' : 'MFJ'}):</span>
                        <span className="font-mono text-rose-400">-{formatCurrency(row.standardDeduction)}</span>
                      </div>
                      <div className="flex justify-between items-center border-t border-slate-800/50 pt-2 font-semibold">
                        <span className="text-slate-300">Taxable Income:</span>
                        <span className="font-mono text-slate-200">{formatCurrency(row.taxableIncome)}</span>
                      </div>
                    </div>
                  </div>

                  <div className="bg-slate-905/20 border border-slate-800 rounded-lg p-3.5 space-y-1.5 text-sm mt-4">
                    <span className="text-slate-400 font-bold uppercase tracking-wide text-xs block">Annual Tax Liabilities</span>
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">Federal Income Tax (Base):</span>
                      <span className="font-mono text-slate-300">{formatCurrency(row.fedIncomeTax - row.niitTax)}</span>
                    </div>
                    <div className="flex justify-between items-center">
                      <span className="text-slate-400">State Income Tax:</span>
                      <span className="font-mono text-slate-300">{formatCurrency(row.stateIncomeTax)}</span>
                    </div>
                    {row.niitTax > 0 && (
                      <div className="flex justify-between items-center">
                        <span className="text-slate-400">Net Investment Income Tax (NIIT):</span>
                        <span className="font-mono text-slate-300">{formatCurrency(row.niitTax)}</span>
                      </div>
                    )}
                    <div className="flex justify-between items-center border-t border-slate-800/80 pt-1.5 mt-1 font-bold text-xs">
                      <span className="text-slate-200">Total Tax:</span>
                      <span className="font-mono text-slate-100">{formatCurrency(row.totalIncomeTax)}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'expenses' && (
            <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 space-y-4">
              <h4 className="text-sm font-extrabold text-slate-300 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-800 pb-2">
                <TrendingDown className="w-4 h-4 text-rose-400" />
                Annual Expenses & Cash Outflows
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3 text-sm">
                <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                  <span className="text-slate-400">Base Living Expenses:</span>
                  <span className="font-mono text-slate-200">{formatCurrency(row.livingExpenses)}</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                  <span className="text-slate-400">Pre-Medicare Health Insurance:</span>
                  <span className="font-mono text-slate-200">{formatCurrency(preMedicareAnnual)}</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                  <span className="text-slate-400">Medicare Base Premiums (Part B/D):</span>
                  <span className="font-mono text-slate-200">{formatCurrency(medicareBaseAnnual)}</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                  <span className="text-slate-400">Medicare IRMAA Surcharges:</span>
                  <span className="font-mono text-slate-200">{formatCurrency(medicareSurchargeAnnual)}</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                  <span className="text-slate-400">Federal Income Tax (Base):</span>
                  <span className="font-mono text-slate-200">{formatCurrency(row.fedIncomeTax - row.niitTax)}</span>
                </div>
                <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                  <span className="text-slate-400">State Income Tax:</span>
                  <span className="font-mono text-slate-200">{formatCurrency(row.stateIncomeTax)}</span>
                </div>
                {row.niitTax > 0 && (
                  <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                    <span className="text-slate-400">Net Investment Income Tax (NIIT):</span>
                    <span className="font-mono text-slate-200">{formatCurrency(row.niitTax)}</span>
                  </div>
                )}
                {(row.charitableTithe ?? 0) > 0 && (
                  <div className="flex justify-between items-center py-1 border-b border-slate-800/30">
                    <span className="text-rose-300 font-medium">Charitable Tithe (Total):</span>
                    <span className="font-mono text-rose-300 font-semibold">{formatCurrency(row.charitableTithe)}</span>
                  </div>
                )}
                {(row.qcdAmount ?? 0) > 0 && (
                  <div className="flex justify-between items-center py-1 border-b border-slate-800/30 text-xs pl-3">
                    <span className="text-sky-400">↳ Qualified Charitable Dist. (QCD):</span>
                    <span className="font-mono text-sky-400">{formatCurrency(row.qcdAmount)}</span>
                  </div>
                )}
                {(row.nonQcdTithe ?? 0) > 0 && (
                  <div className="flex justify-between items-center py-1 border-b border-slate-800/30 text-xs pl-3">
                    <span className="text-slate-400">↳ Cash / Taxable Tithe:</span>
                    <span className="font-mono text-slate-300">{formatCurrency(row.nonQcdTithe)}</span>
                  </div>
                )}
                {row.titheReserveBank !== undefined && (
                  <div className="flex justify-between items-center py-1 border-b border-slate-800/30 text-xs pl-3">
                    <span className="text-amber-400">↳ Accumulated Tithe Reserve:</span>
                    <span className="font-mono text-amber-300 font-semibold">{formatCurrency(row.titheReserveBank)}</span>
                  </div>
                )}
              </div>
              <div className="flex justify-between items-center border-t border-slate-800 pt-4 mt-2 font-bold text-sm bg-slate-900/30 p-3 rounded-lg">
                <span className="text-slate-200">Total Annual Outflow:</span>
                <span className="font-mono text-rose-400">{formatCurrency(row.totalExpenses)}</span>
              </div>
            </div>
          )}

          {activeTab === 'assets' && (
            <div className="space-y-4">
              <span className="text-xs text-slate-500 font-bold block uppercase tracking-wide">Flow of Funds & Growth Detail (Couple Combined)</span>
              
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Taxable Brokerage card */}
                <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 text-sm space-y-3">
                  <h5 className="font-bold text-slate-300 border-b border-slate-800 pb-1.5 flex justify-between text-sm">
                    <span>Taxable Brokerage</span>
                    <span className="font-mono text-slate-400">Cost Basis: {formatCurrency(endBasis)}</span>
                  </h5>
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-slate-400">
                      <span>Starting Balance:</span>
                      <span className="font-mono">{formatCurrency(startTaxable)}</span>
                    </div>
                    {netTaxableFlow >= 0 ? (
                      <div className="flex justify-between text-emerald-400">
                        <span>Surplus Reinvested:</span>
                        <span className="font-mono">+{formatCurrency(netTaxableFlow)}</span>
                      </div>
                    ) : (
                      <div className="flex justify-between text-rose-400">
                        <span>Brokerage Drawdowns:</span>
                        <span className="font-mono">-{formatCurrency(Math.abs(netTaxableFlow))}</span>
                      </div>
                    )}
                    <div className={`flex justify-between ${taxableGrowth < 0 ? 'text-rose-400' : 'text-emerald-500'}`}>
                      <span>Investment Return / Growth:</span>
                      <span className="font-mono">
                        {taxableGrowth < 0 ? `-${formatCurrency(Math.abs(taxableGrowth))}` : `+${formatCurrency(taxableGrowth)}`}
                      </span>
                    </div>
                    <div className="flex justify-between font-bold border-t border-slate-800 pt-1.5 mt-1 text-slate-200">
                      <span>Ending Balance:</span>
                      <span className="font-mono">{formatCurrency(endTaxable)}</span>
                    </div>
                  </div>
                </div>

                {/* Cash Assets card */}
                <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 text-sm space-y-3">
                  <h5 className="font-bold text-slate-300 border-b border-slate-800 pb-1.5">Cash Assets</h5>
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-slate-400">
                      <span>Starting Balance:</span>
                      <span className="font-mono">{formatCurrency(startCash)}</span>
                    </div>
                    {cashDrawdown > 0 && (
                      <div className="flex justify-between text-rose-400">
                        <span>Monthly Cash Drawdowns:</span>
                        <span className="font-mono">-{formatCurrency(cashDrawdown)}</span>
                      </div>
                    )}
                    <div className={`flex justify-between ${cashInterest < 0 ? 'text-rose-400' : 'text-emerald-500'}`}>
                      <span>Cash Interest Earned:</span>
                      <span className="font-mono">
                        {cashInterest < 0 ? `-${formatCurrency(Math.abs(cashInterest))}` : `+${formatCurrency(cashInterest)}`}
                      </span>
                    </div>
                    <div className="flex justify-between font-bold border-t border-slate-800 pt-1.5 mt-1 text-slate-200">
                      <span>Ending Balance:</span>
                      <span className="font-mono">{formatCurrency(endCash)}</span>
                    </div>
                  </div>
                </div>

                {/* Traditional IRA card */}
                <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 text-sm space-y-3">
                  <h5 className="font-bold text-slate-300 border-b border-slate-800 pb-1.5">Traditional IRA (Pre-Tax)</h5>
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-slate-400">
                      <span>Starting Balance:</span>
                      <span className="font-mono">{formatCurrency(startPreTax)}</span>
                    </div>
                    {totalRMD > 0 && (
                      <div className="flex justify-between text-rose-400">
                        <span>RMDs Distributed:</span>
                        <span className="font-mono">-{formatCurrency(totalRMD)}</span>
                      </div>
                    )}
                    {extraDrawdownPreTax > 0 && (
                      <div className="flex justify-between text-rose-400">
                        <span>Extra Pre-Tax Drawdowns:</span>
                        <span className="font-mono">-{formatCurrency(extraDrawdownPreTax)}</span>
                      </div>
                    )}
                    <div className={`flex justify-between ${preTaxGrowth < 0 ? 'text-rose-400' : 'text-emerald-500'}`}>
                      <span>Investment Return / Growth:</span>
                      <span className="font-mono">
                        {preTaxGrowth < 0 ? `-${formatCurrency(Math.abs(preTaxGrowth))}` : `+${formatCurrency(preTaxGrowth)}`}
                      </span>
                    </div>
                    <div className="flex justify-between font-bold border-t border-slate-800 pt-1.5 mt-1 text-slate-200">
                      <span>Ending Balance:</span>
                      <span className="font-mono">{formatCurrency(endPreTax)}</span>
                    </div>
                  </div>
                </div>

                {/* Roth IRA card */}
                <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 text-sm space-y-3">
                  <h5 className="font-bold text-slate-300 border-b border-slate-800 pb-1.5 flex justify-between text-sm">
                    <span>Roth IRA (Tax-Free)</span>
                  </h5>
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-slate-400">
                      <span>Starting Balance:</span>
                      <span className="font-mono">{formatCurrency(startRoth)}</span>
                    </div>
                    {rothConversion > 0 && (
                      <div className="flex justify-between text-emerald-400">
                        <span>Roth Conversions (Inflow):</span>
                        <span className="font-mono">+{formatCurrency(rothConversion)}</span>
                      </div>
                    )}
                    {rothDrawdown > 0 && (
                      <div className="flex justify-between text-rose-400">
                        <span>Roth Drawdowns (Outflow):</span>
                        <span className="font-mono">-{formatCurrency(rothDrawdown)}</span>
                      </div>
                    )}
                    <div className={`flex justify-between ${rothGrowth < 0 ? 'text-rose-400' : 'text-emerald-500'}`}>
                      <span>Investment Return / Growth:</span>
                      <span className="font-mono">
                        {rothGrowth < 0 ? `-${formatCurrency(Math.abs(rothGrowth))}` : `+${formatCurrency(rothGrowth)}`}
                      </span>
                    </div>
                    <div className="flex justify-between font-bold border-t border-slate-800 pt-1.5 mt-1 text-slate-200">
                      <span>Ending Balance:</span>
                      <span className="font-mono">{formatCurrency(endRoth)}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'irmaa' && (
            <div className="space-y-4">
              {/* Lookback explanation card */}
              <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-5 space-y-4 text-sm">
                <h4 className="text-sm font-extrabold text-slate-300 uppercase tracking-wider flex items-center gap-1.5 border-b border-slate-800 pb-2">
                  <ShieldAlert className="w-4 h-4 text-amber-400" />
                  IRMAA Medicare Surcharge Assessment (2-Year Lookback)
                </h4>
                <p className="text-slate-400 leading-relaxed text-sm">
                  Your Medicare premium surcharges in year <strong className="text-slate-200">{row.year}</strong> are determined by the Modified Adjusted Gross Income (MAGI) earned in year <strong className="text-slate-200">{row.year - 2}</strong>.
                </p>

                {row.isSSA44Applied && (
                  <div className="p-3.5 bg-sky-950/40 border border-sky-500/30 rounded-xl flex items-start gap-3">
                    <Shield className="w-5 h-5 text-sky-400 shrink-0 mt-0.5" />
                    <div className="space-y-1 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-sky-300 uppercase tracking-wide">
                          Form SSA-44 Life-Changing Event Active (Work Stoppage)
                        </span>
                      </div>
                      <p className="text-slate-300 leading-relaxed">
                        Social Security Form SSA-44 reset your 2-year lookback determination to your <strong>post-retirement income</strong> ({formatCurrency(row.magiTwoYearsAgo)}) rather than your unadjusted pre-retirement tax return income ({formatCurrency(row.rawLookbackMAGI ?? 0)}), eliminating high-wage surcharge penalties.
                      </p>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="bg-slate-900/60 border border-slate-800 p-4 rounded-xl space-y-2">
                    <span className="text-slate-400 block font-bold text-xs uppercase tracking-wide">Income Base</span>
                    <div className="flex justify-between items-center text-sm">
                      <span>MAGI in {row.year - 2} (Two years ago):</span>
                      <span className="font-mono font-bold text-slate-200">{formatCurrency(row.magiTwoYearsAgo)}</span>
                    </div>
                    <div className="flex justify-between items-center text-sm">
                      <span>Resulting Surcharge Tier:</span>
                      <span className="font-bold text-amber-400 font-mono">Tier {row.surchargeTier}</span>
                    </div>
                    <div className="text-xs text-slate-500 mt-1 leading-normal">
                      Bracket limits for Tier {row.surchargeTier} (indexed by CPI factors up to {row.year - 2}):<br />
                      <span className="font-mono font-medium text-slate-400 text-xs">
                        {formatCurrency(tierMinLimit)} to {tierMaxLimit === Infinity ? 'Infinity' : formatCurrency(tierMaxLimit)}
                      </span>
                    </div>
                  </div>

                  <div className="bg-slate-900/60 border border-slate-800 p-4 rounded-xl space-y-2">
                    <span className="text-slate-400 block font-bold text-xs uppercase tracking-wide">Monthly Surcharge Breakdown</span>
                    <div className="space-y-1.5 text-sm">
                      <div className="flex justify-between text-slate-300 font-semibold border-b border-slate-800/40 pb-1 text-sm">
                        <span>Category</span>
                        <span>{inputs.you.name || 'You'} Surcharge</span>
                        <span>{inputs.wife.name || 'Spouse'} Surcharge</span>
                      </div>
                      <div className="flex justify-between text-slate-400 text-sm">
                        <span>Part B (Medical):</span>
                        <span className="font-mono">{formatCurrency(row.yourPartBSurcharge)}/mo</span>
                        <span className="font-mono">{formatCurrency(row.wifePartBSurcharge)}/mo</span>
                      </div>
                      <div className="flex justify-between text-slate-400 text-sm">
                        <span>Part D (Drug):</span>
                        <span className="font-mono">{formatCurrency(row.yourPartDSurcharge)}/mo</span>
                        <span className="font-mono">{formatCurrency(row.wifePartDSurcharge)}/mo</span>
                      </div>
                      <div className="flex justify-between font-bold border-t border-slate-800/80 pt-1.5 text-slate-200 mt-1 text-sm">
                        <span>Combined Total:</span>
                        <span className="font-mono text-rose-400">
                          {formatCurrency(row.combinedSurchargeMonthly)}/mo
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="text-xs text-slate-500 leading-normal border-t border-slate-800/50 pt-3">
                  💡 Surcharges are automatically pro-rated based on the exact number of months each spouse was enrolled in Medicare and not active in the workforce. {inputs.you.name || 'You'} was on Medicare for <span className="text-slate-300 font-bold">{row.yourAge >= 65 ? (row.yourAge === 65 ? 'part of' : '12') : '0'}</span> months. {inputs.wife.name || 'Spouse'} was on Medicare for <span className="text-slate-300 font-bold">{row.wifeAge >= 65 ? (row.wifeAge === 65 ? 'part of' : '12') : '0'}</span> months.
                </div>
              </div>
            </div>
          )}

        </div>

        {/* Footer */}
        <div className="p-6 border-t border-slate-800 flex justify-end bg-slate-900/50">
          <button
            onClick={onClose}
            className="px-5 py-2.5 text-xs font-bold text-slate-300 hover:text-slate-100 bg-slate-800/80 hover:bg-slate-800 border border-slate-700/60 rounded-xl transition-all cursor-pointer"
          >
            Close Inspector
          </button>
        </div>

      </div>
    </div>,
    document.body
  );
};
