import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActualExpense } from '../../shared/types/expenses';
import { DuplicateReviewDialog } from '../DuplicateReviewDialog';
import {
  buildNotDuplicateUpdates,
  findPossibleDuplicates,
  getDuplicateReview,
} from '../../utils/expenseSplit';

const expense = (expenseId: string, date: string, notes: string): ActualExpense => ({
  expenseId,
  catalogId: 'cat_test',
  category: 'Living',
  name: 'Misc',
  date,
  amount: 42.17,
  enteredBy: 'Primary',
  notes,
  syncStatus: 'SYNCED',
  createdAt: `${date}T12:00:00Z`,
  updatedAt: `${date}T12:00:00Z`,
});

const lunch = expense('lunch', '2026-12-10', 'lunch out');
const fuel = expense('fuel', '2026-12-12', 'gas');
const books = expense('books', '2026-12-11', 'bookstore');

const clearAllPairs = (expenses: ActualExpense[]): ActualExpense[] => {
  const updates = new Map(
    buildNotDuplicateUpdates(expenses, findPossibleDuplicates(expenses).openPairs, 'clear').map((u) => [u.id, u.updates])
  );
  return expenses.map((e) => ({ ...e, ...updates.get(e.expenseId) }));
};

const render = (expenses: ActualExpense[]): string =>
  renderToStaticMarkup(
    createElement(DuplicateReviewDialog, {
      review: getDuplicateReview(findPossibleDuplicates(expenses), 'lunch')!,
      expenses,
      catalogItems: [],
      isSaving: false,
      error: null,
      onMarkNotDuplicates: () => {},
      onUndo: () => {},
      onDelete: () => {},
      onClose: () => {},
    })
  );

describe('DuplicateReviewDialog', () => {
  it('shows both expenses and offers to mark a single open pair', () => {
    const html = render([lunch, fuel]);
    expect(html).toContain('lunch out');
    expect(html).toContain('gas');
    expect(html).toContain('$42.17');
    expect(html).toContain('2 days apart');
    expect(html).toContain('Not duplicates');
    expect(html).not.toContain('None of these are duplicates');
    expect(html).not.toContain('Undo');
  });

  it('marks a split receipt with its total, and leaves ordinary entries unmarked', () => {
    const splitRows = [
      { ...lunch, expenseId: 'lunch', amount: 12.17, splitGroupId: 'g1' },
      { ...lunch, expenseId: 'lunch-2', amount: 30, splitGroupId: 'g1' },
    ];
    const html = render([...splitRows, fuel]);
    expect(html.match(/Part of a split receipt/g)).toHaveLength(1);
    expect(html).toContain('2 rows, $42.17 total');
    expect(render([lunch, fuel])).not.toContain('Part of a split receipt');
  });

  it('offers only undo once the pair is cleared', () => {
    const html = render(clearAllPairs([lunch, fuel]));
    expect(html).toContain('Reviewed: not duplicates');
    expect(html).toContain('Undo');
    expect(html).not.toContain('To review');
  });

  it('marks a later arrival as new and offers to clear all of its pairs at once', () => {
    const html = render([...clearAllPairs([lunch, fuel]), books]);
    expect(html).toContain('bookstore');
    expect(html.match(/>New</g)).toHaveLength(1);
    expect(html).toContain('None of these are duplicates');
    expect(html).toContain('Marked as not duplicates');
  });
});
