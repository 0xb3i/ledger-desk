import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { LocalDatabase } from '../src/local/database';
import { applyMigrations } from '../src/local/migrations';
import { app } from '../src/server';
import type { Env } from '../src/server/types';
import type { AaOffsetDetail, CurrentBackup, Transaction, TransactionInput } from '../src/shared/contracts';
import { normalizeInput } from '../src/server/ledger/domain';
import { changeStatus, createTransaction, updateTransaction } from '../src/server/ledger/repository';
import { getSummary, listTransactions } from '../src/server/ledger/queries';

let db: LocalDatabase, env: Env, cookie: string;
const origin = 'https://aa-offsets.test';
const accessKey = `aa-offsets_${'test-key'.repeat(8)}`;
async function request<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<{ status: number; data: T }> {
  const response = await app.request(`${origin}/api${path}`, {
    method,
    headers: { Cookie: cookie, ...(method !== 'GET' ? { Origin: origin, 'Content-Type': 'application/json' } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env);
  return { status: response.status, data: (await response.json() as { data: T }).data };
}
beforeEach(async () => {
  db = new LocalDatabase(':memory:');
  await applyMigrations(db, resolve('migrations'));
  env = { DB: db, OWNER_ACCESS_KEY: accessKey };
  const login = await app.request(`${origin}/api/session`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessKey }) }, env);
  cookie = login.headers.get('Set-Cookie')!.split(';')[0];
});
afterEach(() => db.close());

async function create(input: Partial<TransactionInput> & Pick<TransactionInput, 'kind' | 'amount'>) {
  return (await createTransaction(db, normalizeInput({
    occurredAt: '2026-12-03T16:16:00+08:00', description: '合成测试账目', accountId: 'cmb-default', categoryId: null, ...input,
  }), { scope: 'manual', source: 'manual', key: crypto.randomUUID() })).transaction;
}
const meal = () => create({ kind: 'expense', amount: '195', description: '合成烧腊店', categoryId: 'food' });
const withdrawal = (amount = '164.25') => create({ kind: 'transfer', transferDirection: 'inflow', amount, description: '合成微信零钱提现', occurredAt: '2026-12-03T18:37:00+08:00' });
const link = (income: Transaction, expense: Transaction, amount?: string) =>
  request<Transaction>(`/transactions/${income.id}/aa`, 'PUT', { expenseId: expense.id, version: income.version, ...(amount ? { amount } : {}) });

describe('AA 收款抵扣支出', () => {
  it('转入抵扣到支出后：实际支出减少、AA 部分不算收入，结余不变，并归入「AA 钱」', async () => {
    const expense = await meal(), income = await withdrawal();
    const before = await getSummary(db, '2026-12');
    const detail = await request<AaOffsetDetail>(`/transactions/${income.id}/aa`);
    expect(detail.data.offset).toBeNull();
    expect(detail.data.candidates[0]).toMatchObject({ expense: { id: expense.id }, remainingCents: 19500 });

    const linked = await link(income, expense);
    expect(linked.status).toBe(200);
    expect(linked.data).toMatchObject({ categoryId: 'aa', categorySource: 'manual', aaAdjustment: { offsetCents: 16425, netCents: 0, expenseId: expense.id } });

    const after = await getSummary(db, '2026-12');
    expect(after).toMatchObject({ expenseCents: 3075, grossExpenseCents: 19500, aaOffsetCents: 16425, incomeCents: 0, aaReceivedCents: 16425 });
    expect(after.netIncomeCents).toBe(before.netIncomeCents);
    expect(after.categories).toEqual([expect.objectContaining({ categoryId: 'food', amountCents: 3075 })]);
    expect(after.incomeCategories).toEqual([]);

    const page = await listTransactions(db, { month: '2026-12' });
    expect(page.items.find(item => item.id === expense.id)?.aaAdjustment).toEqual({ offsetCents: 16425, netCents: 3075, expenseId: null });
    expect(page.summary).toMatchObject({ expenseCents: 3075, incomeCents: 0, incomeCount: 0, netIncomeCents: before.netIncomeCents });
  });

  it('收款大于剩余可抵金额时默认只抵扣剩余部分，其余仍计入收入；手填金额超限会拒绝', async () => {
    const expense = await meal(), income = await withdrawal('300');
    expect((await link(income, expense, '300')).status).toBe(422);
    const linked = await link(income, expense);
    expect(linked.data.aaAdjustment).toEqual({ offsetCents: 19500, netCents: 10500, expenseId: expense.id });
    const summary = await getSummary(db, '2026-12');
    expect(summary).toMatchObject({ expenseCents: 0, incomeCents: 10500, aaReceivedCents: 19500 });
    expect(summary.incomeCategories).toEqual([expect.objectContaining({ categoryId: 'aa', amountCents: 10500 })]);
    // 支出已抵完，另一笔 AA 收款无法再抵扣
    const second = await withdrawal('20');
    expect((await link(second, expense)).status).toBe(422);
  });

  it('多笔 AA 收款可抵同一支出；更换、取消抵扣与改出「AA 钱」都会恢复为收入', async () => {
    const expense = await meal(), other = await create({ kind: 'expense', amount: '50', description: '合成奶茶', categoryId: 'food' });
    const a = await create({ kind: 'income', amount: '48.75', description: '合成朋友甲转账' });
    const b = await create({ kind: 'income', amount: '48.75', description: '合成朋友乙转账' });
    const linkedA = (await link(a, expense)).data, linkedB = (await link(b, expense)).data;
    expect((await getSummary(db, '2026-12')).expenseCents).toBe(9750 + 5000);

    const moved = await link(linkedA, other, '30');
    expect(moved.data.aaAdjustment).toEqual({ offsetCents: 3000, netCents: 1875, expenseId: other.id });
    expect((await getSummary(db, '2026-12'))).toMatchObject({ expenseCents: 14625 + 2000, incomeCents: 1875 });

    const cleared = await request<Transaction>(`/transactions/${b.id}/aa`, 'DELETE', { version: linkedB.version });
    expect(cleared.data.aaAdjustment).toBeUndefined();
    expect(cleared.data.categoryId).toBe('aa');

    const current = moved.data;
    await updateTransaction(db, current.id, normalizeInput({ occurredAt: current.occurredAt, kind: 'income', amount: '48.75',
      description: current.description, accountId: current.accountId, categoryId: 'other-income' }), current.version);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM aa_offsets').first<{ n: number }>())!.n).toBe(0);
    expect((await getSummary(db, '2026-12'))).toMatchObject({ expenseCents: 24500, incomeCents: 9750, aaOffsetCents: 0 });
  });

  it('支出删除后抵扣暂停、恢复后重新生效；待核对收款不能抵扣', async () => {
    const expense = await meal(), income = await withdrawal();
    await link(income, expense);
    const archived = await changeStatus(db, expense.id, expense.version, 'archive');
    expect((await getSummary(db, '2026-12'))).toMatchObject({ incomeCents: 16425, aaReceivedCents: 0 });
    const detail = await request<AaOffsetDetail>(`/transactions/${income.id}/aa`);
    expect(detail.data.offset).toMatchObject({ amountCents: 16425, active: false });
    await changeStatus(db, expense.id, archived.version, 'restore');
    expect((await getSummary(db, '2026-12'))).toMatchObject({ expenseCents: 3075, incomeCents: 0 });

    const pending = (await createTransaction(db, normalizeInput({ occurredAt: '2026-12-03T19:00:00+08:00', kind: 'income', amount: '10',
      description: '合成待核对', accountId: 'cmb-default', categoryId: null }), { scope: 'manual', source: 'manual', key: crypto.randomUUID(), needsReview: true })).transaction;
    expect((await link(pending, expense)).status).toBe(422);
  });

  it('事后匹配到的退款优先，超出的 AA 抵扣暂不生效，实际支出不会为负', async () => {
    const expense = await meal(), income = await withdrawal('150');
    await link(income, expense);
    await create({ kind: 'refund', amount: '100', description: '合成烧腊店退款', occurredAt: '2026-12-04T10:00:00+08:00' });
    const summary = await getSummary(db, '2026-12');
    expect(summary).toMatchObject({ expenseCents: 9500, matchedRefundCents: 10000, aaOffsetCents: 0, incomeCents: 15000 });
  });

  it('备份导出并恢复 AA 关联', async () => {
    const expense = await meal(), income = await withdrawal();
    await link(income, expense);
    const backup = (await request<CurrentBackup>('/backup')).data;
    expect(backup.aaOffsets).toEqual([expect.objectContaining({ incomeId: income.id, expenseId: expense.id, amountCents: 16425 })]);
    const fresh = new LocalDatabase(':memory:');
    try {
      await applyMigrations(fresh, resolve('migrations'));
      const previous = env; env = { DB: fresh, OWNER_ACCESS_KEY: accessKey };
      const login = await app.request(`${origin}/api/session`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessKey }) }, env);
      cookie = login.headers.get('Set-Cookie')!.split(';')[0];
      expect((await request('/backup/restore', 'POST', backup)).status).toBe(200);
      expect((await getSummary(fresh, '2026-12'))).toMatchObject({ expenseCents: 3075, incomeCents: 0 });
      env = previous;
    } finally { fresh.close(); }
  });
});
