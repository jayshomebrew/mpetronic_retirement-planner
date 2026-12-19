# Implementation Plan: Mark possible duplicate expenses as "Not duplicates"

Status: IMPLEMENTED on branch not-duplicate-expense-pairs (app) and CDK main, uncommitted and
not deployed. Remaining: manual check in the browser, commit, `/deploy-cdk`, then `/deploy`.

Deviation from the original text: marks are never pruned because the other side is missing from the
loaded set (Bulk Edit can be scoped to one year, so a Dec 31 / Jan 2 pair would look orphaned).
Orphaned marks are ignored at read time and left in place.
Added in implementation: `src/components/DuplicateReviewDialog.tsx`, and CDK test
`test/expenses-batch-save.test.ts`.

## 1. Problem

Bulk Edit Actual Expenses flags "Possible duplicates": same amount, dates within 3 days.
Sometimes two flagged expenses are really two separate purchases that happen to share a price.
There is no way to say so, so they stay flagged forever.

Requirements:

- Click a flagged expense and see the expenses it is considered a duplicate of.
- Mark them as not duplicates, so they stop being flagged.
- If a new expense later shows up that matches one or more of the already cleared expenses,
  it must still be flagged, reviewable, and clearable.
- A clearance can be reviewed again and undone.

## 2. Core design decision

A clearance belongs to a **pair** of expenses ("A and B are not duplicates of each other"), not to
a single expense. A per-expense "ignore" flag would silently hide a real duplicate of A that
arrives later.

Expected behavior, starting from A and B cleared as not duplicates:

| Event | Flagged | Notes |
|---|---|---|
| Nothing new | none | A and B show a gray "Reviewed" badge |
| C arrives, matches both A and B | A, B, C | A-B shown as already cleared; A-C and B-C need review |
| C arrives, within the window of B only | B, C | A stays quiet |
| User clears C against both | none | All three pairs cleared |
| D arrives later | D and whichever it matches | Same rules again |
| User undoes A-B | A, B | Back to a normal possible duplicate |
| Date or amount of A is edited and it still matches B | A, B | The old clearance is void |

## 3. UI

Clicking the amber "Possible duplicate" badge opens a comparison dialog:

```
Possible duplicates - $42.17

  Dec 10   Food - Dining        "lunch with Sam"     entered Dec 10
  Dec 12   Auto - Fuel          "gas"                imported Dec 14   NEW

Pairs to review
  Dec 10  <->  Dec 12   (2 days apart)                 [Not duplicates]

Already cleared
  (none)

[None of these are duplicates]   [Delete one...]   [Close]
```

- Each entry shows date, category and line item, amount, memo/notes, and when it was entered.
- Show the entered date from `createdAt`. Only say "imported" if there is a reliable way to tell.
- One `[Not duplicates]` button per uncleared pair.
- `[None of these are duplicates]` clears every uncleared pair in the group in one save.
- Cleared pairs are listed under "Already cleared" with an `[Undo]` button.
- `[Delete one...]` uses the modal's existing delete path and confirmation.
- An expense with cleared pairs and no open ones shows a small gray "Reviewed" badge that opens
  the same dialog.
- The badge sits inside a `<tr onClick>` that toggles row selection, so the badge click needs
  `stopPropagation`.
- The "duplicates only" filter shows only groups with at least one uncleared pair.

## 4. Data model

Add one optional field to `ActualExpense` in `src/shared/types/expenses.ts`:

```ts
export interface NotDuplicateMark {
  otherKey: string;    // unit key of the other side
  selfDate: string;    // fingerprint of this side when it was cleared
  selfCents: number;
  otherDate: string;   // fingerprint of the other side when it was cleared
  otherCents: number;
}

// on ActualExpense
notDuplicateOf?: NotDuplicateMark[];
```

Rules:

- Unit key is the same unit `findPossibleDuplicates` already uses: the `expenseId` for a normal
  expense, or `splitGroupId|date` for a split receipt.
- For a split receipt, cents is the receipt total, and the mark is written to every row of the unit.
- Write the mark on both sides of the pair. A pair counts as cleared if either side holds a valid
  mark for the other, which also gives some protection if one row loses the field.
- A mark is valid only while both units still exist and both fingerprints (date and cents) still
  match. Validity is computed at read time; no cleanup job is needed.
- Marks pointing at a deleted expense are ignored. They can be pruned the next time that row's
  marks are written.
- Undo removes the mark from both sides. Persist an empty array as `[]` (not missing), see the
  sync notes below.

## 5. Detection changes

File: `src/utils/expenseSplit.ts`, `findPossibleDuplicates` (around lines 180-253).

Today it buckets units by cents, sorts by day, and chains each unit to the previous one if within
`POSSIBLE_DUPLICATE_DATE_WINDOW_DAYS`. Chaining only looks at neighbors, which is not enough once
pairs can be excluded (A-B cleared must not hide A-C).

New algorithm:

1. Build units and cents buckets as today.
2. Within a bucket, compute every pair of units within the date window (all pairs, not just
   neighbors).
3. Split those pairs into `openPairs` and `clearedPairs` using the valid marks.
4. Groups are the connected components over `openPairs` only. Every unit in a component of two or
   more is flagged.
5. Return the existing shape (`byExpenseId`, `extraExpenseIds`, `groupCount`) plus what the dialog
   and the "Reviewed" badge need: open pairs per group and cleared pairs per expense.

With no marks at all, the output must be identical to today's. Keep the existing tests passing
unmodified as proof of that.

Put the pair and mark helpers (build mark, is mark valid, add mark, remove mark) in pure functions
next to it so they are unit testable without the modal.

## 6. Safety rule for "Select extra copies"

`handleSelectDuplicateExtras` in `src/components/BulkEditExpensesModal.tsx` (around line 407) selects
`extraExpenseIds` so the user can delete them. This is the one place a mistake loses data.

- An expense with any valid cleared pair is never placed in `extraExpenseIds`.
- A group that contains any unit with a valid cleared pair contributes no auto-selected extras at
  all. Those groups are resolved by hand in the dialog.

## 7. Files to change

### App repo (`retirement-planner`)

1. `src/shared/types/expenses.ts` (lines 15-34): add the type and field.
2. `src/utils/expenseSplit.ts`: detection changes, mark helpers, extras rule.
3. `src/components/BulkEditExpensesModal.tsx`: clickable badge (around 1076-1082), "Reviewed" badge,
   dialog wiring, filter (around 246 and 801-815), persist via `adapter.updateExpensesBatch`.
4. New component for the dialog, e.g. `src/components/DuplicateReviewDialog.tsx`, to keep the modal
   from growing further.
5. `src/shared/storage/AwsCloudStorageAdapter.ts`:
   - `getAllExpensesFromCloud` (around 490-505) maps fields explicitly into `saveExpense`. Add
     `notDuplicateOf` or it is dropped on a full pull.
   - `mergeRemoteExpenses` (369-401) already preserves a local `splitGroupId` when the cloud copy
     lacks it. Do the same for `notDuplicateOf`, only when the remote value is null or undefined.
     A remote `[]` must win, otherwise an undo on one device is reverted on another.
6. `src/shared/storage/IndexedDbStorageAdapter.ts`: no change expected (`normalizeStoredExpense`
   spreads the raw record). Confirm with a test.
7. `src/shared/storage/InMemoryStorageAdapter.ts`: confirm save and update keep the field.
8. Check for any other place that rebuilds an expense field by field (expenser app edit paths in
   `src/apps/expenser/ExpenserApp.tsx`, `scripts/migrate-expenses.ts`, export code) and carry the
   field where it matters.

### CDK repo (`../retirement-planner-cdk`)

9. `src/lambda/expenses.ts` (around 212-228): `POST /api/expenses/batch` builds the DynamoDB item
   from an explicit whitelist and writes it with a full-overwrite PutRequest. Add
   `notDuplicateOf: Array.isArray(exp.notDuplicateOf) ? exp.notDuplicateOf : null`.
   Without this the feature appears to work locally and is silently lost in the cloud.
10. `src/lambda/export.ts` (around 40-51): add the field to the export whitelist so backups keep it.
11. GET already spreads the stored item; no change expected.

### Out of scope

- The dedupe check in `src/components/ImportExpensesModal.tsx` (around 265-337) is a separate
  exact date + amount match of incoming rows against the database. Leave it unchanged.
- No change to the 3 day window or to how amounts are matched.

## 8. Edge cases

- Stale client: an installed PWA running old code that re-saves a cleared expense may send it
  without the field, and the PutRequest overwrites the whole row. Writing the mark on both sides
  keeps the pair cleared unless both rows are overwritten. Worst case the pair is flagged again,
  which is the safe direction.
- Moving an expense to another month makes `updateExpense` delete the old remote row and write a
  new one. The date changed, so the mark is void anyway.
- Editing only the category, line item, or memo must NOT void a clearance.
- Editing one row of a split receipt changes the receipt total, which voids the clearance.
- Three or more same-amount expenses on the same day: pairs are cleared independently, and
  "None of these are duplicates" covers the common case.

## 9. Tests

In `src/utils/__tests__/expenseSplit.test.ts`:

- Each row of the behavior table in section 2.
- Output with no marks is identical to today (existing tests unmodified).
- A-B cleared, C between or around them: A-C is still found even when A and C are not neighbors
  in date order.
- Mark is void after a date change, after an amount change, and when the other side is deleted.
- Mark survives a category or memo edit.
- A mark present on only one side still clears the pair.
- Split receipt cleared at receipt level.
- `extraExpenseIds` never contains a cleared expense, or anything from a group with a cleared pair.

In `src/shared/storage/__tests__/AwsCloudStorageAdapter.test.ts`:

- Full pull keeps `notDuplicateOf`.
- Merge keeps the local value when remote is null, and takes the remote value when it is `[]`.

In `src/components/__tests__/BulkEditExpensesModal.test.ts`:

- Badge click opens the dialog and does not toggle row selection.
- Clearing and undo persist to both sides.

## 10. Verification

Run each as a separate command:

1. `npm run lint`
2. `npm run test:run`
3. `npm run build`
4. Lint/build/tests in the CDK repo as applicable.

Manual check in the app: clear a pair, reload, confirm it stays cleared; open on a second device and
confirm it is cleared there; add a third matching expense and confirm it is flagged; undo and
confirm both are flagged again on both devices.

## 11. Deploy order

1. `/deploy-cdk` first, so the backend stores the field before any client sends it.
2. `/deploy` second.

If the app is deployed first, clearances made in the gap are dropped by the old Lambda.
