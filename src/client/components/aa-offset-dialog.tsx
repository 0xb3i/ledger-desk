import { useMemo, useState, type FormEvent } from 'react';
import { Check, Search } from 'lucide-react';
import { toast } from 'sonner';
import type { AaOffsetDetail, Transaction } from '../../shared/contracts';
import { api, errorMessage } from '@/lib/api';
import { centsToDecimal, dateInShanghai, money } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group';
import { ErrorState } from './states';

const trimZeros = (cents: number) => centsToDecimal(cents).replace(/\.00$/, '');

/* AA 收款：选一笔支出，把这笔收款像退款一样抵扣进去 */
export function AaOffsetDialog({ income, detail, onClose, onSaved }: {
  income: Transaction; detail: AaOffsetDetail; onClose: () => void; onSaved: (updated: Transaction) => void;
}) {
  const current = detail.offset;
  const [expenseId, setExpenseId] = useState(current?.expense.id ?? '');
  const [amount, setAmount] = useState(current ? trimZeros(current.amountCents) : '');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const candidates = useMemo(() => {
    const words = query.trim().toLowerCase();
    return words ? detail.candidates.filter(({ expense }) => `${expense.description} ${expense.counterparty} ${expense.note}`.toLowerCase().includes(words)) : detail.candidates;
  }, [detail.candidates, query]);
  const selected = detail.candidates.find(item => item.expense.id === expenseId);
  const defaultCents = selected ? Math.min(income.amountCents, selected.remainingCents) : 0;

  function pick(id: string) {
    const item = detail.candidates.find(candidate => candidate.expense.id === id);
    setExpenseId(id); setError('');
    if (item) setAmount(trimZeros(Math.min(income.amountCents, item.remainingCents)));
  }
  const cents = /^\d+(\.\d{1,2})?$/.test(amount.trim()) ? Math.round(Number(amount.trim()) * 100) : NaN;
  const leftover = Number.isFinite(cents) ? income.amountCents - cents : 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!selected) return setError('请选择要抵扣的支出。');
    if (!Number.isFinite(cents) || cents <= 0) return setError('请输入大于 0 的抵扣金额，最多两位小数。');
    if (cents > income.amountCents) return setError(`抵扣金额不能超过这笔收款的 ¥${money(income.amountCents)}。`);
    if (cents > selected.remainingCents) return setError(`这笔支出最多还能抵扣 ¥${money(selected.remainingCents)}。`);
    setBusy(true); setError('');
    try {
      const updated = await api<Transaction>(`/transactions/${encodeURIComponent(income.id)}/aa`, {
        method: 'PUT', body: { expenseId: selected.expense.id, amount: amount.trim(), version: income.version },
      });
      toast.success(`已抵扣 ¥${money(cents)}，这笔支出实际花费 ¥${money(selected.remainingCents - cents)}`);
      onSaved(updated);
    } catch (cause) { setError(errorMessage(cause)); setBusy(false); }
  }

  return (
    <Dialog open onOpenChange={open => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>抵扣到哪笔支出</DialogTitle>
            <DialogDescription>AA 钱不算收入，会从所选支出里扣掉，和退款一样。</DialogDescription>
          </DialogHeader>
          <ErrorState message={error} />
          <div className="grid gap-2">
            <InputGroup>
              <InputGroupAddon><Search /></InputGroupAddon>
              <InputGroupInput aria-label="搜索支出" placeholder="搜索名称或备注" value={query} onChange={event => setQuery(event.target.value)} disabled={busy} />
            </InputGroup>
            <div role="listbox" aria-label="可抵扣的支出" className="-mx-1 max-h-72 overflow-y-auto px-1">
              {candidates.length ? candidates.map(({ expense, remainingCents }) => {
                const active = expense.id === expenseId, partial = remainingCents !== expense.amountCents;
                return (
                  <button key={expense.id} type="button" role="option" aria-selected={active} disabled={busy} onClick={() => pick(expense.id)}
                    className={cn('flex w-full items-center gap-3 rounded-md border border-transparent px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent/60',
                      active && 'border-border bg-accent/70')}>
                    <span className="w-11 shrink-0 text-xs text-muted-foreground tabular-nums">{dateInShanghai(expense.occurredAt).slice(5).replace('-', '/')}</span>
                    <span className="min-w-0 flex-1 truncate">{expense.description}</span>
                    <span className="shrink-0 text-right tabular-nums">
                      ¥{money(expense.amountCents)}
                      {partial && <span className="block text-xs text-muted-foreground">可抵 ¥{money(remainingCents)}</span>}
                    </span>
                    <Check aria-hidden className={cn('size-4 shrink-0 text-foreground', !active && 'invisible')} />
                  </button>
                );
              }) : <p className="px-2.5 py-6 text-center text-sm text-muted-foreground">{query ? '没有找到匹配的支出' : '这笔收款前 60 天内没有可抵扣的支出'}</p>}
            </div>
          </div>
          <Field>
            <FieldLabel htmlFor="aa-amount">抵扣金额</FieldLabel>
            <InputGroup>
              <InputGroupAddon><InputGroupText>¥</InputGroupText></InputGroupAddon>
              <InputGroupInput id="aa-amount" inputMode="decimal" autoComplete="off" className="tabular-nums" value={amount}
                placeholder={defaultCents ? trimZeros(defaultCents) : '先选择一笔支出'} onChange={event => setAmount(event.target.value)} maxLength={15} disabled={busy || !selected} />
            </InputGroup>
            {selected && Number.isFinite(cents) && cents > 0 && cents <= income.amountCents && (
              <span className="text-xs text-muted-foreground tabular-nums">
                实际支出 ¥{money(Math.max(0, selected.remainingCents - cents))}
                {leftover > 0 && <>，收款剩余 ¥{money(leftover)} 仍计入收入</>}
              </span>
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
            <Button type="submit" disabled={busy || !selected}>{busy && <Spinner />}确认抵扣</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

