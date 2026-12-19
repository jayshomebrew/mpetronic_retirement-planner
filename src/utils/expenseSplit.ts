import type { ActualExpense, NotDuplicateMark } from '../shared/types/expenses';

const CENTS_PER_DOLLAR = 100;
const SPLIT_GROUP_ID_PREFIX = 'split_';

/** A single non-negative decimal term such as "12", "12.", "12.99" or ".5". */
const AMOUNT_TERM_PATTERN = /^(\d+\.?\d*|\.\d+)$/;

export function toCents(dollars: number): number {
  return Math.round(dollars * CENTS_PER_DOLLAR);
}

export function fromCents(cents: number): number {
  return cents / CENTS_PER_DOLLAR;
}

/**
 * Parses an amount field that may hold a simple sum such as "12.99+8.50+22".
 * Returns the total in cents, 0 for an empty field, or null when the text is not a valid amount.
 */
export function parseAmountExpression(text: string): number | null {
  const cleaned = text.replace(/[$,\s]/g, '');
  if (cleaned === '') return 0;

  let totalCents = 0;
  for (const term of cleaned.split('+')) {
    if (!AMOUNT_TERM_PATTERN.test(term)) return null;
    totalCents += toCents(parseFloat(term));
  }
  return totalCents;
}

export interface SplitBlockDraft {
  /** Local key for the block, only used by the UI. */
  key: string;
  catalogId: string;
  /** Set when the block edits an already stored expense row. */
  expenseId?: string;
  /** One text entry per item typed on the receipt; each may itself be a "+" expression. */
  amounts: string[];
}

/** Sum of a block's entries in cents. Invalid entries count as zero (the UI flags them separately). */
export function blockCents(amounts: string[]): number {
  return amounts.reduce((sum, text) => sum + (parseAmountExpression(text) ?? 0), 0);
}

export function hasInvalidAmount(amounts: string[]): boolean {
  return amounts.some(text => parseAmountExpression(text) === null);
}

export function allocatedCents(blocks: SplitBlockDraft[]): number {
  return blocks.reduce((sum, block) => sum + blockCents(block.amounts), 0);
}

export function remainingCents(totalCents: number, blocks: SplitBlockDraft[]): number {
  return totalCents - allocatedCents(blocks);
}

/**
 * Returns the block's amount entries with the receipt's unallocated remainder added.
 * The remainder fills a trailing empty entry when there is one, otherwise it is appended.
 */
export function withRemainderApplied(blocks: SplitBlockDraft[], blockKey: string, totalCents: number): SplitBlockDraft[] {
  const remaining = remainingCents(totalCents, blocks);
  if (remaining <= 0) return blocks;

  return blocks.map(block => {
    if (block.key !== blockKey) return block;
    const remainderText = fromCents(remaining).toFixed(2);
    const lastIndex = block.amounts.length - 1;
    if (lastIndex >= 0 && block.amounts[lastIndex].trim() === '') {
      return { ...block, amounts: [...block.amounts.slice(0, lastIndex), remainderText] };
    }
    return { ...block, amounts: [...block.amounts, remainderText] };
  });
}

export function newSplitGroupId(): string {
  const webCrypto = (globalThis as { crypto?: Crypto }).crypto;
  const uniquePart =
    webCrypto?.randomUUID?.() ?? `${Date.now()}_${Math.random().toString(36).substring(2, 12)}`;
  return `${SPLIT_GROUP_ID_PREFIX}${uniquePart}`;
}

export interface DuplicateCandidate {
  date: string;
  amount: number;
  /** Number of category rows behind this candidate; 1 for an ordinary expense. */
  splitCount: number;
}

/**
 * Collapses split-receipt rows (same splitGroupId and date) into a single candidate whose amount is
 * the receipt total, so a statement charge for the whole receipt matches the group. Ordinary expenses
 * pass through unchanged.
 */
export function toDuplicateCandidates(
  expenses: Array<Pick<ActualExpense, 'date' | 'amount' | 'splitGroupId'>>
): DuplicateCandidate[] {
  const candidates: DuplicateCandidate[] = [];
  const groups = new Map<string, { date: string; cents: number; count: number }>();

  for (const expense of expenses) {
    if (!expense.splitGroupId) {
      candidates.push({ date: expense.date, amount: expense.amount, splitCount: 1 });
      continue;
    }
    const key = `${expense.splitGroupId}|${expense.date}`;
    const group = groups.get(key) ?? { date: expense.date, cents: 0, count: 0 };
    group.cents += toCents(expense.amount);
    group.count += 1;
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    candidates.push({ date: group.date, amount: fromCents(group.cents), splitCount: group.count });
  }
  return candidates;
}

let blockKeyCounter = 0;

export function newBlockKey(): string {
  blockKeyCounter += 1;
  return `blk_${Date.now()}_${blockKeyCounter}`;
}

export function emptyBlock(): SplitBlockDraft {
  return { key: newBlockKey(), catalogId: '', amounts: [''] };
}

/** Two same-amount entries this many days apart or fewer are treated as possible duplicates. */
export const POSSIBLE_DUPLICATE_DATE_WINDOW_DAYS = 3;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface PossibleDuplicateInfo {
  /** Identifies the group; members of one group share it. */
  groupId: number;
  /** Days between the earliest and latest entry in the group; 0 when all share one date. */
  daysApart: number;
  /** Earliest date in the group, for ordering groups. */
  groupFirstDate: string;
}

export interface PossibleDuplicates {
  /** Every flagged expense row, keyed by expenseId. Rows of a split receipt are all flagged. */
  byExpenseId: Map<string, PossibleDuplicateInfo>;
  /**
   * Rows suggested for deletion: everything but the earliest-created entry of a same-day group, or
   * the later-created entry of a two-entry near-date group. Larger near-date groups are left to the
   * user because they are more likely to be genuine repeat purchases.
   */
  extraExpenseIds: string[];
  groupCount: number;
  /** Same-amount pairs within the date window that have not been marked as not duplicates. */
  openPairs: DuplicatePair[];
  /** Same-amount pairs within the date window that the user marked as not duplicates. */
  clearedPairs: DuplicatePair[];
}

/** One side of a duplicate comparison: an ordinary expense, or a whole split receipt. */
export interface DuplicateUnit {
  /** The expenseId, or `splitGroupId|date` for a split receipt. */
  key: string;
  expenseIds: string[];
  dayNumber: number;
  date: string;
  cents: number;
  createdAt: string;
  /** Not-duplicate marks stored on any row of the unit, valid or not. */
  marks: NotDuplicateMark[];
}

export type DuplicatePair = [DuplicateUnit, DuplicateUnit];

function hasValidMark(self: DuplicateUnit, other: DuplicateUnit): boolean {
  return self.marks.some(
    mark =>
      mark.otherKey === other.key &&
      mark.selfDate === self.date &&
      mark.selfCents === self.cents &&
      mark.otherDate === other.date &&
      mark.otherCents === other.cents
  );
}

/** A mark on either side is enough, so a pair stays cleared if one row loses its marks. */
export function isPairCleared(a: DuplicateUnit, b: DuplicateUnit): boolean {
  return hasValidMark(a, b) || hasValidMark(b, a);
}

function toDayNumber(isoDate: string): number | null {
  const match = ISO_DATE_PATTERN.exec(isoDate || '');
  if (!match) return null;
  return Math.round(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / MS_PER_DAY);
}

/**
 * Finds stored expenses that may be duplicates of each other, using the import worksheet's rule
 * (same amount, split receipts counted once at the receipt total) with a date window, because a
 * hand-entered purchase and its bank posting can land on different days. Every two same-amount
 * entries within the window form a pair; pairs marked as not duplicates are set aside, and the
 * remaining pairs are joined into groups (so a run of near-date repeats is one group).
 */
export function findPossibleDuplicates(
  expenses: Array<
    Pick<ActualExpense, 'expenseId' | 'date' | 'amount' | 'splitGroupId' | 'createdAt' | 'notDuplicateOf'>
  >,
  windowDays: number = POSSIBLE_DUPLICATE_DATE_WINDOW_DAYS
): PossibleDuplicates {
  const units: DuplicateUnit[] = [];
  const splitUnits = new Map<string, DuplicateUnit>();

  for (const expense of expenses) {
    const dayNumber = toDayNumber(expense.date);
    if (dayNumber === null) continue;
    const cents = toCents(expense.amount);
    const createdAt = expense.createdAt || '';
    const marks = expense.notDuplicateOf ?? [];

    if (!expense.splitGroupId) {
      units.push({ key: expense.expenseId, expenseIds: [expense.expenseId], dayNumber, date: expense.date, cents, createdAt, marks });
      continue;
    }
    const key = `${expense.splitGroupId}|${expense.date}`;
    const unit = splitUnits.get(key);
    if (unit) {
      unit.expenseIds.push(expense.expenseId);
      unit.cents += cents;
      unit.marks.push(...marks);
      if (createdAt < unit.createdAt) unit.createdAt = createdAt;
    } else {
      splitUnits.set(key, { key, expenseIds: [expense.expenseId], dayNumber, date: expense.date, cents, createdAt, marks: [...marks] });
    }
  }
  units.push(...splitUnits.values());

  const unitsByCents = new Map<number, DuplicateUnit[]>();
  for (const unit of units) {
    if (unit.cents === 0) continue;
    const sameAmount = unitsByCents.get(unit.cents);
    if (sameAmount) sameAmount.push(unit);
    else unitsByCents.set(unit.cents, [unit]);
  }

  const byExpenseId = new Map<string, PossibleDuplicateInfo>();
  const extraExpenseIds: string[] = [];
  const openPairs: DuplicatePair[] = [];
  const clearedPairs: DuplicatePair[] = [];
  const unitsWithClearedPair = new Set<DuplicateUnit>();
  let groupCount = 0;

  const recordGroup = (group: DuplicateUnit[]) => {
    if (group.length < 2) return;
    groupCount += 1;
    const daysApart = group[group.length - 1].dayNumber - group[0].dayNumber;
    const info: PossibleDuplicateInfo = { groupId: groupCount, daysApart, groupFirstDate: group[0].date };
    for (const unit of group) {
      for (const expenseId of unit.expenseIds) byExpenseId.set(expenseId, info);
    }

    // Never suggest deleting anything from a group the user has partly marked as real
    if (group.some(unit => unitsWithClearedPair.has(unit))) return;

    const isSameDay = daysApart === 0;
    if (!isSameDay && group.length > 2) return;
    // Keep the earliest-created entry (stable for ties, so the earlier-dated one wins)
    const byCreation = [...group].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const unit of byCreation.slice(1)) extraExpenseIds.push(...unit.expenseIds);
  };

  for (const sameAmount of unitsByCents.values()) {
    if (sameAmount.length < 2) continue;
    sameAmount.sort((a, b) => a.dayNumber - b.dayNumber);

    // All pairs within the window, not just neighbors: clearing A-B must not hide A-C
    const componentOf = sameAmount.map((_, index) => index);
    for (let i = 0; i < sameAmount.length; i++) {
      for (let j = i + 1; j < sameAmount.length; j++) {
        if (sameAmount[j].dayNumber - sameAmount[i].dayNumber > windowDays) break;
        const pair: DuplicatePair = [sameAmount[i], sameAmount[j]];
        if (isPairCleared(...pair)) {
          clearedPairs.push(pair);
          unitsWithClearedPair.add(pair[0]);
          unitsWithClearedPair.add(pair[1]);
          continue;
        }
        openPairs.push(pair);
        const from = componentOf[j];
        const to = componentOf[i];
        if (from === to) continue;
        for (let k = 0; k < componentOf.length; k++) {
          if (componentOf[k] === from) componentOf[k] = to;
        }
      }
    }

    const groups = new Map<number, DuplicateUnit[]>();
    sameAmount.forEach((unit, index) => {
      const group = groups.get(componentOf[index]);
      if (group) group.push(unit);
      else groups.set(componentOf[index], [unit]);
    });
    for (const group of groups.values()) recordGroup(group);
  }

  return { byExpenseId, extraExpenseIds, groupCount, openPairs, clearedPairs };
}

export interface DuplicateReview {
  /** Every unit connected to the reviewed expense, whether by an open or a cleared pair. */
  units: DuplicateUnit[];
  openPairs: DuplicatePair[];
  clearedPairs: DuplicatePair[];
}

/** Collects what there is to review for one expense, or null if it is in no open or cleared pair. */
export function getDuplicateReview(duplicates: PossibleDuplicates, expenseId: string): DuplicateReview | null {
  const allPairs = [...duplicates.openPairs, ...duplicates.clearedPairs];
  const start = allPairs.flat().find(unit => unit.expenseIds.includes(expenseId));
  if (!start) return null;

  const connected = new Set<DuplicateUnit>([start]);
  let previousSize = 0;
  while (connected.size !== previousSize) {
    previousSize = connected.size;
    for (const [a, b] of allPairs) {
      if (connected.has(a) || connected.has(b)) {
        connected.add(a);
        connected.add(b);
      }
    }
  }

  return {
    units: [...connected].sort((a, b) => a.dayNumber - b.dayNumber || a.createdAt.localeCompare(b.createdAt)),
    openPairs: duplicates.openPairs.filter(([a]) => connected.has(a)),
    clearedPairs: duplicates.clearedPairs.filter(([a]) => connected.has(a)),
  };
}

/**
 * Builds the expense updates that mark the given pairs as not duplicates ('clear') or remove that
 * mark ('undo'), on every row of both sides. Marks against other expenses are kept as they are,
 * including ones whose other side is not loaded (it may be in a year outside the current scope).
 */
export function buildNotDuplicateUpdates(
  expenses: Array<Pick<ActualExpense, 'expenseId' | 'notDuplicateOf'>>,
  pairs: DuplicatePair[],
  action: 'clear' | 'undo'
): Array<{ id: string; updates: { notDuplicateOf: NotDuplicateMark[] } }> {
  const storedMarks = new Map(expenses.map(expense => [expense.expenseId, expense.notDuplicateOf ?? []]));
  const nextMarks = new Map<string, NotDuplicateMark[]>();

  for (const [a, b] of pairs) {
    for (const [self, other] of [[a, b], [b, a]]) {
      for (const id of self.expenseIds) {
        const marks = (nextMarks.get(id) ?? storedMarks.get(id) ?? []).filter(mark => mark.otherKey !== other.key);
        if (action === 'clear') {
          marks.push({
            otherKey: other.key,
            selfDate: self.date,
            selfCents: self.cents,
            otherDate: other.date,
            otherCents: other.cents,
          });
        }
        nextMarks.set(id, marks);
      }
    }
  }

  return [...nextMarks].map(([id, notDuplicateOf]) => ({ id, updates: { notDuplicateOf } }));
}
