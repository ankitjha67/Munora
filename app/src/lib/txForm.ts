// What the transaction editor checks before it saves. Kept out of the component so the
// rules can be tested: amounts are typed as text, and text has many ways to be wrong.

import type { Account, Split } from './types'
import { isValidISODate } from './dates'
import { roundMoney } from './money'

/** A split as it is being typed. The amount stays text until it is saved. */
export interface SplitDraft {
  id: string
  amount: string
  categoryId?: string
  notes?: string
}

/** The number a field holds, or null while it is empty or not a number yet. */
export function parseAmount(text: string): number | null {
  const t = text.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

/**
 * Stored splits as the editor shows them. Stored amounts carry the transaction's sign;
 * the editor works in its direction, so a part of a purchase reads 40 and not -40.
 * `sign` is -1 for money out and 1 for money in.
 */
export function splitDrafts(splits: Split[] | undefined, sign: 1 | -1 = 1): SplitDraft[] {
  return (splits ?? []).map((s) => ({ id: s.id, amount: String(roundMoney(s.amount * sign)), categoryId: s.categoryId, notes: s.notes }))
}

export interface SplitCheck {
  splits: Split[]
  /** Sum of the parts that are numbers so far. */
  sum: number
  /** What is left to hand out before the parts add up to the whole. */
  remaining: number
  problem: string | null
}

/**
 * Check the typed splits against the amount they share out, both in the transaction's
 * direction (see `splitDrafts`). They must each be a non-zero amount and add up to the
 * transaction to the cent, because reports count the splits instead of the parent: a
 * gap would be money that appears in the account and in no category. The caller puts
 * the sign back on the returned amounts.
 */
export function checkSplits(drafts: SplitDraft[], total: number | null): SplitCheck {
  const parts = drafts.map((d) => parseAmount(d.amount))
  const sum = roundMoney(parts.reduce<number>((a, n) => a + (n ?? 0), 0))
  const remaining = total === null ? 0 : roundMoney(total - sum)
  const splits: Split[] = drafts.map((d, i) => ({
    id: d.id,
    amount: roundMoney(parts[i] ?? 0),
    ...(d.categoryId ? { categoryId: d.categoryId } : {}),
    ...(d.notes ? { notes: d.notes } : {}),
  }))
  let problem: string | null = null
  if (drafts.length > 0) {
    if (parts.some((n) => n === null)) problem = 'Give every split an amount.'
    else if (splits.some((s) => s.amount === 0)) problem = 'A split cannot be zero. Remove it or give it an amount.'
    else if (total !== null && Math.abs(remaining) >= 0.005) problem = 'Splits must add up to the transaction amount.'
  }
  return { splits, sum, remaining, problem }
}

/**
 * Why a date cannot be saved, or null. Dates are compared as text everywhere, so a
 * five-digit year or a half-typed date would sort and filter wrongly for good.
 */
export function dateProblem(date: string): string | null {
  if (date === '') return 'Choose a date.'
  if (!isValidISODate(date)) return 'That is not a date the app can use. Check the year.'
  return null
}

/**
 * The account a new transaction starts on: the first one that is shown and whose
 * balance follows its transactions. Accounts kept by entered balances come last,
 * because a transaction added there would not move the balance.
 */
export function defaultAccountId(accounts: Account[]): string {
  const shown = accounts.filter((a) => !a.hidden)
  const ledger = shown.find((a) => !a.balanceHistory?.length)
  return (ledger ?? shown[0] ?? accounts[0])?.id ?? ''
}
