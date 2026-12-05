-- AA 收款：朋友 AA 转回来的钱不算收入，由用户手动指定抵扣哪一笔支出。
-- 一笔收款只抵扣一笔支出（可只抵扣其中一部分），一笔支出可被多笔 AA 收款抵扣；
-- 与退款一样只在读取时投影，不改动两笔原始账目。
CREATE TABLE aa_offsets (
  income_id TEXT PRIMARY KEY NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  expense_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK(typeof(amount_cents)='integer' AND amount_cents BETWEEN 1 AND 999999999999),
  created_at TEXT NOT NULL,
  CHECK(income_id != expense_id)
);
CREATE INDEX aa_offsets_expense ON aa_offsets(expense_id);

-- 内置收入类目「AA 钱」；用户已有同名类目时保留用户的，不再新建。
INSERT OR IGNORE INTO categories(id,name,kind,icon,color,name_key,version)
VALUES('aa','AA 钱','income','wallet','sand','aa 钱',1);
