import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AwsCloudStorageAdapter } from '../AwsCloudStorageAdapter';
import { InMemoryStorageAdapter } from '../InMemoryStorageAdapter';
import { AuthService } from '../../auth/AuthService';

import { IndexedDbStorageAdapter } from '../IndexedDbStorageAdapter';

const createMockStorage = () => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] || null,
    setItem: (key: string, value: string) => {
      store[key] = value;
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
  };
};

describe('AwsCloudStorageAdapter', () => {
  let adapter: AwsCloudStorageAdapter;
  let mockLocal: InMemoryStorageAdapter;

  beforeEach(() => {
    const mockStorage = createMockStorage();
    vi.stubGlobal('localStorage', mockStorage);
    vi.stubGlobal('window', {
      localStorage: mockStorage,
      dispatchEvent: vi.fn(),
    });
    vi.stubGlobal('navigator', {
      onLine: true,
    });
    AuthService.signOut();
    vi.restoreAllMocks();
    mockLocal = new InMemoryStorageAdapter();
    adapter = new AwsCloudStorageAdapter(mockLocal as unknown as IndexedDbStorageAdapter);
  });

  it('saves and retrieves expenses locally', async () => {
    const expense = await adapter.saveExpense({
      date: '2026-09-25',
      amount: 45.5,
      categoryId: 'cat_groceries',
      categoryName: 'Living - Groceries',
      enteredBy: 'Mike',
    });

    expect(expense.expenseId).toBeDefined();
    expect(expense.syncStatus).toBe('PENDING_SYNC');

    const expenses = await adapter.getExpenses(2026, 9);
    expect(expenses.length).toBe(1);
    expect(expenses[0].amount).toBe(45.5);
  });

  it('saves and retrieves categories', async () => {
    const category = await adapter.saveCategory({
      id: 'cat_coffee',
      name: 'Living - Coffee',
      plannedMonthlyDefault: 50,
    });

    expect(category.id).toBe('cat_coffee');
    const allCats = await adapter.getCategories();
    expect(allCats.some(c => c.id === 'cat_coffee')).toBe(true);
  });

  it('keeps a locally created category when its cloud push failed, then retries it', async () => {
    vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
    vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValueOnce({ ok: false, status: 500 } as unknown as Response);

    await adapter.saveCategory({ id: 'item_custom_1', name: 'Leisure - Hobbies', plannedMonthlyDefault: 0, isCustom: true });
    await new Promise(resolve => setTimeout(resolve, 0));

    // Refresh from the cloud, which does not have the category yet; the retry push succeeds
    fetchSpy
      .mockResolvedValueOnce({ ok: true, json: async () => ({ categories: [] }) } as unknown as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) } as unknown as Response);
    const cats = await adapter.getCategories(true);

    expect(cats.some(c => c.id === 'item_custom_1')).toBe(true);
    const pushes = fetchSpy.mock.calls.filter(([, init]) => (init as RequestInit)?.method === 'POST');
    expect(pushes.length).toBe(2);
  });

  it('flushes pending expenses when authenticated', async () => {
    // Save expense while unauthenticated
    await adapter.saveExpense({
      date: '2026-09-25',
      amount: 100,
      categoryId: 'cat_dining',
      categoryName: 'Leisure - Dining',
      enteredBy: 'Mike',
    });

    const pendingBefore = await adapter.getPendingSyncExpenses();
    expect(pendingBefore.length).toBe(1);

    // Authenticate
    vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
    vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');

    // Mock API Gateway batch response
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ status: 'success', count: 1 }),
    } as unknown as Response);

    const result = await adapter.flushPendingExpenses();
    expect(result.syncedCount).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const pendingAfter = await adapter.getPendingSyncExpenses();
    expect(pendingAfter.length).toBe(0);
  });

  it('updates an existing expense and flushes updates to cloud', async () => {
    const saved = await adapter.saveExpense({
      date: '2026-09-10',
      amount: 50,
      categoryId: 'cat_groceries',
      categoryName: 'Groceries',
      enteredBy: 'Mike',
    });

    vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
    vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'success' }),
    } as unknown as Response);

    const updated = await adapter.updateExpense(saved.expenseId, {
      amount: 75.25,
      notes: 'Weekly groceries at Trader Joes',
    });

    expect(updated.amount).toBe(75.25);
    expect(updated.notes).toBe('Weekly groceries at Trader Joes');
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('deletes old remote item if date month/year changed during update', async () => {
    const saved = await adapter.saveExpense({
      date: '2026-08-25',
      amount: 30,
      categoryId: 'cat_fuel',
      categoryName: 'Fuel',
      enteredBy: 'Mike',
    });

    vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
    vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'success' }),
    } as unknown as Response);

    await adapter.updateExpense(saved.expenseId, {
      date: '2026-09-02',
    });

    // First fetch should be DELETE /api/expenses/{id}
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(`/api/expenses/${encodeURIComponent(saved.expenseId)}`),
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('updates multiple expenses in batch and triggers a single cloud flush', async () => {
    const exp1 = await adapter.saveExpense({
      date: '2026-09-01',
      amount: 20,
      categoryId: 'cat_coffee',
      categoryName: 'Living - Coffee',
      enteredBy: 'Mike',
    });
    const exp2 = await adapter.saveExpense({
      date: '2026-09-02',
      amount: 40,
      categoryId: 'cat_dining',
      categoryName: 'Leisure - Dining',
      enteredBy: 'Mike',
    });

    vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
    vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'success' }),
    } as unknown as Response);

    const updated = await adapter.updateExpensesBatch([
      { id: exp1.expenseId, updates: { category: 'Miscellaneous', name: 'Gifts' } },
      { id: exp2.expenseId, updates: { category: 'Miscellaneous', name: 'Gifts' } },
    ]);

    expect(updated.length).toBe(2);
    expect(updated[0].category).toBe('Miscellaneous');
    expect(updated[0].name).toBe('Gifts');
    expect(updated[1].category).toBe('Miscellaneous');
    expect(updated[1].name).toBe('Gifts');

    // flushPendingExpenses was called once for the batch
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/api/expenses/batch'),
      expect.objectContaining({ method: 'POST' })
    );
  });

  describe('deleting expenses', () => {
    const logExpense = (id: number) =>
      adapter.saveExpense({
        date: '2026-09-15',
        amount: 10 + id,
        categoryId: 'cat_fuel',
        categoryName: 'Fuel',
        enteredBy: 'Mike',
      });

    const signIn = () => {
      vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    };

    it('passes the expense date so the cloud can delete by key', async () => {
      const saved = await logExpense(1);
      signIn();
      const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as unknown as Response);

      await adapter.deleteExpense(saved.expenseId);

      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining(`/api/expenses/${encodeURIComponent(saved.expenseId)}?date=2026-09-15`),
        expect.objectContaining({ method: 'DELETE' })
      );
    });

    it('batch deletes locally and sends chunked cloud requests instead of one per record', async () => {
      const saved = await Promise.all([logExpense(1), logExpense(2), logExpense(3)]);
      const keep = await logExpense(4);
      signIn();
      const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as unknown as Response);

      await adapter.deleteExpensesBatch(saved.map(e => ({ id: e.expenseId, date: e.date })));

      // Read via the local adapter: adapter.getExpenses would trigger an extra cloud pull
      const remaining = await mockLocal.getExpenses(2026);
      expect(remaining.map(e => e.expenseId)).toEqual([keep.expenseId]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(String(url)).toContain('/api/expenses/batch-delete');
      expect((init as RequestInit).method).toBe('POST');
      expect(JSON.parse((init as RequestInit).body as string).expenses).toEqual(
        saved.map(e => ({ expenseId: e.expenseId, date: '2026-09-15' }))
      );
    });

    it('still deletes locally when signed out, without contacting the cloud', async () => {
      const saved = await logExpense(1);
      const fetchSpy = vi.spyOn(global, 'fetch');

      await adapter.deleteExpensesBatch([{ id: saved.expenseId, date: saved.date }]);

      expect(await adapter.getExpenses(2026)).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('does not throw when the cloud request fails', async () => {
      const saved = await logExpense(1);
      signIn();
      vi.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 500 } as unknown as Response);

      await expect(
        adapter.deleteExpensesBatch([{ id: saved.expenseId, date: saved.date }])
      ).resolves.toBeUndefined();
      expect(await mockLocal.getExpenses(2026)).toHaveLength(0);
    });
  });

  it('does not overwrite newer local edits with stale remote snapshots during cloud sync', async () => {
    // Local record already flushed (SYNCED) with a newer edit at 12:00, so the
    // pending-ID guard cannot protect it; only the timestamp guard can.
    const saved = await mockLocal.saveExpense({
      date: '2026-09-05',
      amount: 50,
      categoryId: 'cat_misc_gifts',
      categoryName: 'Miscellaneous - Gifts',
      category: 'Miscellaneous',
      name: 'Gifts',
      enteredBy: 'Mike',
      createdAt: '2026-09-05T10:00:00.000Z',
      updatedAt: '2026-09-05T12:00:00.000Z',
      syncStatus: 'SYNCED',
    });

    vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
    vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');

    // Remote returns older snapshot from 10:00
    vi.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          expenseId: saved.expenseId,
          date: '2026-09-05',
          amount: 50,
          categoryId: 'cat_phone',
          categoryName: 'Home - Cell Phone',
          enteredBy: 'Mike',
          createdAt: '2026-09-05T10:00:00.000Z',
          updatedAt: '2026-09-05T10:00:00.000Z',
        },
      ],
    } as unknown as Response);

    const expenses = await adapter.getExpenses(2026, 9);
    expect(expenses.length).toBe(1);
    // Should preserve newer local edit
    expect(expenses[0].category).toBe('Miscellaneous');
    expect(expenses[0].name).toBe('Gifts');
  });

  describe('syncLatestExpensesFromCloud', () => {
    const remoteRow = (id: string, amount: number, updatedAt: string) => ({
      expenseId: id,
      date: '2026-09-05',
      amount,
      categoryId: 'cat_misc_gifts',
      categoryName: 'Miscellaneous - Gifts',
      enteredBy: 'Spouse',
      createdAt: '2026-09-05T10:00:00.000Z',
      updatedAt,
    });

    beforeEach(() => {
      vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    });

    it('requests only the latest N and merges the spouse entries into the local cache', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ expenses: [remoteRow('exp_spouse_1', 12, '2026-09-05T10:00:00.000Z')] }),
      } as unknown as Response);

      const merged = await adapter.syncLatestExpensesFromCloud(25);

      expect(merged).toBe(1);
      expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('/api/expenses?latest=25'), expect.anything());
      const local = await mockLocal.getExpenses(2026, 9);
      expect(local.map(e => e.expenseId)).toContain('exp_spouse_1');
    });

    it('never deletes local rows that are absent from the partial remote window', async () => {
      await mockLocal.saveExpense({
        date: '2026-01-10',
        amount: 5,
        categoryId: 'cat_misc_gifts',
        categoryName: 'Miscellaneous - Gifts',
        enteredBy: 'Mike',
        expenseId: 'exp_old_synced',
        syncStatus: 'SYNCED',
      } as never);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ expenses: [] }),
      } as unknown as Response);

      await adapter.syncLatestExpensesFromCloud();

      const local = await mockLocal.getExpenses(2026, 1);
      expect(local.some(e => e.expenseId === 'exp_old_synced')).toBe(true);
    });

    it('throws on a failed response so the caller can report it', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 500 } as unknown as Response);
      await expect(adapter.syncLatestExpensesFromCloud()).rejects.toThrow('status 500');
    });
  });

  describe('not-duplicate marks', () => {
    const marks = [
      { otherKey: 'exp_b', selfDate: '2026-09-05', selfCents: 1200, otherDate: '2026-09-06', otherCents: 1200 },
    ];
    const row = (notDuplicateOf?: unknown) => ({
      expenseId: 'exp_a',
      date: '2026-09-05',
      amount: 12,
      categoryId: 'cat_misc_gifts',
      categoryName: 'Miscellaneous - Gifts',
      enteredBy: 'Mike',
      notDuplicateOf,
      updatedAt: '2030-01-01T00:00:00.000Z',
    });
    const respondWith = (expense: unknown) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ expenses: [expense] }),
      } as unknown as Response);
    const seedLocalMarks = () =>
      mockLocal.saveExpense({
        ...row(marks),
        syncStatus: 'SYNCED',
        updatedAt: '2026-09-05T10:00:00.000Z',
      } as never);
    const localMarks = async () => (await mockLocal.getExpenseById('exp_a'))?.notDuplicateOf;

    beforeEach(() => {
      vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    });

    it('takes marks made on another device', async () => {
      respondWith(row(marks));
      await adapter.syncLatestExpensesFromCloud();
      expect(await localMarks()).toEqual(marks);
    });

    it('keeps local marks when the cloud record has none', async () => {
      await seedLocalMarks();
      respondWith(row(null));
      await adapter.syncLatestExpensesFromCloud();
      expect(await localMarks()).toEqual(marks);
    });

    it('applies an undo from another device', async () => {
      await seedLocalMarks();
      respondWith(row([]));
      await adapter.syncLatestExpensesFromCloud();
      expect(await localMarks()).toEqual([]);
    });

    it('keeps marks on a full pull', async () => {
      respondWith(row(marks));
      await adapter.getAllExpensesFromCloud();
      expect(await localMarks()).toEqual(marks);
    });
  });

  describe('getExpensesForDate', () => {
    const row = (id: string, date: string, syncStatus: 'SYNCED' | 'PENDING_SYNC' = 'SYNCED') => ({
      expenseId: id,
      date,
      amount: 10,
      categoryId: 'cat_misc_gifts',
      categoryName: 'Miscellaneous - Gifts',
      enteredBy: 'Mike',
      splitGroupId: 'split_1',
      syncStatus,
    });
    const seed = (value: ReturnType<typeof row>) => mockLocal.saveExpense(value as never);
    const respondWith = (expenses: unknown[]) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ expenses }),
      } as unknown as Response);

    beforeEach(() => {
      vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
      vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    });

    it('requests one day, adds new rows and removes rows deleted elsewhere', async () => {
      await seed(row('exp_deleted', '2026-09-05'));
      await seed(row('exp_unsent', '2026-09-05', 'PENDING_SYNC'));
      await seed(row('exp_other_day', '2026-09-06'));
      const fetchSpy = respondWith([row('exp_added', '2026-09-05')]);

      const rows = await adapter.getExpensesForDate('2026-09-05');

      expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('/api/expenses?date=2026-09-05'), expect.anything());
      expect(rows.map(e => e.expenseId).sort()).toEqual(['exp_added', 'exp_unsent']);
      expect((await mockLocal.getExpenses(2026, 9)).map(e => e.expenseId)).toContain('exp_other_day');
    });

    it('ignores other days returned by a backend without the date filter', async () => {
      respondWith([row('exp_other_day', '2026-09-06')]);

      expect(await adapter.getExpensesForDate('2026-09-05')).toEqual([]);
      expect(await mockLocal.getExpenses(2026, 9)).toEqual([]);
    });

    it('keeps the cached rows when the request fails', async () => {
      await seed(row('exp_cached', '2026-09-05'));
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 500 } as unknown as Response);

      const rows = await adapter.getExpensesForDate('2026-09-05');

      expect(rows.map(e => e.expenseId)).toEqual(['exp_cached']);
    });
  });

  it('reads categories from the cache only once automatic refresh is off', async () => {
    vi.spyOn(AuthService, 'isAuthenticated').mockReturnValue(true);
    vi.spyOn(AuthService, 'getIdToken').mockResolvedValue('mock_token');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 500 } as unknown as Response);
    adapter.setAutoCategoryRefresh(false);

    await adapter.getCategories();
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(adapter.refreshCategories()).rejects.toThrow('status 500');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
