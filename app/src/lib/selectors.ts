// Pure derived math: (store, range) → view models. Pages never aggregate inline.
// Results are memoized per store object identity (mutations replace the object).

import type { Account, BalancePoint, CategoryGroup, Profile, Property, Store, Transaction } from './types'
import { DEFAULT_PROFILE_ID } from './types'
import type { DateRange } from './dates'
import { completeMonths, monthEndISO, monthKey, monthStartISO, rangeMonths, addMonths } from './dates'
import { ACCOUNT_TYPE_LABEL, LIABILITY_TYPES, PALETTE, UNCATEGORIZED_COLOR } from './constants'
import { fxConvert, hasRate } from './fx'

/** Asset groups on the balance sheet, largest kinds of holding first. */
const ASSET_ORDER = ['real_estate', 'retirement', 'investment', 'checking', 'savings', 'cash'] as const

// ---------- memo ----------
const caches = new WeakMap<Store, Map<string, unknown>>()
function memo<T>(store: Store, key: string, fn: () => T): T {
  let m = caches.get(store)
  if (!m) {
    m = new Map()
    caches.set(store, m)
  }
  if (!m.has(key)) m.set(key, fn())
  return m.get(key) as T
}
const rk = (r: DateRange) => `${r.start}_${r.end}`

// ---------- lookups ----------
export const accountById = (s: Store) => memo(s, 'accById', () => new Map(s.accounts.map((a) => [a.id, a])))
export const categoryById = (s: Store) => memo(s, 'catById', () => new Map(s.categories.map((c) => [c.id, c])))
export const groupById = (s: Store) => memo(s, 'grpById', () => new Map(s.categoryGroups.map((g) => [g.id, g])))

export function groupOfCategory(s: Store, categoryId?: string): CategoryGroup | undefined {
  if (!categoryId) return undefined
  const c = categoryById(s).get(categoryId)
  return c ? groupById(s).get(c.groupId) : undefined
}

export function categoryColor(s: Store, categoryId?: string): string {
  return groupOfCategory(s, categoryId)?.color ?? UNCATEGORIZED_COLOR
}

export function merchantColor(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0
  return PALETTE[Math.abs(h) % PALETTE.length]
}

// ---------- currency conversion ----------
export function accountCurrency(s: Store, accountId: string): string {
  return accountById(s).get(accountId)?.currency || s.settings.currencyCode
}

/** True when any visible account, or any holding, is denominated in a non-base currency. */
export function multiCurrencyInUse(s: Store): boolean {
  return memo(s, 'multiCur', () => {
    const base = s.settings.currencyCode
    return s.accounts.some((a) => !a.hidden && a.currency && a.currency !== base) || (s.holdings ?? []).some((h) => h.currency !== base)
  })
}

/**
 * True when exchange rates are needed at all. Besides accounts and holdings, a recurring
 * investment in another currency counts: its monthly amount is totalled in the base one.
 */
export function fxInUse(s: Store): boolean {
  return multiCurrencyInUse(s) || (s.recurring ?? []).some((p) => p.currency !== s.settings.currencyCode)
}

/**
 * Currencies in use that no exchange rate is known for, sorted. An amount in one of them
 * goes into every total one for one, which is wrong by the size of the rate, so the app
 * names them wherever the person is. Without a rate for the base currency nothing
 * converts, and every other currency in use is listed.
 */
export function currenciesWithoutRate(s: Store): string[] {
  return memo(s, 'noRate', () => {
    const base = s.settings.currencyCode
    const used = new Set<string>()
    for (const a of s.accounts) if (!a.hidden && a.currency && a.currency !== base) used.add(a.currency)
    for (const h of s.holdings ?? []) if (h.currency !== base) used.add(h.currency)
    for (const p of s.recurring ?? []) if (p.currency !== base) used.add(p.currency)
    const list = [...used].sort()
    return hasRate(base, s.fx) ? list.filter((c) => !hasRate(c, s.fx)) : list
  })
}

/** Convert an amount from an account's currency into the base (display) currency. */
export function toBase(s: Store, accountId: string, amount: number): number {
  const from = accountCurrency(s, accountId)
  const to = s.settings.currencyCode
  if (from === to) return amount
  return fxConvert(amount, from, to, s.fx)
}

/** Convert an account balance (native) to base currency. */
export function balanceToBase(s: Store, account: Account, balance: number): number {
  const from = account.currency || s.settings.currencyCode
  if (from === s.settings.currencyCode) return balance
  return fxConvert(balance, from, s.settings.currencyCode, s.fx)
}

// ---------- flows (splits expanded) ----------
export interface Flow {
  tx: Transaction
  date: string
  merchant: string
  /** Native amount in the account's own currency. */
  amount: number
  /** Amount converted to the base currency, ALL aggregation uses this. */
  base: number
  categoryId?: string
}

/** Analytics universe: not hidden, not transfer, account not hidden. */
export function analyticsTx(s: Store): Transaction[] {
  return memo(s, 'analyticsTx', () => {
    const accs = accountById(s)
    return s.transactions.filter((t) => !t.hidden && !t.transfer && !accs.get(t.accountId)?.hidden)
  })
}

export function flowsInRange(s: Store, r: DateRange): Flow[] {
  return memo(s, `flows_${rk(r)}`, () => {
    const out: Flow[] = []
    for (const t of analyticsTx(s)) {
      if (t.date < r.start || t.date > r.end) continue
      if (t.splits && t.splits.length > 0) {
        for (const sp of t.splits)
          out.push({ tx: t, date: t.date, merchant: t.merchant, amount: sp.amount, base: toBase(s, t.accountId, sp.amount), categoryId: sp.categoryId })
      } else {
        out.push({ tx: t, date: t.date, merchant: t.merchant, amount: t.amount, base: toBase(s, t.accountId, t.amount), categoryId: t.categoryId })
      }
    }
    return out
  })
}

/** income if category group kind=income; uncategorized falls back to amount sign. */
export function flowKind(s: Store, f: Flow): 'income' | 'expense' {
  const g = groupOfCategory(s, f.categoryId)
  if (g) return g.kind
  return f.amount >= 0 ? 'income' : 'expense'
}

// ---------- totals ----------
export interface Totals {
  income: number
  expense: number // positive
  net: number
}

export function totals(s: Store, r: DateRange): Totals {
  return memo(s, `totals_${rk(r)}`, () => {
    let income = 0
    let expense = 0
    for (const f of flowsInRange(s, r)) {
      if (flowKind(s, f) === 'income') income += f.base
      else expense -= f.base
    }
    return { income, expense, net: income - expense }
  })
}

// ---------- where the data begins ----------
/** Dates before this are data-entry mistakes (a two-digit year), not history. */
const EARLIEST_SANE_DATE = '1900-01-01'

function txStarts(s: Store): Map<string, string> {
  return memo(s, 'txStarts', () => {
    const out = new Map<string, string>()
    for (const t of s.transactions) {
      if (t.date < EARLIEST_SANE_DATE) continue
      const cur = out.get(t.accountId)
      if (cur === undefined || t.date < cur) out.set(t.accountId, t.date)
    }
    return out
  })
}

/** Date of the first income or spending record, for "per month" and "per year" figures. */
export function dataStart(s: Store): string | undefined {
  return memo(s, 'dataStart', () => {
    let min: string | undefined
    for (const t of analyticsTx(s)) if (t.date >= EARLIEST_SANE_DATE && (min === undefined || t.date < min)) min = t.date
    return min
  })
}

/**
 * The first date an account has anything to show. Usually its opening date, but
 * earlier when transactions or valuations were back-filled before it.
 */
export function accountStart(s: Store, a: Account): string {
  let start = a.openingDate
  if (a.balanceHistory && a.balanceHistory.length > 0) {
    for (const p of a.balanceHistory) {
      const first = monthStartISO(p.month)
      if (first < start) start = first
    }
    return start
  }
  const firstTx = txStarts(s).get(a.id)
  return firstTx !== undefined && firstTx < start ? firstTx : start
}

/** Earliest date anything is recorded at all. Bounds the "All time" range. */
export function historyStart(s: Store): string | undefined {
  return memo(s, 'historyStart', () => {
    let min: string | undefined
    for (const a of s.accounts) {
      if (a.hidden) continue
      const start = accountStart(s, a)
      if (start >= EARLIEST_SANE_DATE && (min === undefined || start < min)) min = start
    }
    for (const first of txStarts(s).values()) if (min === undefined || first < min) min = first
    return min
  })
}

// ---------- ranked breakdowns ----------
export type BreakdownMode = 'groups' | 'categories' | 'merchants'

export interface RankRow {
  key: string
  name: string
  sub?: string
  color: string
  amount: number // positive
  share: number // 0..1 of side total
  count: number
}

/**
 * Sort rows largest first and set each one's share. A row can net negative (refunds
 * larger than the spending in a category this period); it stays in the list so the
 * rows still add up to the total, but shares are taken over the positive rows only,
 * which keeps every share between 0 and 1.
 */
function rank(rows: Map<string, RankRow>): RankRow[] {
  const list = [...rows.values()].filter((r) => Math.abs(r.amount) >= 0.005)
  const total = list.reduce((a, b) => a + Math.max(0, b.amount), 0)
  for (const r of list) r.share = total > 0 && r.amount > 0 ? r.amount / total : 0
  return list.sort((a, b) => b.amount - a.amount)
}

export function spendingRows(s: Store, r: DateRange, mode: BreakdownMode): RankRow[] {
  return memo(s, `spend_${mode}_${rk(r)}`, () => {
    const rows = new Map<string, RankRow>()
    const cats = categoryById(s)
    for (const f of flowsInRange(s, r)) {
      if (flowKind(s, f) !== 'expense') continue
      const amt = -f.base
      let key: string, name: string, sub: string | undefined, color: string
      if (mode === 'merchants') {
        key = f.merchant
        name = f.merchant
        sub = undefined
        color = merchantColor(f.merchant)
      } else {
        const g = groupOfCategory(s, f.categoryId)
        if (mode === 'groups') {
          key = g?.id ?? 'uncat'
          name = g?.name ?? 'Uncategorized'
          color = g?.color ?? UNCATEGORIZED_COLOR
        } else {
          key = f.categoryId ?? 'uncat'
          name = f.categoryId ? (cats.get(f.categoryId)?.name ?? 'Unknown') : 'Uncategorized'
          sub = g?.name
          color = g?.color ?? UNCATEGORIZED_COLOR
        }
      }
      const row = rows.get(key) ?? { key, name, sub, color, amount: 0, share: 0, count: 0 }
      row.amount += amt
      row.count++
      rows.set(key, row)
    }
    return rank(rows)
  })
}

export function incomeRows(s: Store, r: DateRange, mode: 'categories' | 'merchants'): RankRow[] {
  return memo(s, `income_${mode}_${rk(r)}`, () => {
    const rows = new Map<string, RankRow>()
    const cats = categoryById(s)
    for (const f of flowsInRange(s, r)) {
      if (flowKind(s, f) !== 'income') continue
      let key: string, name: string, color: string
      if (mode === 'merchants') {
        key = f.merchant
        name = f.merchant
        color = merchantColor(f.merchant)
      } else {
        key = f.categoryId ?? 'uncat_inc'
        name = f.categoryId ? (cats.get(f.categoryId)?.name ?? 'Unknown') : 'Uncategorized income'
        color = '#2F9E44'
      }
      const row = rows.get(key) ?? { key, name, color, amount: 0, share: 0, count: 0 }
      row.amount += f.base
      row.count++
      rows.set(key, row)
    }
    return rank(rows)
  })
}

// ---------- monthly series ----------
export interface MonthCashflow {
  month: string
  income: number
  expense: number
  net: number
}

export function monthlyCashflow(s: Store, r: DateRange): MonthCashflow[] {
  return memo(s, `mcf_${rk(r)}`, () => {
    const byMonth = new Map<string, MonthCashflow>()
    for (const m of rangeMonths(r)) byMonth.set(m, { month: m, income: 0, expense: 0, net: 0 })
    for (const f of flowsInRange(s, r)) {
      const row = byMonth.get(monthKey(f.date))
      if (!row) continue
      if (flowKind(s, f) === 'income') row.income += f.base
      else row.expense -= f.base
    }
    for (const row of byMonth.values()) row.net = row.income - row.expense
    return [...byMonth.values()]
  })
}

/** The row a spending flow is filed under in each breakdown, as `spendingRows` keys it. */
export function spendingKey(s: Store, f: Flow, mode: BreakdownMode): string {
  if (mode === 'merchants') return f.merchant
  if (mode === 'groups') return groupOfCategory(s, f.categoryId)?.id ?? 'uncat'
  return f.categoryId ?? 'uncat'
}

/** Monthly spending for specific breakdown keys (trend overlays). */
export function monthlySpendingByKey(s: Store, r: DateRange, mode: BreakdownMode, keys: string[]): Record<string, number>[] {
  const months = rangeMonths(r)
  const idx = new Map(months.map((m, i) => [m, i]))
  const rows: Record<string, number>[] = months.map((m) => ({ __month: idx.get(m)! }))
  for (const f of flowsInRange(s, r)) {
    if (flowKind(s, f) !== 'expense') continue
    const i = idx.get(monthKey(f.date))
    if (i === undefined) continue
    const key = spendingKey(s, f, mode)
    if (!keys.includes(key)) continue
    rows[i][key] = (rows[i][key] ?? 0) + -f.base
  }
  return rows
}

// ---------- Sankey ----------
export interface SankeyNode {
  id: string
  name: string
  amount: number
  color: string
  side: 'source' | 'hub' | 'target'
  /**
   * The income category or spending row the node stands for, so a click can open its
   * transactions. Unset on the hub and on savings, which have none of their own.
   */
  ref?: { kind: 'income' | 'expense'; key: string }
}
export interface SankeyLink {
  source: string
  target: string
  value: number
}

export function sankeyData(s: Store, r: DateRange, grouping: 'groups' | 'categories') {
  return memo(s, `sankey_${grouping}_${rk(r)}`, () => {
    const inc = incomeRows(s, r, 'categories')
    const exp = spendingRows(s, r, grouping === 'groups' ? 'groups' : 'categories')
    const nodes: SankeyNode[] = []
    const links: SankeyLink[] = []
    const greens = ['#2F9E44', '#37B24D', '#40C057', '#51CF66', '#69DB7C']

    // A flow diagram cannot draw a negative band. A spending group whose refunds
    // exceed its spending is money coming in, and an income category that nets
    // negative (a clawback) is money going out, so each is drawn on the side it
    // actually sits on. Money in still equals money out plus savings.
    const income = (key: string) => ({ kind: 'income' as const, key })
    const expense = (key: string) => ({ kind: 'expense' as const, key })
    const sources = [
      ...inc.filter((row) => row.amount > 0).map((row) => ({ id: `src_${row.key}`, name: row.name, amount: row.amount, ref: income(row.key) })),
      ...exp.filter((row) => row.amount < 0).map((row) => ({ id: `src_refund_${row.key}`, name: `${row.name} (net refund)`, amount: -row.amount, ref: expense(row.key) })),
    ]
    const targets = [
      ...exp.filter((row) => row.amount > 0).map((row) => ({ id: `dst_${row.key}`, name: row.name, amount: row.amount, color: row.color, ref: expense(row.key) })),
      ...inc
        .filter((row) => row.amount < 0)
        .map((row) => ({ id: `dst_reversal_${row.key}`, name: `${row.name} (reversed)`, amount: -row.amount, color: UNCATEGORIZED_COLOR, ref: income(row.key) })),
    ]
    const moneyIn = sources.reduce((a, b) => a + b.amount, 0)
    const saved = moneyIn - targets.reduce((a, b) => a + b.amount, 0)

    sources.forEach((row, i) => {
      nodes.push({ id: row.id, name: row.name, amount: row.amount, color: greens[i % greens.length], side: 'source', ref: row.ref })
      links.push({ source: row.id, target: 'hub', value: row.amount })
    })
    nodes.push({ id: 'hub', name: 'Income', amount: moneyIn, color: '#2F9E44', side: 'hub' })
    if (saved > 0.005) {
      nodes.push({ id: 'savings', name: 'Savings', amount: saved, color: '#0CA678', side: 'target' })
      links.push({ source: 'hub', target: 'savings', value: saved })
    }
    for (const row of targets) {
      nodes.push({ id: row.id, name: row.name, amount: row.amount, color: row.color, side: 'target', ref: row.ref })
      links.push({ source: 'hub', target: row.id, value: row.amount })
    }
    return { nodes, links, income: moneyIn }
  })
}

// ---------- P&L ----------
export interface PLRow {
  key: string
  name: string
  color: string
  amount: number
  shareOfIncome: number
  children?: PLRow[]
}

export function profitLoss(s: Store, r: DateRange): { income: PLRow; expenses: PLRow; savings: PLRow } {
  return memo(s, `pl_${rk(r)}`, () => {
    const t = totals(s, r)
    const shareOf = (x: number) => (t.income > 0 ? x / t.income : 0)
    const incomeChildren: PLRow[] = incomeRows(s, r, 'categories').map((row) => ({
      key: row.key,
      name: row.name,
      color: row.color,
      amount: row.amount,
      shareOfIncome: shareOf(row.amount),
    }))
    const groups = spendingRows(s, r, 'groups')
    const catRows = spendingRows(s, r, 'categories')
    const expenseChildren: PLRow[] = groups.map((g) => ({
      key: g.key,
      name: g.name,
      color: g.color,
      amount: g.amount,
      shareOfIncome: shareOf(g.amount),
      children: catRows
        .filter((c) => (groupOfCategory(s, c.key !== 'uncat' ? c.key : undefined)?.id ?? 'uncat') === g.key)
        .map((c) => ({ key: c.key, name: c.name, color: c.color, amount: c.amount, shareOfIncome: shareOf(c.amount) })),
    }))
    return {
      income: { key: 'income', name: 'Income', color: '#2F9E44', amount: t.income, shareOfIncome: 1, children: incomeChildren },
      expenses: { key: 'expenses', name: 'Expenses', color: '#E8590C', amount: t.expense, shareOfIncome: shareOf(t.expense), children: expenseChildren },
      savings: { key: 'savings', name: 'Savings', color: '#0CA678', amount: t.net, shareOfIncome: shareOf(t.net) },
    }
  })
}

// ---------- balances & net worth ----------
//
// A transactional account's opening balance is its balance at the START of its opening
// date. Transactions on or after that date add to it; transactions before it are
// history, so the balance on an earlier date is worked backwards from the opening
// balance. This is what makes the common onboarding path come out right: add an
// account today with today's balance, then import last quarter's statement. The
// imported rows explain how the balance got there instead of being counted twice.

/** The latest balance point at or before `month`, whatever order the points are stored in. */
function pointAtOrBefore(history: readonly BalancePoint[], month: string): BalancePoint | undefined {
  let best: BalancePoint | undefined
  for (const p of history) if (p.month <= month && (best === undefined || p.month >= best.month)) best = p
  return best
}

const isValued = (a: Account) => !!a.balanceHistory && a.balanceHistory.length > 0

export function accountBalanceOn(s: Store, acc: Account, dateISO: string): number {
  if (isValued(acc)) return pointAtOrBefore(acc.balanceHistory!, monthKey(dateISO))?.balance ?? acc.openingBalance
  let bal = acc.openingBalance
  for (const t of s.transactions) {
    if (t.accountId !== acc.id) continue
    if (t.date >= acc.openingDate) {
      if (t.date <= dateISO) bal += t.amount
    } else if (t.date > dateISO) bal -= t.amount
  }
  return bal
}

export function balancesOn(s: Store, dateISO: string): Map<string, number> {
  return memo(s, `bal_${dateISO}`, () => {
    const out = new Map<string, number>()
    // one pass for transactional accounts
    const opening = new Map<string, string>()
    for (const a of s.accounts) {
      if (isValued(a)) continue
      out.set(a.id, a.openingBalance)
      opening.set(a.id, a.openingDate)
    }
    for (const t of s.transactions) {
      const opened = opening.get(t.accountId)
      if (opened === undefined) continue
      if (t.date >= opened) {
        if (t.date <= dateISO) out.set(t.accountId, out.get(t.accountId)! + t.amount)
      } else if (t.date > dateISO) out.set(t.accountId, out.get(t.accountId)! - t.amount)
    }
    for (const a of s.accounts) if (isValued(a)) out.set(a.id, accountBalanceOn(s, a, dateISO))
    return out
  })
}

/** Whether an account is part of the picture on `dateISO`: visible, and already started. */
function countsOn(s: Store, a: Account, dateISO: string): boolean {
  return !a.hidden && accountStart(s, a) <= dateISO
}

export interface NetWorthPoint {
  month: string
  value: number
  byType: Record<string, number>
}

export function netWorthSeries(s: Store, r: DateRange, scope?: { type?: string; accountId?: string }): NetWorthPoint[] {
  return memo(s, `nw_${rk(r)}_${scope?.type ?? ''}_${scope?.accountId ?? ''}`, () => {
    const months = rangeMonths(r)
    return months.map((m) => {
      const date = monthEndISO(m)
      const bals = balancesOn(s, date)
      let value = 0
      const byType: Record<string, number> = {}
      for (const a of s.accounts) {
        if (!countsOn(s, a, date)) continue
        if (scope?.type && a.type !== scope.type) continue
        if (scope?.accountId && a.id !== scope.accountId) continue
        const b = balanceToBase(s, a, bals.get(a.id) ?? 0)
        value += b
        byType[a.type] = (byType[a.type] ?? 0) + b
      }
      return { month: m, value, byType }
    })
  })
}

export interface TypeGroupRow {
  type: string
  label: string
  /** Base-currency total. */
  total: number
  /** balance = native (account currency); balanceBase = converted. */
  accounts: { account: Account; balance: number; balanceBase: number }[]
}

export function assetsLiabilities(s: Store, dateISO: string): { assets: number; liabilities: number; assetGroups: TypeGroupRow[]; liabilityGroups: TypeGroupRow[] } {
  return memo(s, `al_${dateISO}`, () => {
    const bals = balancesOn(s, dateISO)
    const rows = new Map<string, TypeGroupRow>()
    // What is owned and what is owed go by the sign of each balance, the same rule the
    // per-person split uses: an overdrawn current account is a debt, and an overpaid
    // card is not a negative one. The groups below still list accounts by their type.
    let assets = 0
    let liabilities = 0
    for (const a of s.accounts) {
      if (!countsOn(s, a, dateISO)) continue
      const row = rows.get(a.type) ?? { type: a.type, label: ACCOUNT_TYPE_LABEL[a.type] ?? a.type, total: 0, accounts: [] }
      const b = bals.get(a.id) ?? 0
      const bb = balanceToBase(s, a, b)
      row.total += bb
      row.accounts.push({ account: a, balance: b, balanceBase: bb })
      rows.set(a.type, row)
      if (bb >= 0) assets += bb
      else liabilities += -bb
    }
    const assetGroups: TypeGroupRow[] = []
    const liabilityGroups: TypeGroupRow[] = []
    for (const type of ASSET_ORDER) {
      const row = rows.get(type)
      if (!row) continue
      row.accounts.sort((x, y) => y.balanceBase - x.balanceBase)
      assetGroups.push(row)
    }
    for (const type of LIABILITY_TYPES) {
      const row = rows.get(type)
      if (!row) continue
      row.accounts.sort((x, y) => x.balanceBase - y.balanceBase)
      liabilityGroups.push(row)
    }
    return { assets, liabilities, assetGroups, liabilityGroups }
  })
}

/**
 * Net worth change across the range, against the month-end before it starts.
 *
 * An account first recorded inside the range is measured from the balance it came in
 * with, not from zero: starting to track a house you already own is not a gain. For a
 * valued account entered with no opening balance, that is its first valuation.
 */
export function netWorthChange(s: Store, r: DateRange): { current: number; change: number } {
  const series = netWorthSeries(s, r)
  if (series.length === 0) return { current: 0, change: 0 }
  const last = series[series.length - 1]
  const end = monthEndISO(last.month)
  const prevEnd = monthEndISO(addMonths(monthKey(r.start), -1))
  const before = balancesOn(s, prevEnd)
  let prev = 0
  for (const a of s.accounts) {
    // Only accounts that are part of the closing figure have a baseline to compare with.
    if (!countsOn(s, a, end)) continue
    let baseline = before.get(a.id) ?? 0
    if (isValued(a) && a.openingBalance === 0 && accountStart(s, a) > prevEnd) {
      baseline = a.balanceHistory!.reduce((x, p) => (p.month < x.month ? p : x)).balance
    }
    prev += balanceToBase(s, a, baseline)
  }
  return { current: last.value, change: last.value - prev }
}

// ---------- per-profile (household breakdown) ----------
export interface ProfileNetWorth {
  profile: Profile
  assets: number
  liabilities: number
  net: number
}

export function netWorthByProfile(s: Store, dateISO: string): ProfileNetWorth[] {
  return memo(s, `nwbp_${dateISO}`, () => {
    const bals = balancesOn(s, dateISO)
    const map = new Map<string, { assets: number; liab: number }>()
    for (const a of s.accounts) {
      if (!countsOn(s, a, dateISO)) continue
      const b = balanceToBase(s, a, bals.get(a.id) ?? 0)
      const pid = a.profileId ?? DEFAULT_PROFILE_ID
      const row = map.get(pid) ?? { assets: 0, liab: 0 }
      if (b >= 0) row.assets += b
      else row.liab += -b
      map.set(pid, row)
    }
    return s.profiles
      .map((profile) => {
        const r = map.get(profile.id) ?? { assets: 0, liab: 0 }
        return { profile, assets: r.assets, liabilities: r.liab, net: r.assets - r.liab }
      })
      .filter((x) => x.assets !== 0 || x.liabilities !== 0)
      .sort((a, b) => b.net - a.net)
  })
}

// ---------- loans ----------
export interface LoanRow {
  account: Account
  balance: number // positive owed, native currency
  balanceBase: number // positive owed, base currency
  paidPct: number
  monthlyPayment?: number // native currency
  series: { month: string; balance: number }[]
}

export function loanRows(s: Store, dateISO: string): LoanRow[] {
  return memo(s, `loans_${dateISO}`, () => {
    const out: LoanRow[] = []
    for (const a of s.accounts) {
      if (a.type !== 'loan' || a.hidden) continue
      const balance = -accountBalanceOn(s, a, dateISO)
      const paidPct = a.originalPrincipal ? 1 - balance / a.originalPrincipal : 0
      // Detect the payment: the latest outgoing transaction to this lender, in the
      // loan's currency. When two loans share a lender their payments cannot be told
      // apart, so neither claims a figure rather than both showing the same one.
      let monthlyPayment: number | undefined
      const sharedLender = s.accounts.some((o) => o.id !== a.id && o.type === 'loan' && !o.hidden && o.institution === a.institution)
      if (a.institution && !sharedLender) {
        let latest: Transaction | undefined
        for (const t of s.transactions) {
          if (t.amount < 0 && !t.transfer && !t.hidden && t.merchant === a.institution && (latest === undefined || t.date > latest.date)) latest = t
        }
        if (latest) monthlyPayment = fxConvert(-latest.amount, accountCurrency(s, latest.accountId), a.currency || s.settings.currencyCode, s.fx)
      }
      const series = (a.balanceHistory ?? []).map((p) => ({ month: p.month, balance: -p.balance }))
      out.push({ account: a, balance, balanceBase: balanceToBase(s, a, -accountBalanceOn(s, a, dateISO)), paidPct, monthlyPayment, series })
    }
    return out.sort((x, y) => y.balanceBase - x.balanceBase)
  })
}

// ---------- properties ----------
export interface PropertyStats {
  property: Property
  income: number
  expenses: number
  net: number
  valuation: number
  mortgageBalance: number
  equity: number
  monthly: MonthCashflow[]
  breakdown: RankRow[]
  transactions: Transaction[]
}

export function propertyStats(s: Store, p: Property, r: DateRange, dateISO: string): PropertyStats {
  return memo(s, `prop_${p.id}_${rk(r)}_${dateISO}`, () => {
    const cats = categoryById(s)
    const isIncome = (f: Flow) => p.incomeCategoryId && f.categoryId === p.incomeCategoryId
    const isExpense = (f: Flow) => {
      const g = groupOfCategory(s, f.categoryId)
      return g && p.expenseGroupId === g.id
    }
    let income = 0
    let expenses = 0
    const byMonth = new Map<string, MonthCashflow>()
    for (const m of rangeMonths(r)) byMonth.set(m, { month: m, income: 0, expense: 0, net: 0 })
    const rows = new Map<string, RankRow>()
    const txSet = new Set<Transaction>()
    for (const f of flowsInRange(s, r)) {
      const m = byMonth.get(monthKey(f.date))
      if (isIncome(f)) {
        income += f.base
        if (m) m.income += f.base
        txSet.add(f.tx)
      } else if (isExpense(f)) {
        expenses += -f.base
        if (m) m.expense += -f.base
        txSet.add(f.tx)
        const key = f.categoryId ?? 'uncat'
        const row = rows.get(key) ?? {
          key,
          name: cats.get(key)?.name ?? 'Uncategorized',
          color: groupOfCategory(s, f.categoryId)?.color ?? UNCATEGORIZED_COLOR,
          amount: 0,
          share: 0,
          count: 0,
        }
        row.amount += -f.base
        row.count++
        rows.set(key, row)
      }
    }
    for (const m of byMonth.values()) m.net = m.income - m.expense
    const accs = accountById(s)
    const val = p.valuationAccountId ? accs.get(p.valuationAccountId) : undefined
    const mort = p.mortgageAccountId ? accs.get(p.mortgageAccountId) : undefined
    const valuation = val ? balanceToBase(s, val, accountBalanceOn(s, val, dateISO)) : 0
    const mortgageBalance = mort ? balanceToBase(s, mort, -accountBalanceOn(s, mort, dateISO)) : 0
    const transactions = [...txSet].sort((a, b) => (a.date < b.date ? 1 : -1))
    return {
      property: p,
      income,
      expenses,
      net: income - expenses,
      valuation,
      mortgageBalance,
      equity: valuation - mortgageBalance,
      monthly: [...byMonth.values()],
      breakdown: rank(rows),
      transactions,
    }
  })
}

// ---------- work queues ----------
// The sidebar badges and the Transactions filters of the same name read these lists, so
// a badge can never promise more rows than the list behind it shows. Both cover every
// date: something that still needs attention does not stop needing it when the period
// on screen moves on.

/** True when some of the transaction's money is filed under no category: all of it, or one part of a split. */
export function hasUncategorized(t: Transaction): boolean {
  return t.splits && t.splits.length > 0 ? t.splits.some((sp) => !sp.categoryId) : !t.categoryId
}

/**
 * Counted in the reports with money still filed under no category. This is the same
 * money the Spending and Cash flow pages show as "Uncategorized", so the queue and the
 * reports cannot disagree.
 */
export function uncategorizedTx(s: Store): Transaction[] {
  return memo(s, 'uncatTx', () => analyticsTx(s).filter(hasUncategorized))
}

/** Flagged for a second look, usually by an import that had to guess. */
export function reviewTx(s: Store): Transaction[] {
  return memo(s, 'reviewTx', () => s.transactions.filter((t) => !t.hidden && t.needsReview))
}

export const uncategorizedCount = (s: Store): number => uncategorizedTx(s).length
export const needsReviewCount = (s: Store): number => reviewTx(s).length

/**
 * Transactions dated after the current month. No period on screen reaches that far, so
 * without their own list a mistyped year would make a transaction impossible to find.
 */
export function futureTx(s: Store, today: string): Transaction[] {
  const lastDay = monthEndISO(monthKey(today))
  return memo(s, `futureTx_${lastDay}`, () => s.transactions.filter((t) => t.date > lastDay))
}

// ---------- misc ----------
/**
 * Average monthly spending over the whole months of the range that have ended and
 * have data, so neither the month in progress nor months before the first record pull
 * the figure down. With no whole month yet it is simply the spending so far.
 */
export function averageMonthlySpend(s: Store, r: DateRange): { average: number; months: number } {
  const window = completeMonths(r, dataStart(s))
  if (!window) return { average: totals(s, r).expense, months: 0 }
  return { average: totals(s, window.range).expense / window.months, months: window.months }
}
