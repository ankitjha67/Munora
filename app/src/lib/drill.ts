// Drill-downs: the transactions behind a chart node, a bar or a report row.
//
// One place decides which flows a click means and what they add up to, so the list a
// page opens and the figure in its header always describe the same money. Totals are
// in the base currency and count only the matching part of a split transaction.

import type { Store, Transaction } from './types'
import type { DateRange } from './dates'
import type { BreakdownMode, Flow, SankeyNode } from './selectors'
import { flowKind, flowsInRange, groupOfCategory, spendingKey } from './selectors'

/** What a click asks to see. `id` is the key of the row that was clicked. */
export type Drill =
  | { kind: 'incomeCat'; id: string; title: string }
  | { kind: 'group'; id: string; title: string }
  | { kind: 'cat'; id: string; title: string }
  | { kind: 'merchant'; id: string; title: string; side: 'income' | 'expense' }

export interface DrillResult {
  /** Newest first, each transaction once even when several of its splits match. */
  txs: Transaction[]
  /** Signed sum of the matching flows in the base currency: spending is negative. */
  total: number
}

/** The row keys the breakdown selectors use for money with no category. */
const NO_CATEGORY = 'uncat'
const NO_INCOME_CATEGORY = 'uncat_inc'

function drillMatches(s: Store, f: Flow, d: Drill): boolean {
  const kind = flowKind(s, f)
  switch (d.kind) {
    case 'incomeCat':
      return kind === 'income' && (d.id === NO_INCOME_CATEGORY ? !f.categoryId : f.categoryId === d.id)
    case 'group': {
      if (kind !== 'expense') return false
      const g = groupOfCategory(s, f.categoryId)
      return d.id === NO_CATEGORY ? !g : g?.id === d.id
    }
    case 'cat':
      return kind === 'expense' && (d.id === NO_CATEGORY ? !f.categoryId : f.categoryId === d.id)
    case 'merchant':
      return kind === d.side && f.merchant === d.id
  }
}

function collect(flows: Flow[]): DrillResult {
  const seen = new Map<string, Transaction>()
  let total = 0
  for (const f of flows) {
    total += f.base
    seen.set(f.tx.id, f.tx)
  }
  const txs = [...seen.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? 1 : -1))
  return { txs, total }
}

export function drillDown(s: Store, r: DateRange, d: Drill): DrillResult {
  return collect(flowsInRange(s, r).filter((f) => drillMatches(s, f, d)))
}

/**
 * Spending in one month of the range, optionally narrowed to chosen breakdown rows.
 * An empty `keys` set means every row.
 */
export function monthSpending(s: Store, r: DateRange, month: string, mode: BreakdownMode, keys: ReadonlySet<string>): DrillResult {
  return collect(
    flowsInRange(s, r).filter(
      (f) => f.date.startsWith(month) && flowKind(s, f) === 'expense' && (keys.size === 0 || keys.has(spendingKey(s, f, mode))),
    ),
  )
}

/** The drill-down a Sankey node opens; null for the hub and for savings. */
export function sankeyDrill(node: Pick<SankeyNode, 'name' | 'ref'>, grouping: 'groups' | 'categories'): Drill | null {
  if (!node.ref) return null
  if (node.ref.kind === 'income') return { kind: 'incomeCat', id: node.ref.key, title: node.name }
  return { kind: grouping === 'groups' ? 'group' : 'cat', id: node.ref.key, title: node.name }
}
