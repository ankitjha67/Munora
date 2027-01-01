// Month-end balance points for valued accounts (investments, property, loans).
// Every writer goes through here so the history stays sorted and de-duplicated.

import type { Account, BalancePoint } from './types'

const byMonth = (a: BalancePoint, b: BalancePoint) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0)

/** A copy of the history, oldest first, with one point per month (the last one wins). */
export function normalizeHistory(points: readonly BalancePoint[]): BalancePoint[] {
  const seen = new Map<string, BalancePoint>()
  for (const p of points) {
    if (!p || typeof p.month !== 'string' || !/^\d{4}-\d{2}$/.test(p.month) || !Number.isFinite(p.balance)) continue
    seen.set(p.month, { month: p.month, balance: p.balance })
  }
  return [...seen.values()].sort(byMonth)
}

/**
 * Record `balance` as the account's value at the end of `month`, replacing any point
 * already there. Returns true when the stored history changed.
 */
export function upsertBalancePoint(account: Account, month: string, balance: number): boolean {
  if (!Number.isFinite(balance)) return false
  const list = account.balanceHistory ?? (account.balanceHistory = [])
  const existing = list.find((p) => p.month === month)
  if (existing) {
    if (existing.balance === balance) return false
    existing.balance = balance
    return true
  }
  list.push({ month, balance })
  list.sort(byMonth)
  return true
}
