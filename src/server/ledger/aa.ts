import { z } from 'zod';
import { AA_CATEGORY_ID, type AaOffsetDetail, type Transaction } from '../../shared/contracts';
import { ApiError, invalid } from '../errors';
import { parseAmount, textId, versionSchema } from './domain';
import { ledgerAdjustments, refundRowsSql } from './queries';
import { aaRowsSql, projectTransaction, type Adjustments } from './refunds';
import { getTransaction, type TransactionRow } from './repository';
import { loadTagOverrides } from './tags';

const DAY_MS = 86400000;
/** AA 钱通常在吃饭后几天内转回；也允许先收钱后付款的少数情况 */
const CANDIDATE_BEFORE_MS = 60 * DAY_MS, CANDIDATE_AFTER_MS = 7 * DAY_MS, CANDIDATE_LIMIT = 40;

export const aaOffsetSchema = z.object({
  expenseId: textId,
  amount: z.string().trim().max(20).nullable().optional(),
  version: versionSchema.shape.version,
});

const confirmed = (row: TransactionRow) => row.deleted_at === null && row.review_status === 'confirmed';
export const isInflow = (row: Pick<TransactionRow, 'kind' | 'transfer_direction'>) =>
  row.kind === 'income' || (row.kind === 'transfer' && row.transfer_direction === 'inflow');
export const isOutflow = (row: Pick<TransactionRow, 'kind' | 'transfer_direction'>) =>
  row.kind === 'expense' || (row.kind === 'transfer' && row.transfer_direction === 'outflow');

async function snapshot(db: D1Database, incomeId: string) {
  const [ledger, offsets, link] = await db.batch([
    db.prepare(refundRowsSql), db.prepare(aaRowsSql),
    db.prepare('SELECT expense_id,amount_cents FROM aa_offsets WHERE income_id=?').bind(incomeId),
  ]);
  return { adjustments: ledgerAdjustments(ledger, offsets), link: link.results[0] as { expense_id: string; amount_cents: number } | undefined };
}

/** 支出还能被这笔收款抵扣的金额：扣除退款和其他 AA 收款，不扣这笔收款自己已生效的部分 */
function remainingFor(expense: TransactionRow, incomeId: string, adjustments: Adjustments): number {
  const refunded = adjustments.refunds.get(expense.id)?.refundedCents ?? 0;
  const used = adjustments.aa.get(expense.id)?.offsetCents ?? 0;
  const own = adjustments.aa.get(incomeId)?.expenseId === expense.id ? adjustments.aa.get(incomeId)!.offsetCents : 0;
  return expense.amount_cents - refunded - used + own;
}

function requireIncome(row: TransactionRow): void {
  if (!isInflow(row)) invalid('只有收入或转入可以作为 AA 收款抵扣支出。');
  if (row.deleted_at !== null) invalid('这笔收款已删除，恢复后才能抵扣支出。');
  if (row.review_status !== 'confirmed') invalid('这笔收款待核对，确认入账后才能抵扣支出。');
}

export async function getAaOffset(db: D1Database, incomeId: string): Promise<AaOffsetDetail> {
  const income = await getTransaction(db, incomeId);
  if (!isInflow(income)) invalid('只有收入或转入可以作为 AA 收款抵扣支出。');
  const time = Date.parse(income.occurred_at);
  const [{ adjustments, link }, expenses, overrides] = await Promise.all([
    snapshot(db, incomeId),
    db.prepare(`SELECT * FROM transactions WHERE deleted_at IS NULL AND review_status='confirmed'
        AND (kind='expense' OR (kind='transfer' AND transfer_direction='outflow')) AND occurred_at >= ? AND occurred_at <= ? AND id != ?`)
      .bind(new Date(time - CANDIDATE_BEFORE_MS).toISOString(), new Date(time + CANDIDATE_AFTER_MS).toISOString(), incomeId).all<TransactionRow>(),
    loadTagOverrides(db),
  ]);
  const project = (row: TransactionRow): Transaction => {
    const transaction = projectTransaction(row, adjustments), tagOverride = overrides.get(row.id);
    return tagOverride ? { ...transaction, tagOverride } : transaction;
  };
  let offset: AaOffsetDetail['offset'] = null;
  if (link) {
    const expense = await getTransaction(db, link.expense_id);
    offset = { expense: project(expense), amountCents: link.amount_cents, active: adjustments.aa.get(incomeId)?.expenseId === expense.id };
  }
  const candidates = expenses.results
    .map(row => ({ row, remainingCents: remainingFor(row, incomeId, adjustments) }))
    .filter(({ row, remainingCents }) => remainingCents > 0 || row.id === link?.expense_id)
    // 已关联的排最前；其次是能完整抵下这笔收款的支出（AA 合计通常小于原支出），再按时间远近
    .sort((a, b) => Number(b.row.id === link?.expense_id) - Number(a.row.id === link?.expense_id) ||
      Number(b.remainingCents >= income.amount_cents) - Number(a.remainingCents >= income.amount_cents) ||
      Math.abs(Date.parse(a.row.occurred_at) - time) - Math.abs(Date.parse(b.row.occurred_at) - time) || (a.row.id < b.row.id ? -1 : 1))
    .slice(0, CANDIDATE_LIMIT)
    .map(({ row, remainingCents }) => ({ expense: project(row), remainingCents: Math.max(0, remainingCents) }));
  return { offset, candidates };
}

async function projected(db: D1Database, id: string): Promise<Transaction> {
  const { adjustments } = await snapshot(db, id);
  return projectTransaction(await getTransaction(db, id), adjustments);
}

/** 指定这笔收款抵扣哪笔支出；未填金额时抵扣「收款金额」与「支出剩余可抵扣金额」中较小的一个 */
export async function setAaOffset(db: D1Database, incomeId: string, input: z.infer<typeof aaOffsetSchema>): Promise<Transaction> {
  const income = await getTransaction(db, incomeId);
  requireIncome(income);
  if (income.version !== input.version) throw new ApiError(409, 'VERSION_CONFLICT', '账目已发生变化，请刷新后再操作');
  if (input.expenseId === incomeId) invalid('请选择一笔支出。');
  const expense = await db.prepare('SELECT * FROM transactions WHERE id=?').bind(input.expenseId).first<TransactionRow>();
  if (!expense || !confirmed(expense) || !isOutflow(expense)) invalid('请选择一笔已确认、未删除的支出。');
  const { adjustments } = await snapshot(db, incomeId);
  const remaining = remainingFor(expense, incomeId, adjustments);
  if (remaining <= 0) invalid('这笔支出已被退款或其他 AA 收款抵扣完，请换一笔支出。');
  const amountCents = input.amount ? parseAmount(input.amount) : Math.min(income.amount_cents, remaining);
  if (amountCents > income.amount_cents) invalid(`抵扣金额不能超过这笔收款的 ¥${(income.amount_cents / 100).toFixed(2)}。`);
  if (amountCents > remaining) invalid(`这笔支出最多还能抵扣 ¥${(remaining / 100).toFixed(2)}。`);
  const hasCategory = await db.prepare('SELECT 1 AS ok FROM categories WHERE id=?').bind(AA_CATEGORY_ID).first();
  const now = new Date().toISOString();
  // 关联与归类为「AA 钱」一起写入；版本号保证两者基于同一份收款。
  const [link, update] = await db.batch([
    db.prepare(`INSERT INTO aa_offsets(income_id,expense_id,amount_cents,created_at)
      SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM transactions WHERE id=?1 AND version=?5 AND deleted_at IS NULL)
      ON CONFLICT(income_id) DO UPDATE SET expense_id=excluded.expense_id,amount_cents=excluded.amount_cents,created_at=excluded.created_at
      RETURNING income_id`).bind(incomeId, expense.id, amountCents, now, input.version),
    hasCategory && income.category_id !== AA_CATEGORY_ID
      ? db.prepare(`UPDATE transactions SET category_id=?,category_source='manual',category_rule_id=NULL,category_rule_keyword=NULL,
          updated_at=?,version=version+1 WHERE id=? AND version=? AND deleted_at IS NULL RETURNING id`).bind(AA_CATEGORY_ID, now, incomeId, input.version)
      : db.prepare('UPDATE transactions SET updated_at=?,version=version+1 WHERE id=? AND version=? AND deleted_at IS NULL RETURNING id').bind(now, incomeId, input.version),
  ]);
  if (!link.results.length || !update.results.length) throw new ApiError(409, 'VERSION_CONFLICT', '账目已发生变化，请刷新后再操作');
  return projected(db, incomeId);
}

export async function clearAaOffset(db: D1Database, incomeId: string, version: number): Promise<Transaction> {
  const now = new Date().toISOString();
  const [, update] = await db.batch([
    db.prepare('DELETE FROM aa_offsets WHERE income_id=?1 AND EXISTS(SELECT 1 FROM transactions WHERE id=?1 AND version=?2)').bind(incomeId, version),
    db.prepare('UPDATE transactions SET updated_at=?,version=version+1 WHERE id=? AND version=? RETURNING id').bind(now, incomeId, version),
  ]);
  if (!update.results.length) {
    await getTransaction(db, incomeId);
    throw new ApiError(409, 'VERSION_CONFLICT', '账目已发生变化，请刷新后再操作');
  }
  return projected(db, incomeId);
}
