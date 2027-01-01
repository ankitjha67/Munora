// Changing the base currency. Every figure that is stored "in the base currency"
// (goal targets, what a property cost, the planning spend override) has to move with
// it, or a 50,000 dollar goal silently becomes a 50,000 rupee one.

import type { Store } from './types'
import { fxRate } from './fx'
import { roundMoney } from './money'

/** True when the store holds any amount that a base-currency change would have to convert or re-total. */
export function baseSwitchNeedsRate(s: Store): boolean {
  return (
    s.accounts.length > 0 ||
    (s.plans?.length ?? 0) > 0 ||
    s.properties.some((p) => p.purchasePrice !== undefined || p.lastRatePerArea !== undefined) ||
    s.settings.fireMonthlyExpenses !== undefined
  )
}

/**
 * Switch the base currency of the draft to `newBase`.
 *
 * Accounts keep their own denomination: one that used the old base implicitly is
 * stamped with it, so its balance converts instead of being re-read in the new base.
 * Amounts stored in the base currency are converted at the cached rate.
 *
 * Returns false and changes nothing when there is something to convert but no rate
 * links the two currencies. Converting at 1:1 would corrupt every such figure.
 */
export function switchBaseCurrency(d: Store, newBase: string): boolean {
  const oldBase = d.settings.currencyCode
  if (!newBase || newBase === oldBase) return true
  const rate = fxRate(oldBase, newBase, d.fx)
  if (rate === undefined && baseSwitchNeedsRate(d)) return false

  for (const a of d.accounts) {
    if (!a.currency) a.currency = oldBase
    if (a.currency === newBase) a.currency = undefined
  }

  if (rate !== undefined) {
    const move = (n: number | undefined) => (n === undefined ? undefined : roundMoney(n * rate))
    for (const p of d.plans ?? []) {
      p.targetAmount = roundMoney(p.targetAmount * rate)
      p.monthlyContribution = move(p.monthlyContribution)
      for (const f of p.funds) f.invested = roundMoney(f.invested * rate)
    }
    for (const p of d.properties) {
      p.purchasePrice = move(p.purchasePrice)
      p.lastRatePerArea = move(p.lastRatePerArea)
    }
    d.settings.fireMonthlyExpenses = move(d.settings.fireMonthlyExpenses)
  }

  d.settings.currencyCode = newBase
  d.settings.locale = undefined
  return true
}
