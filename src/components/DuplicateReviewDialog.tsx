import React from 'react';
import { AlertTriangle, Copy, Trash2, X } from 'lucide-react';
import { ActualExpense } from '../shared/types/expenses';
import { resolveExpenseCategoryAndLineItem, PlannerExpenseLineItem } from '../shared/utils/plannerCategories';
import { SplitBadge } from './SplitBadge';
import { fromCents, type DuplicatePair, type DuplicateReview, type DuplicateUnit } from '../utils/expenseSplit';

export interface DuplicateReviewDialogProps {
  review: DuplicateReview;
  expenses: ActualExpense[];
  catalogItems: PlannerExpenseLineItem[];
  isSaving: boolean;
  error: string | null;
  onMarkNotDuplicates: (pairs: DuplicatePair[]) => void;
  onUndo: (pairs: DuplicatePair[]) => void;
  onDelete: (unit: DuplicateUnit) => void;
  onClose: () => void;
}

function formatDollars(cents: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(fromCents(cents));
}

function formatEnteredDate(createdAt: string): string | null {
  const entered = new Date(createdAt);
  if (!createdAt || Number.isNaN(entered.getTime())) return null;
  return entered.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function describeGap([a, b]: DuplicatePair): string {
  const days = Math.abs(b.dayNumber - a.dayNumber);
  if (days === 0) return 'same day';
  return `${days} ${days === 1 ? 'day' : 'days'} apart`;
}

export const DuplicateReviewDialog: React.FC<DuplicateReviewDialogProps> = ({
  review,
  expenses,
  catalogItems,
  isSaving,
  error,
  onMarkNotDuplicates,
  onUndo,
  onDelete,
  onClose,
}) => {
  const { units, openPairs, clearedPairs } = review;
  const numberOf = (unit: DuplicateUnit) => units.indexOf(unit) + 1;
  const reviewedUnits = new Set(clearedPairs.flat());

  const pairRow = (pair: DuplicatePair, action: React.ReactNode) => (
    <div
      key={`${pair[0].key}~${pair[1].key}`}
      className="flex items-center justify-between gap-3 p-2 rounded-lg bg-slate-950 border border-slate-800"
    >
      <span className="text-slate-300">
        <strong className="text-white">#{numberOf(pair[0])}</strong> and{' '}
        <strong className="text-white">#{numberOf(pair[1])}</strong>
        <span className="text-slate-500"> ({describeGap(pair)})</span>
      </span>
      {action}
    </div>
  );

  return (
    <div className="fixed inset-0 z-60 bg-slate-950/90 backdrop-blur flex items-center justify-center p-4 animate-in fade-in">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Review possible duplicates"
        className="bg-slate-900 border border-slate-800 rounded-2xl max-w-2xl w-full max-h-[88vh] flex flex-col shadow-2xl animate-in zoom-in-95"
      >
        <div className="p-5 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-300 border border-amber-500/20">
              <Copy className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">
                {openPairs.length > 0 ? 'Possible duplicates' : 'Reviewed: not duplicates'}
              </h3>
              <p className="text-xs text-slate-400">
                Same amount ({formatDollars(units[0].cents)}), dated close together.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            title="Close"
            className="p-2 rounded-xl bg-slate-800 text-slate-400 hover:text-white hover:bg-slate-700 transition-colors cursor-pointer disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto custom-scrollbar text-xs">
          {error && (
            <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/40 text-rose-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="space-y-2">
            {units.map((unit) => {
              const rows = expenses.filter((expense) => unit.expenseIds.includes(expense.expenseId));
              const entered = formatEnteredDate(unit.createdAt);
              return (
                <div key={unit.key} className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-white">#{numberOf(unit)}</span>
                      <span className="font-mono text-slate-300">{unit.date}</span>
                      {rows.some((expense) => expense.splitGroupId) && (
                        <SplitBadge totalCents={unit.cents} rowCount={rows.length} />
                      )}
                      {entered && <span className="text-slate-500">entered {entered}</span>}
                      {clearedPairs.length > 0 && !reviewedUnits.has(unit) && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px] font-semibold border border-amber-500/40">
                          New
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-emerald-400">{formatDollars(unit.cents)}</span>
                      <button
                        type="button"
                        onClick={() => onDelete(unit)}
                        disabled={isSaving}
                        title={rows.length > 1 ? 'Delete all rows of this receipt' : 'Delete this expense'}
                        className="p-1 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer disabled:opacity-40"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  {rows.map((expense) => {
                    const { category, lineItem } = resolveExpenseCategoryAndLineItem(expense, catalogItems);
                    return (
                      <div key={expense.expenseId} className="mt-1.5 text-slate-400">
                        <span className="text-slate-200 font-semibold">{category} - {lineItem}</span>
                        {' • '}
                        {expense.enteredBy || 'Primary'}
                        {expense.notes ? (
                          <span className="text-amber-200/90"> • {expense.notes}</span>
                        ) : (
                          <span className="text-slate-600 italic"> • No memo</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>

          {openPairs.length > 0 && (
            <div className="space-y-2">
              <div className="font-semibold text-slate-300">To review</div>
              {openPairs.map((pair) =>
                pairRow(
                  pair,
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => onMarkNotDuplicates([pair])}
                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold cursor-pointer disabled:opacity-40"
                  >
                    Not duplicates
                  </button>
                )
              )}
            </div>
          )}

          {clearedPairs.length > 0 && (
            <div className="space-y-2">
              <div className="font-semibold text-slate-300">Marked as not duplicates</div>
              {clearedPairs.map((pair) =>
                pairRow(
                  pair,
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => onUndo([pair])}
                    className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer disabled:opacity-40"
                  >
                    Undo
                  </button>
                )
              )}
            </div>
          )}
        </div>

        <div className="p-4 border-t border-slate-800 flex items-center justify-end gap-2.5">
          {openPairs.length > 1 && (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => onMarkNotDuplicates(openPairs)}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer disabled:opacity-40"
            >
              None of these are duplicates
            </button>
          )}
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer disabled:opacity-40"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
