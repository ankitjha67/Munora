// Fetches the price histories that recurring investments need. The arithmetic and the
// bookkeeping are in recurring.ts; this file only talks to the feeds.

import type { PricedKind, RecurringInvestment, Store } from './types'
import type { PricePoint } from './quotes'
import { fetchDailyHistory } from './quotes'
import { pendingDates, plansDue } from './recurring'
import { mapLimit } from './net'
import { todayISO } from './dates'

/** Daily prices for what a plan buys, from `fromISO` on, oldest first. A fixed contribution has none. */
export async function planHistory(plan: Pick<RecurringInvestment, 'kind' | 'symbol'>, fromISO: string): Promise<PricePoint[]> {
  if (plan.kind === 'cash' || !plan.symbol) return []
  return fetchDailyHistory({ kind: plan.kind, symbol: plan.symbol }, fromISO)
}

export interface DueHistories {
  /** Price history per plan id, for the plans whose prices arrived. */
  histories: Map<string, PricePoint[]>
  /** Why a plan's prices could not be fetched, per plan id. */
  errors: Map<string, string>
}

/**
 * Fetch what is needed to settle every plan with an instalment due. Plans that buy the
 * same instrument share one request, which reaches back to the oldest date any of them
 * still owes.
 */
export async function fetchDueHistories(s: Store, today: string = todayISO()): Promise<DueHistories> {
  const out: DueHistories = { histories: new Map(), errors: new Map() }
  const groups = new Map<string, { kind: PricedKind; symbol: string; from: string; ids: string[] }>()
  for (const plan of plansDue(s, today)) {
    if (plan.kind === 'cash' || !plan.symbol) continue
    const first = pendingDates(plan, today)[0]
    const key = `${plan.kind}:${plan.symbol}`
    const group = groups.get(key)
    if (group) {
      group.ids.push(plan.id)
      if (first < group.from) group.from = first
    } else groups.set(key, { kind: plan.kind, symbol: plan.symbol, from: first, ids: [plan.id] })
  }
  await mapLimit([...groups.values()], 3, async (group) => {
    try {
      const points = await fetchDailyHistory({ kind: group.kind, symbol: group.symbol }, group.from)
      for (const id of group.ids) out.histories.set(id, points)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      for (const id of group.ids) out.errors.set(id, message)
    }
  })
  return out
}

/** Changes whenever a different set of instalments is due, so one failed attempt is not repeated needlessly. */
export function dueSignature(s: Store, today: string = todayISO()): string {
  return plansDue(s, today)
    .map((p) => `${p.id}:${pendingDates(p, today).join(',')}`)
    .join('|')
}
