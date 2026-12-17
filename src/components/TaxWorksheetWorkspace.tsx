import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Download, Plus, StickyNote, Trash2 } from 'lucide-react';
import type {
  AppStateInputs,
  TaxWorksheet,
  TaxWorksheetCategoryId,
  TaxWorksheetRow,
  TaxWorksheetTargetBasis,
} from '../types';
import {
  CUSTOM_TARGET_ID,
  createTaxWorksheet,
  evaluateTaxWorksheet,
  sumTaxWorksheet,
  toCalculationWorksheet,
} from '../engine/taxWorksheetEngine';
import { needsSubJurisdiction, resolveActiveJurisdiction } from '../engine/stateTaxRegistry';
import { STATUTORY_IRMAA_LOOKBACK_YEARS } from '../engine/taxRates';
import {
  explainAddedIrmaa,
  explainAddedTax,
  explainBalance,
  explainMagi,
  explainPayments,
  explainRoom,
  explainTaxableIncome,
  explainTotalTax,
  type Explanation,
} from '../engine/taxWorksheetExplanations';
import {
  BASIS_LABELS,
  buildTaxLedger,
  formatBreakdownChange,
  formatBreakdownValue,
  getBreakdownRows,
} from '../engine/taxWorksheetLedger';
import { saveFileWithLocationPrompt } from '../utils/exportHelpers';
import { CATEGORY_GROUPS } from '../constants/taxWorksheetCategories';
import { HoverPopup } from './HoverPopup';
import { NumericInput } from './NumericInput';

const currencyFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});
const money = (value: number) => currencyFormatter.format(value);

/** Hover popup listing the amounts behind one figure. Place it inside the element that triggers it. */
const ExplanationPopup: React.FC<{ explanation: Explanation }> = ({ explanation }) => (
  <HoverPopup
    align="right"
    className="w-80 p-3.5 space-y-1.5 whitespace-normal"
  >
    <div className="font-bold text-slate-200 uppercase tracking-wider text-[9px] border-b border-slate-800/80 pb-1">
      {explanation.title}
    </div>
    {explanation.lines.map((line, index) => (
      <div
        key={`${line.label}-${index}`}
        className={`flex justify-between gap-3 text-[11px] ${
          line.total ? 'border-t border-slate-800/80 pt-1 font-semibold text-slate-100' : ''
        } ${line.info ? 'text-slate-500 italic' : ''}`}
      >
        <span className={line.total || line.info ? '' : 'text-slate-400'}>{line.label}</span>
        <span className="font-mono text-right">{money(line.amount)}</span>
      </div>
    ))}
    {explanation.note && <p className="text-[10px] text-slate-500 pt-1">{explanation.note}</p>}
  </HoverPopup>
);

const newRowId = () => `row_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const ROW_GRID_CLASS = 'grid grid-cols-[1fr_8rem_8rem_2rem_2rem] gap-2 items-center';

/** Note field that grows to fit its text, so a long comment can be read without scrolling. */
const NoteField: React.FC<{ value: string; label: string; onChange: (value: string) => void }> = ({
  value,
  label,
  onChange,
}) => {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    field.style.height = 'auto';
    // scrollHeight leaves out the borders, which the border-box height includes
    field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
  }, [value]);

  return (
    <textarea
      ref={ref}
      value={value}
      rows={3}
      autoFocus={!value}
      placeholder="Add a note about this source"
      aria-label={label}
      onChange={(e) => onChange(e.target.value)}
      className="w-full min-h-[4.5rem] resize-none overflow-hidden bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-2 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
    />
  );
};

interface TaxRowEditorProps {
  categoryLabel: string;
  row: TaxWorksheetRow;
  onCommit: (row: TaxWorksheetRow) => void;
  onRemove: () => void;
}

/**
 * One source row. Edits are held here while focus moves between the row's fields, and saved once
 * focus leaves the row, so results are not recalculated partway through entering it.
 */
const TaxRowEditor: React.FC<TaxRowEditorProps> = ({ categoryLabel, row, onCommit, onRemove }) => {
  const [draft, setDraft] = useState<TaxWorksheetRow>(row);
  const [noteOpen, setNoteOpen] = useState(false);
  const note = draft.note ?? '';
  const hasNote = note.trim() !== '';
  // A number field reports its value during the same blur that leaves the row, before state updates
  const draftRef = useRef<TaxWorksheetRow>(row);

  useEffect(() => {
    draftRef.current = row;
    setDraft(row);
  }, [row]);

  const edit = (patch: Partial<TaxWorksheetRow>) => {
    draftRef.current = { ...draftRef.current, ...patch };
    setDraft(draftRef.current);
  };

  const handleBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    const next = draftRef.current;
    if (
      next.name !== row.name ||
      next.actual !== row.actual ||
      next.expected !== row.expected ||
      (next.note ?? '') !== (row.note ?? '')
    ) {
      onCommit(next);
    }
  };

  const handleRemove = () => {
    const { name, actual, expected, note: draftNote } = draftRef.current;
    const label = name.trim() ? `"${name.trim()}"` : 'this row';
    const total = money((actual ?? 0) + (expected ?? 0));
    const noteWarning = draftNote?.trim() ? ' Its note will be deleted too.' : '';
    if (window.confirm(`Delete ${label} (${total}) from ${categoryLabel}?${noteWarning}`)) {
      onRemove();
    }
  };

  return (
    <div className="space-y-2" onBlur={handleBlur}>
    <div className={ROW_GRID_CLASS}>
      <input
        type="text"
        value={draft.name}
        placeholder="Name this source"
        aria-label={`${categoryLabel} source name`}
        onChange={(e) => edit({ name: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        className="h-8 min-w-0 bg-slate-900 border border-slate-800 rounded-lg px-2.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
      />
      <NumericInput
        prefix="$"
        allowDecimals
        aria-label={`${categoryLabel} actual to date`}
        value={draft.actual}
        onChange={(v) => edit({ actual: v })}
      />
      <NumericInput
        prefix="$"
        allowDecimals
        aria-label={`${categoryLabel} expected rest of year`}
        value={draft.expected}
        onChange={(v) => edit({ expected: v })}
      />
      <button
        type="button"
        onClick={() => setNoteOpen((open) => !open)}
        className={`p-1.5 cursor-pointer ${
          hasNote ? 'text-emerald-400 hover:text-emerald-300' : 'text-slate-500 hover:text-slate-300'
        }`}
        aria-label={`${hasNote ? 'Edit note for' : 'Add note to'} ${draft.name || 'row'}`}
        aria-expanded={noteOpen}
      >
        <StickyNote className="w-3.5 h-3.5" />
        {hasNote && !noteOpen && (
          <HoverPopup align="right" className="w-80 p-3 text-left whitespace-pre-wrap break-words">
            {note}
          </HoverPopup>
        )}
      </button>
      <button
        type="button"
        onClick={handleRemove}
        className="p-1.5 text-slate-500 hover:text-rose-400 cursor-pointer"
        aria-label={`Remove ${draft.name || 'row'}`}
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </div>
    {noteOpen && (
      <NoteField
        value={note}
        label={`${categoryLabel} note for ${draft.name || 'row'}`}
        onChange={(value) => edit({ note: value })}
      />
    )}
    </div>
  );
};

interface TaxWorksheetWorkspaceProps {
  inputs: AppStateInputs;
  onInputsChange: (updater: (prev: AppStateInputs) => AppStateInputs) => void;
}

export const TaxWorksheetWorkspace: React.FC<TaxWorksheetWorkspaceProps> = ({ inputs, onInputsChange }) => {
  const currentYear = new Date().getFullYear();
  const [taxYear, setTaxYear] = useState<number>(currentYear);
  const [isExporting, setIsExporting] = useState(false);

  const yearOptions = Array.from(
    new Set([currentYear - 1, currentYear, ...Object.keys(inputs.taxWorksheets ?? {}).map(Number)])
  ).sort((a, b) => b - a);

  const worksheet = useMemo(
    () => inputs.taxWorksheets?.[taxYear] ?? createTaxWorksheet(taxYear),
    [inputs.taxWorksheets, taxYear]
  );
  // Recalculate only when something that affects the results changes, not when a source is renamed
  const calculationKey = JSON.stringify(toCalculationWorksheet(worksheet));
  const { isSingleFiler, you, wife, jurisdiction: planJurisdiction } = inputs;
  const evaluation = useMemo(
    () =>
      evaluateTaxWorksheet(
        { isSingleFiler, you, wife, jurisdiction: planJurisdiction },
        JSON.parse(calculationKey) as TaxWorksheet
      ),
    [calculationKey, isSingleFiler, you, wife, planJurisdiction]
  );
  const { context, baseline, options, selected } = evaluation;
  const totals = sumTaxWorksheet(worksheet);

  const updateWorksheet = (change: (current: TaxWorksheet) => TaxWorksheet) => {
    onInputsChange((prev) => ({
      ...prev,
      taxWorksheets: {
        ...prev.taxWorksheets,
        [taxYear]: change(prev.taxWorksheets?.[taxYear] ?? createTaxWorksheet(taxYear)),
      },
    }));
  };

  const updateRows = (id: TaxWorksheetCategoryId, change: (rows: TaxWorksheetRow[]) => TaxWorksheetRow[]) => {
    updateWorksheet((current) => ({
      ...current,
      rows: { ...current.rows, [id]: change(current.rows[id] ?? []) },
    }));
  };

  const saveRow = (id: TaxWorksheetCategoryId, row: TaxWorksheetRow) => {
    updateRows(id, (rows) => rows.map((r) => (r.id === row.id ? row : r)));
  };

  const jurisdiction = resolveActiveJurisdiction(inputs.jurisdiction, taxYear);
  const warnings: string[] = [];
  if (context.rulesYear !== taxYear) {
    warnings.push(`Federal figures for ${taxYear} are not in the app yet, so ${context.rulesYear} figures are used.`);
  }
  if (needsSubJurisdiction(jurisdiction.state, jurisdiction.county)) {
    warnings.push('No county is selected under Tax Residency, so a default local tax rate is used.');
  }
  if (totals.qualifiedDividends > totals.ordinaryDividends) {
    warnings.push('Qualified dividends exceed ordinary dividends. Ordinary dividends should include the qualified ones.');
  }
  if (baseline.capitalLossCarryforward > 0) {
    warnings.push(`${money(baseline.capitalLossCarryforward)} of capital loss carries forward to ${taxYear + 1}.`);
  }

  const withConversion = selected.result;
  const irmaaYear = taxYear + STATUTORY_IRMAA_LOOKBACK_YEARS;

  const breakdownRows = getBreakdownRows(context.stateCode, irmaaYear, baseline);

  const handleDownloadPdf = async () => {
    setIsExporting(true);
    try {
      const today = new Date();
      const generatedOn = today.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
      const ledger = buildTaxLedger(worksheet, evaluation, generatedOn);
      // Loaded on demand so the PDF code is only fetched when someone asks for a ledger
      const { generateTaxWorksheetPdfBlob } = await import('../utils/taxWorksheetPdf');
      const blob = await generateTaxWorksheetPdfBlob(ledger);
      const fileName = `Tax_Worksheet_${taxYear}_${today.toISOString().split('T')[0]}.pdf`;
      const result = await saveFileWithLocationPrompt(blob, fileName, 'pdf', true);
      if (!result.success && !result.cancelled) {
        window.alert(`The PDF could not be saved. ${result.error ?? ''}`.trim());
      }
    } catch (error) {
      console.error('Failed to create the tax worksheet PDF', error);
      window.alert('The PDF could not be created.');
    } finally {
      setIsExporting(false);
    }
  };

  const balanceLabel = (value: number) => (value >= 0 ? `${money(value)} owed` : `${money(-value)} refund`);

  const summaryLines: { label: string; value: string; explanation: Explanation }[] = [
    { label: 'MAGI before converting', value: money(baseline.magi), explanation: explainMagi(totals, baseline) },
    {
      label: 'Taxable income before converting',
      value: money(baseline.taxableIncome),
      explanation: explainTaxableIncome(totals, baseline),
    },
    {
      label: 'Total income tax with conversion',
      value: money(withConversion.totalIncomeTax),
      explanation: explainTotalTax(withConversion, context.stateCode),
    },
    {
      label: 'Added tax from converting',
      value: money(selected.extraIncomeTax),
      explanation: explainAddedTax(baseline, withConversion),
    },
    {
      label: `Added IRMAA in ${irmaaYear}`,
      value: money(selected.extraIrmaaSurcharge),
      explanation: explainAddedIrmaa(baseline, withConversion, irmaaYear),
    },
    {
      label: 'Federal payments made',
      value: money(withConversion.federalPayments),
      explanation: explainPayments(
        'Federal payments made',
        'Federal withholding',
        'Federal estimated payments',
        totals.federalWithholding,
        totals.federalEstimated
      ),
    },
    {
      label: 'Federal balance with conversion',
      value: balanceLabel(withConversion.federalBalanceDue),
      explanation: explainBalance(
        'Federal balance with conversion',
        'Federal tax (ordinary, gains and NIIT)',
        withConversion.federalTax,
        withConversion.federalPayments
      ),
    },
    {
      label: 'State payments made',
      value: money(withConversion.statePayments),
      explanation: explainPayments(
        'State payments made',
        'State withholding',
        'State estimated payments',
        totals.stateWithholding,
        totals.stateEstimated
      ),
    },
    {
      label: 'State balance with conversion',
      value: balanceLabel(withConversion.stateBalanceDue),
      explanation: explainBalance(
        'State balance with conversion',
        `State and county tax (${context.stateCode})`,
        withConversion.stateTax + withConversion.localTax,
        withConversion.statePayments
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="glass-panel rounded-2xl p-4 flex flex-wrap items-end gap-4">
        <label className="space-y-1">
          <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">Tax year</span>
          <select
            value={taxYear}
            onChange={(e) => setTaxYear(Number(e.target.value))}
            className="h-8 bg-slate-900 border border-slate-800 rounded-lg px-2 text-xs text-slate-100 font-mono"
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">Safety buffer</span>
          <NumericInput
            key={taxYear}
            prefix="$"
            min={0}
            value={worksheet.safetyBuffer}
            onChange={(v) => updateWorksheet((w) => ({ ...w, safetyBuffer: v }))}
            wrapperClassName="w-32"
          />
        </label>
        <p className="text-[11px] text-slate-400 flex-1 min-w-[16rem]">
          Enter what has actually happened this year, plus what you still expect before December 31. This
          worksheet is saved with your plan and does not change your long-term projection.
        </p>
        <button
          type="button"
          onClick={handleDownloadPdf}
          disabled={isExporting}
          className="flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-bold text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/10 disabled:opacity-50 disabled:cursor-wait cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          {isExporting ? 'Creating PDF...' : 'Download PDF ledger'}
        </button>
      </div>

      {warnings.map((warning) => (
        <div key={warning} className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{warning}</span>
        </div>
      ))}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4 items-start">
        <div className="xl:col-span-2 space-y-4 min-w-0">
          {CATEGORY_GROUPS.map((group) => (
            <section key={group.title} className="glass-panel rounded-2xl p-4 space-y-3">
              <h2 className="text-sm font-bold text-slate-100">{group.title}</h2>
              {group.categories.map((category) => {
                const rows = worksheet.rows[category.id] ?? [];
                return (
                  <div key={category.id} className="border-t border-slate-800 pt-2 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-xs font-semibold text-slate-200">{category.label}</span>
                        {category.hint && <p className="text-[10px] text-slate-500">{category.hint}</p>}
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-xs font-mono font-bold text-slate-100">{money(totals[category.id])}</span>
                        <button
                          type="button"
                          onClick={() => updateRows(category.id, (r) => [...r, { id: newRowId(), name: '', actual: null, expected: null }])}
                          className="flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-bold text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/10 cursor-pointer"
                          aria-label={`Add a row to ${category.label}`}
                        >
                          <Plus className="w-3 h-3" /> Add
                        </button>
                      </div>
                    </div>

                    {rows.length > 0 && (
                      <div className="space-y-2">
                        <div className={ROW_GRID_CLASS}>
                          <span className="text-[10px] uppercase font-bold text-slate-500">Source</span>
                          <span className="text-[10px] uppercase font-bold text-slate-500">Actual to date</span>
                          <span className="text-[10px] uppercase font-bold text-slate-500">Expected rest</span>
                          <span />
                          <span />
                        </div>
                        {rows.map((row) => (
                          <TaxRowEditor
                            key={row.id}
                            categoryLabel={category.label}
                            row={row}
                            onCommit={(next) => saveRow(category.id, next)}
                            onRemove={() => updateRows(category.id, (r) => r.filter((x) => x.id !== row.id))}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          ))}
        </div>

        <aside className="glass-panel rounded-2xl p-4 space-y-3 xl:sticky xl:top-0">
          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-3 cursor-help">
            <ExplanationPopup
              explanation={explainRoom(selected, baseline, BASIS_LABELS[selected.target.basis], worksheet.safetyBuffer ?? 0)}
            />
            <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">
              You can still convert
            </span>
            <div className="text-2xl font-black font-mono text-emerald-400">{money(selected.room)}</div>
            <p className="text-[11px] text-slate-300">
              {selected.target.label} ({BASIS_LABELS[selected.target.basis]} up to {money(selected.target.limit)})
            </p>
            {selected.isOverLimit && (
              <p className="text-[11px] text-amber-300 mt-1">Your income is already over this limit.</p>
            )}
            {selected.target.kind === 'irmaa' && context.irmaaIsEstimate && (
              <p className="text-[11px] text-amber-300 mt-1">
                Estimate: {irmaaYear} IRMAA limits are not published, so {context.irmaaTableYear} limits or your
                own are used.
              </p>
            )}
          </div>

          <dl className="space-y-1.5 text-xs">
            {summaryLines.map(({ label, value, explanation }) => (
              <div key={label} className="flex justify-between gap-3 cursor-help">
                <ExplanationPopup explanation={explanation} />
                <dt className="text-slate-400">{label}</dt>
                <dd className="font-mono font-semibold text-slate-100 text-right">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-[10px] text-slate-500">
            A planning estimate. It leaves out AMT, tax credits and underpayment penalties. A Roth conversion
            cannot be undone.
          </p>
        </aside>
      </div>

      <section className="glass-panel rounded-2xl p-4 space-y-3 overflow-x-auto">
        <div>
          <h2 className="text-sm font-bold text-slate-100">Conversion Targets</h2>
          <p className="text-[11px] text-slate-400">Select the limit you want to stay within.</p>
        </div>
        {context.irmaaIsEstimate && (
          <div
            role="alert"
            className="rounded-xl border-2 border-amber-400/70 bg-amber-500/10 p-3 space-y-2"
          >
            <p className="flex items-start gap-2 text-xs font-bold text-amber-300">
              <AlertTriangle size={16} className="shrink-0 mt-px" />
              <span>
                IRMAA limits for {irmaaYear} are not published yet. The IRMAA targets below use the{' '}
                {context.irmaaTableYear} limits, which are likely lower than the real {irmaaYear} limits.
              </span>
            </p>
            <p className="text-[11px] text-amber-200/90">
              Treat the IRMAA rows as estimates. Enter your own estimate of the {irmaaYear} limits to replace a
              published one. Leave a box empty to keep the {context.irmaaTableYear} limit.
            </p>
            <div className="flex flex-wrap gap-3">
              {context.irmaaPublishedTiers
                .filter((tier) => Number.isFinite(tier.limit))
                .map((tier) => (
                  <label key={tier.tierNumber} className="space-y-1">
                    <span className="block text-[10px] font-semibold text-amber-200">
                      Stay below Tier {tier.tierNumber + 1}
                    </span>
                    <NumericInput
                      prefix="$"
                      min={0}
                      aria-label={`Your estimated ${irmaaYear} limit for staying below IRMAA tier ${tier.tierNumber + 1}`}
                      placeholder={money(tier.limit)}
                      value={worksheet.irmaaLimitOverrides?.[tier.tierNumber] ?? null}
                      onChange={(v) =>
                        updateWorksheet((w) => {
                          const next = { ...w.irmaaLimitOverrides };
                          if (v) next[tier.tierNumber] = v;
                          else delete next[tier.tierNumber];
                          return { ...w, irmaaLimitOverrides: next };
                        })
                      }
                      wrapperClassName="w-32"
                    />
                  </label>
                ))}
            </div>
          </div>
        )}
        <table className="w-full text-xs">
          <thead>
            <tr className="text-[10px] uppercase text-slate-500 text-right">
              <th className="text-left py-1">Target</th>
              <th>Limit</th>
              <th className="text-left pl-3">Measured on</th>
              <th>You can convert</th>
              <th>Added tax</th>
              <th>Added IRMAA</th>
            </tr>
          </thead>
          <tbody>
            {options.map((option) => {
              const isSelected = option.target.id === selected.target.id;
              return (
                <tr
                  key={option.target.id}
                  onClick={() => updateWorksheet((w) => ({ ...w, selectedTargetId: option.target.id }))}
                  className={`border-t border-slate-800 text-right cursor-pointer ${
                    isSelected ? 'bg-emerald-500/15' : 'hover:bg-slate-800/50'
                  }`}
                >
                  <td className="text-left py-1.5">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="conversion-target"
                        checked={isSelected}
                        onChange={() => updateWorksheet((w) => ({ ...w, selectedTargetId: option.target.id }))}
                        className="accent-emerald-500"
                      />
                      <span className="text-slate-200 font-semibold">{option.target.label}</span>
                    </label>
                  </td>
                  <td className="font-mono text-slate-300">
                    {option.target.kind === 'irmaa' && context.irmaaIsEstimate && (
                      <span className="mr-1 text-[10px] font-bold uppercase text-amber-300">
                        Est. from {context.irmaaTableYear}
                      </span>
                    )}
                    {money(option.target.limit)}
                  </td>
                  <td className="text-left pl-3 text-slate-400">{BASIS_LABELS[option.target.basis]}</td>
                  <td className="font-mono font-bold text-emerald-400">
                    {option.isOverLimit ? <span className="text-slate-500">Already over</span> : money(option.room)}
                  </td>
                  <td className="font-mono text-slate-300">{money(option.extraIncomeTax)}</td>
                  <td className="font-mono text-slate-300">{money(option.extraIrmaaSurcharge)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800 text-xs">
          <span className="text-slate-400 font-semibold">Custom limit</span>
          <NumericInput
            key={taxYear}
            prefix="$"
            min={0}
            aria-label="Custom limit amount"
            value={worksheet.customTargetAmount}
            onChange={(v) =>
              updateWorksheet((w) => ({
                ...w,
                customTargetAmount: v,
                selectedTargetId: v ? CUSTOM_TARGET_ID : w.selectedTargetId,
              }))
            }
            wrapperClassName="w-36"
          />
          <select
            value={worksheet.customTargetBasis}
            onChange={(e) =>
              updateWorksheet((w) => ({ ...w, customTargetBasis: e.target.value as TaxWorksheetTargetBasis }))
            }
            aria-label="Custom limit measured on"
            className="h-8 bg-slate-900 border border-slate-800 rounded-lg px-2 text-xs text-slate-100"
          >
            <option value="magi">of MAGI</option>
            <option value="taxableIncome">of taxable income</option>
          </select>
        </div>
      </section>

      <section className="glass-panel rounded-2xl p-4 space-y-3 overflow-x-auto">
        <h2 className="text-sm font-bold text-slate-100">Tax Breakdown</h2>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-[10px] uppercase text-slate-500 text-right">
              <th className="text-left py-1">Item</th>
              <th>Without conversion</th>
              <th>With {money(selected.room)} conversion</th>
              <th>Difference</th>
            </tr>
          </thead>
          <tbody>
            {breakdownRows.map((row) => (
              <tr key={row.label} className={`border-t border-slate-800 text-right ${row.strong ? 'font-bold' : ''}`}>
                <td className="text-left py-1.5 text-slate-300">{row.label}</td>
                <td className="font-mono text-slate-100">{formatBreakdownValue(row, row.value(baseline), money)}</td>
                <td className="font-mono text-slate-100">{formatBreakdownValue(row, row.value(withConversion), money)}</td>
                <td className="font-mono text-slate-400">
                  {formatBreakdownChange(row, row.value(baseline), row.value(withConversion), money)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-[10px] text-slate-500">
          {baseline.usesItemized || withConversion.usesItemized
            ? 'Itemized deductions are used where they beat the standard deduction.'
            : 'The standard deduction is used, since it beats your itemized deductions.'}
        </p>
      </section>
    </div>
  );
};
