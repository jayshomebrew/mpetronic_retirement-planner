import React from 'react';
import { Split } from 'lucide-react';
import { fromCents } from '../utils/expenseSplit';

export interface SplitBadgeProps {
  /** Total of every row of the receipt, when known. */
  totalCents?: number;
  /** Number of rows of the receipt, when known. */
  rowCount?: number;
}

/** Marks an expense as one row of a split receipt. Shared so every screen shows it the same way. */
export const SplitBadge: React.FC<SplitBadgeProps> = ({ totalCents, rowCount }) => {
  const details: string[] = [];
  if (rowCount) details.push(`${rowCount} ${rowCount === 1 ? 'row' : 'rows'}`);
  if (totalCents) details.push(`$${fromCents(totalCents).toFixed(2)} total`);
  const title = details.length > 0 ? `Part of a split receipt: ${details.join(', ')}` : 'Part of a split receipt';

  return (
    <span
      className="inline-flex items-center gap-0.5 whitespace-nowrap shrink-0 text-[10px] px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30"
      title={title}
    >
      <Split className="w-3 h-3" />
      {totalCents ? `$${fromCents(totalCents).toFixed(2)}` : null}
    </span>
  );
};
