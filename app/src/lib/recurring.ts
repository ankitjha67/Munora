// Recurring investments: which days an instalment falls on, what each one bought at the
// price of its day, and the bookkeeping that adds it to a holding. Pure functions over a
// store and a price history. Fetching the prices lives in recurringSync.ts.
//
// Units are worked out from closing prices, so they are close to, not identical with,
// what a broker or fund house allots. Dividends, loads and taxes are not modelled.

import type { Holding, Instalment, RecurringFrequency, RecurringInvestment, Store } from './types'
import type { PricePoint } from './quotes'
import type { Flow } from './backtest'
import { xirr } from './backtest'
import { convert, planHolding, syncHoldingBalances, unitFactor, unitPrice } from './holdings'
import type { PlanTarget } from './holdings'
import { upsertBalancePoint } from './balances'
import { accountBalanceOn } from './selectors'
import { roundMoney } from './money'
import { monthKey, todayISO } from './dates'
import { newId } from './ids'

export const FREQUENCIES: { key: RecurringFrequency; label: string; every: string; perYear: number }[] = [
  { key: 'weekly', label: 'Every week', every: 'a week', perYear: 52 },
  { key: 'fortnightly', label: 'Every 2 weeks', every: 'every 2 weeks', perYear: 26 },
  { key: 'monthly', label: 'Every month', every: 'a month', perYear: 12 },
  { key: 'quarterly', label: 'Every 3 months', every: 'every 3 months', perYear: 4 },
  { key: 'halfyearly', label: 'Every 6 months', every: 'every 6 months', perYear: 2 },
  { key: 'yearly', label: 'Every year', every: 'a year', perYear: 1 },
]

const STEP: Record<RecurringFrequency, { days: number } | { months: number }> = {
  weekly: { days: 7 },
  fortnightly: { days: 14 },
  monthly: { months: 1 },
  quarterly: { months: 3 },
  halfyearly: { months: 6 },
  yearly: { months: 12 },
}

/** "a month", "every 2 weeks": how often, to follow an amount. */
export const everyLabel = (f: RecurringFrequency) => FREQUENCIES.find((x) => x.key === f)?.every ?? f

// ---------- calendar arithmetic on YYYY-MM-DD, free of the machine's time zone ----------

const DAY_MS = 86_400_000
const pad = (n: number) => String(n).padStart(2, '0')
const ymd = (iso: string) => iso.split('-').map(Number) as [number, number, number]
const toUTC = (iso: string) => {
  const [y, m, d] = ymd(iso)
  return Date.UTC(y, m - 1, d)
}

export const addDays = (iso: string, n: number): string => new Date(toUTC(iso) + n * DAY_MS).toISOString().slice(0, 10)
export const daysBetween = (from: string, to: string): number => Math.round((toUTC(to) - toUTC(from)) / DAY_MS)
/** `m` counts from 1. */
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()

/** `iso` moved `n` months on, keeping its day of the month wherever the month has one. */
function addMonthsClamped(iso: string, n: number): string {
  const [y, m, d] = ymd(iso)
  const total = y * 12 + (m - 1) + n
  const yy = Math.floor(total / 12)
  const mm = (total % 12) + 1
  return `${yy}-${pad(mm)}-${pad(Math.min(d, daysInMonth(yy, mm)))}`
}

// ---------- the schedule ----------

type Schedule = Pick<RecurringInvestment, 'startDate' | 'frequency' | 'endDate' | 'pauses'>
type Terms = Schedule & Pick<RecurringInvestment, 'kind' | 'amount' | 'amountAsOf' | 'stepUp' | 'unit' | 'purity'>

/** The k-th due date counted from the start (0 is the start itself), ignoring pauses and the end. */
export function dueDateAt(startDate: string, frequency: RecurringFrequency, k: number): string {
  const step = STEP[frequency]
  return 'days' in step ? addDays(startDate, k * step.days) : addMonthsClamped(startDate, k * step.months)
}

const inPause = (plan: Schedule, date: string) => (plan.pauses ?? []).some((p) => date >= p.from && (p.to === undefined || date <= p.to))

export const isPaused = (plan: Pick<RecurringInvestment, 'pauses'>) => (plan.pauses ?? []).some((p) => p.to === undefined)

/** The most due dates one call lists: weekly for nearly a century. */
const MAX_DATES = 5000

/** The days an instalment falls on from `from` to `to`, both included, oldest first. */
export function dueDates(plan: Schedule, from: string, to: string): string[] {
  const first = from > plan.startDate ? from : plan.startDate
  const last = plan.endDate !== undefined && plan.endDate < to ? plan.endDate : to
  if (first > last) return []
  const step = STEP[plan.frequency]
  // Begin near `first` instead of walking from the start of a ten-year-old plan.
  let k: number
  if ('days' in step) k = Math.ceil(daysBetween(plan.startDate, first) / step.days)
  else {
    const [sy, sm] = ymd(plan.startDate)
    const [fy, fm] = ymd(first)
    k = Math.max(0, Math.floor(((fy - sy) * 12 + (fm - sm)) / step.months) - 1)
  }
  const out: string[] = []
  for (; out.length < MAX_DATES; k++) {
    const date = dueDateAt(plan.startDate, plan.frequency, k)
    if (date > last) break
    if (date >= first && !inPause(plan, date)) out.push(date)
  }
  return out
}

/** The first due date after `after`. Undefined when the plan is paused or has run its course. */
export function nextDue(plan: Schedule, after: string = todayISO()): string | undefined {
  if (isPaused(plan)) return undefined
  const dayAfter = addDays(after, 1)
  const from = dayAfter > plan.startDate ? dayAfter : plan.startDate
  // 400 days ahead always holds the next date of a yearly plan.
  return dueDates(plan, from, addDays(from, 400))[0]
}

export type RecurringStatus = 'active' | 'paused' | 'upcoming' | 'ended'

export function recurringStatus(plan: Schedule, today: string = todayISO()): RecurringStatus {
  if (plan.endDate !== undefined && plan.endDate < today) return 'ended'
  if (isPaused(plan)) return 'paused'
  return plan.startDate > today ? 'upcoming' : 'active'
}

/** Whole years from the start to `date`, never negative. An anniversary on 29 February falls on the 28th in other years. */
function yearsIn(startDate: string, date: string): number {
  if (date <= startDate) return 0
  const [sy, sm, sd] = ymd(startDate)
  const [y, m, d] = ymd(date)
  const anniversary = Math.min(sd, daysInMonth(y, sm))
  const reached = m > sm || (m === sm && d >= anniversary)
  return Math.max(0, y - sy - (reached ? 0 : 1))
}

/** The instalment due on `date`: the stated amount, stepped up or down by the anniversaries between. */
export function amountOn(plan: Pick<RecurringInvestment, 'amount' | 'amountAsOf' | 'startDate' | 'stepUp'>, date: string): number {
  if (!plan.stepUp) return plan.amount
  const steps = yearsIn(plan.startDate, date) - yearsIn(plan.startDate, plan.amountAsOf)
  return roundMoney(plan.amount * (1 + plan.stepUp) ** steps)
}

/** What a running plan puts in over an average month, at today's instalment. Zero when it is not running. */
export function monthlyAmount(plan: Schedule & Pick<RecurringInvestment, 'amount' | 'amountAsOf' | 'stepUp'>, today: string = todayISO()): number {
  if (recurringStatus(plan, today) !== 'active') return 0
  const perYear = FREQUENCIES.find((f) => f.key === plan.frequency)?.perYear ?? 0
  return (amountOn(plan, today) * perYear) / 12
}

// ---------- pricing an instalment ----------

/**
 * How long after its due date an instalment may be priced. Longer than any holiday
 * closure; a wider gap means the feed has nothing for that time.
 */
export const MAX_PRICE_GAP_DAYS = 10

const roundUnits = (n: number) => Math.round(n * 1e8) / 1e8
const usable = (points: readonly PricePoint[]) => points.filter((p) => Number.isFinite(p.price) && p.price > 0)

/** The first price on or after `date`, however far on. `points` must be sorted oldest first. */
function firstOnOrAfter(points: readonly PricePoint[], date: string): PricePoint | undefined {
  let lo = 0
  let hi = points.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].date < date) lo = mid + 1
    else hi = mid
  }
  return points[lo]
}

export interface Simulation {
  instalments: Instalment[]
  /** Due dates whose price is not out yet, oldest first. Nothing due after the first of them is bought either. */
  waiting: string[]
  /** Due dates the price history has nothing for: older than it reaches, or inside a gap in it. */
  unpriced: string[]
}

/**
 * What the instalments due from `from` to `to` bought at the prices in `points`.
 *
 * An instalment takes the first price on or after its due date, as an order placed on a
 * holiday does. Today's price is never used: it is still moving, or not published yet.
 */
export function simulate(plan: Terms, points: readonly PricePoint[], from: string, to: string, today: string = todayISO()): Simulation {
  const out: Simulation = { instalments: [], waiting: [], unpriced: [] }
  const dates = dueDates(plan, from, to < today ? to : today)
  if (plan.kind === 'cash') {
    for (const date of dates) {
      const amount = amountOn(plan, date)
      out.instalments.push({ date, amount, units: amount, price: 1, pricedOn: date })
    }
    return out
  }
  const series = usable(points)
  const factor = unitFactor(plan)
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i]
    const p = firstOnOrAfter(series, date)
    if (p && daysBetween(date, p.date) > MAX_PRICE_GAP_DAYS) {
      out.unpriced.push(date)
      continue
    }
    if (!p || p.date >= today) {
      out.waiting.push(...dates.slice(i))
      break
    }
    const amount = amountOn(plan, date)
    const price = p.price * factor
    out.instalments.push({ date, amount, units: roundUnits(amount / price), price, pricedOn: p.date })
  }
  return out
}

/**
 * Instalments up to today priced from history and marked as estimates, for a holding
 * that already includes them. The last one or two may have no closing price yet; with
 * `unitPriceNow` (per unit as the holding counts them) they are estimated at that
 * price instead of being left out of what was put in.
 */
export function earlierInstalments(plan: Terms, points: readonly PricePoint[], today: string = todayISO(), unitPriceNow?: number): Simulation {
  const sim = simulate(plan, points, plan.startDate, today, today)
  const instalments: Instalment[] = sim.instalments.map((i) => ({ ...i, earlier: true }))
  if (unitPriceNow === undefined || !(unitPriceNow > 0) || !Number.isFinite(unitPriceNow)) return { ...sim, instalments }
  for (const date of sim.waiting) {
    const amount = amountOn(plan, date)
    instalments.push({ date, amount, units: roundUnits(amount / unitPriceNow), price: unitPriceNow, pricedOn: today, earlier: true })
  }
  return { instalments, waiting: [], unpriced: sim.unpriced }
}

// ---------- figures ----------

export interface PlanFigures {
  /** Instalments on record. */
  count: number
  /** How many of them are estimates from before the app began adding to the holding. */
  earlier: number
  invested: number
  units: number
  first?: string
  last?: string
  /** What those units are worth now, in the plan's currency. Undefined without a price. */
  value?: number
  gain?: number
  /** Gain as a fraction of what was put in. */
  gainPct?: number
  /** Money-weighted yearly return, as a fraction. Needs a price and a month of history. */
  annualized?: number
}

/** What a plan has put in and what that is worth at `unitPriceNow` (per unit as the holding counts them). */
export function planFigures(plan: Pick<RecurringInvestment, 'instalments'>, unitPriceNow: number | undefined, today: string = todayISO()): PlanFigures {
  const list = plan.instalments
  const invested = roundMoney(list.reduce((sum, i) => sum + i.amount, 0))
  const units = roundUnits(list.reduce((sum, i) => sum + i.units, 0))
  const out: PlanFigures = { count: list.length, earlier: list.filter((i) => i.earlier).length, invested, units, first: list[0]?.date, last: list[list.length - 1]?.date }
  if (list.length === 0 || unitPriceNow === undefined || !(unitPriceNow > 0)) return out
  const value = units * unitPriceNow
  out.value = value
  out.gain = value - invested
  out.gainPct = invested > 0 ? (value - invested) / invested : undefined
  // A yearly rate from a few weeks of data is noise multiplied by twelve.
  if (daysBetween(list[0].date, today) >= 30) {
    const flows: Flow[] = list.map((i) => ({ date: i.date, amount: -i.amount }))
    out.annualized = xirr([...flows, { date: today, amount: value }])
  }
  return out
}

// Which holding a plan buys into is decided in ./holdings, beside the code that saves,
// moves and removes holdings, so the two can never disagree.
export { planHolding }

/** Today's price of one unit of what the plan buys, counted as its holding counts them. */
export function planUnitPrice(s: Store, plan: PlanTarget): number | undefined {
  if (plan.kind === 'cash') return 1
  const h = planHolding(s, plan)
  return h ? unitPrice(h) : undefined
}

export interface RecurringTotals {
  /** What the running plans put in over an average month, in the base currency. */
  monthly: number
  running: number
  /** Running plans left out of `monthly` because no exchange rate is known for their currency. */
  unconverted: number
}

/** How many running plans the monthly total covers: those whose currency has an exchange rate. */
export const countedIn = (t: RecurringTotals): number => t.running - t.unconverted

export function recurringTotals(s: Store, today: string = todayISO()): RecurringTotals {
  const out: RecurringTotals = { monthly: 0, running: 0, unconverted: 0 }
  for (const plan of s.recurring ?? []) {
    const amount = monthlyAmount(plan, today)
    if (amount <= 0) continue
    out.running++
    const inBase = convert(amount, plan.currency, s.settings.currencyCode, s)
    if (inBase === undefined) out.unconverted++
    else out.monthly += inBase
  }
  return out
}

/** What the running plans put into the given accounts over an average month, in the base currency. */
export function monthlyInto(s: Store, accountIds: readonly string[], today: string = todayISO()): number {
  const ids = new Set(accountIds)
  let total = 0
  for (const plan of s.recurring ?? []) {
    if (!ids.has(plan.accountId)) continue
    total += convert(monthlyAmount(plan, today), plan.currency, s.settings.currencyCode, s) ?? 0
  }
  return total
}

// ---------- bookkeeping: adding instalments to the store ----------

/** Due dates the app has not dealt with yet, oldest first. */
export function pendingDates(plan: Schedule & Pick<RecurringInvestment, 'settledThrough'>, today: string = todayISO()): string[] {
  return dueDates(plan, plan.settledThrough ? addDays(plan.settledThrough, 1) : plan.startDate, today)
}

/** Plans with an instalment due that is not on record yet. */
export const plansDue = (s: Store, today: string = todayISO()): RecurringInvestment[] => (s.recurring ?? []).filter((p) => pendingDates(p, today).length > 0)

export interface SettleResult {
  added: Instalment[]
  waiting: string[]
  unpriced: string[]
  /** Why nothing could be added, when the reason is not a price still to come. */
  problem?: 'no-account' | 'currency'
}

const noon = (iso: string) => toUTC(iso) + DAY_MS / 2

/**
 * Add the plan's due instalments to what it buys. `points` is the instrument's daily
 * price history, oldest first; a fixed contribution needs none. Balances are not
 * re-totalled here: `settleDue` does that once for all plans.
 */
export function settlePlan(d: Store, planId: string, points: readonly PricePoint[], today: string = todayISO()): SettleResult {
  const result: SettleResult = { added: [], waiting: [], unpriced: [] }
  const plan = (d.recurring ?? []).find((p) => p.id === planId)
  if (!plan) return result
  const account = d.accounts.find((a) => a.id === plan.accountId)
  if (!account) return { ...result, problem: 'no-account' }

  const sim = simulate(plan, points, plan.settledThrough ? addDays(plan.settledThrough, 1) : plan.startDate, today, today)
  result.waiting = sim.waiting
  result.unpriced = sim.unpriced

  if (sim.instalments.length > 0) {
    const listsPositions = (d.holdings ?? []).some((h) => h.accountId === account.id)
    if (plan.kind === 'cash' && !listsPositions) {
      // No positions are listed, so the account is tracked by value: each contribution raises that value.
      for (const inst of sim.instalments) upsertBalancePoint(account, monthKey(inst.date), roundMoney(accountBalanceOn(d, account, inst.date) + inst.amount))
    } else {
      let holding = planHolding(d, plan)
      // What was paid is in the plan's currency; adding it to a cost in another one would corrupt the gain.
      if (holding && holding.currency !== plan.currency) return { ...result, problem: 'currency' }
      if (!holding) {
        holding =
          plan.kind === 'cash'
            ? { id: newId('hld'), accountId: account.id, kind: 'cash', symbol: '', name: 'Cash', quantity: 0, currency: plan.currency }
            : { id: newId('hld'), accountId: account.id, kind: plan.kind, symbol: plan.symbol, name: plan.name, ticker: plan.ticker, quantity: 0, unit: plan.unit, purity: plan.purity, currency: plan.currency, costBasis: 0 }
        ;(d.holdings ?? (d.holdings = [])).push(holding)
      }
      plan.holdingId = holding.id
      for (const inst of sim.instalments) {
        holding.quantity = roundUnits(holding.quantity + inst.units)
        // A cost that was never entered stays unknown: part of one would overstate the gain.
        if (holding.costBasis !== undefined) holding.costBasis = roundMoney(holding.costBasis + inst.amount)
      }
      if (plan.kind !== 'cash' && !(typeof holding.price === 'number' && holding.price > 0)) {
        // Stands in until the first live quote, so the position has a value at once.
        const latest = usable(points).at(-1)
        if (latest) {
          holding.price = latest.price
          holding.priceAt = noon(latest.date)
        }
      }
    }
    plan.instalments.push(...sim.instalments)
    plan.instalments.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    result.added = sim.instalments
  }

  const dealt = [...sim.instalments.map((i) => i.date), ...sim.unpriced]
  const through = dealt.reduce((max, date) => (date > max ? date : max), plan.settledThrough ?? '')
  if (through) plan.settledThrough = through
  return result
}

/**
 * Settle every plan that has a price history in `histories` (keyed by plan id) and every
 * fixed contribution, then bring the account balances in line. Mutates the draft.
 */
export function settleDue(d: Store, histories: ReadonlyMap<string, readonly PricePoint[]>, today: string = todayISO()): Map<string, SettleResult> {
  const results = new Map<string, SettleResult>()
  let changed = false
  for (const plan of d.recurring ?? []) {
    const points = histories.get(plan.id)
    if (plan.kind !== 'cash' && !points) continue
    const r = settlePlan(d, plan.id, points ?? [], today)
    results.set(plan.id, r)
    if (r.added.length > 0) changed = true
  }
  if (changed) syncHoldingBalances(d, monthKey(today))
  return results
}

/** True when settling with these histories would put at least one due date on record. */
export function hasSettleable(s: Store, histories: ReadonlyMap<string, readonly PricePoint[]>, today: string = todayISO()): boolean {
  return (s.recurring ?? []).some((plan) => {
    const points = histories.get(plan.id)
    if (plan.kind !== 'cash' && !points) return false
    const sim = simulate(plan, points ?? [], plan.settledThrough ? addDays(plan.settledThrough, 1) : plan.startDate, today, today)
    return sim.instalments.length > 0 || sim.unpriced.length > 0
  })
}

/** Take one instalment off the record and, unless it was only an estimate, back out of what it bought. */
export function removeInstalment(d: Store, planId: string, date: string, today: string = todayISO()): boolean {
  const plan = (d.recurring ?? []).find((p) => p.id === planId)
  const index = plan ? plan.instalments.findIndex((i) => i.date === date) : -1
  if (!plan || index < 0) return false
  const [inst] = plan.instalments.splice(index, 1)
  if (inst.earlier) return true
  const holding = planHolding(d, plan)
  if (holding) {
    holding.quantity = Math.max(0, roundUnits(holding.quantity - inst.units))
    if (holding.costBasis !== undefined) holding.costBasis = Math.max(0, roundMoney(holding.costBasis - inst.amount))
    syncHoldingBalances(d, monthKey(today))
  } else if (plan.kind === 'cash') {
    const account = d.accounts.find((a) => a.id === plan.accountId)
    if (account) upsertBalancePoint(account, monthKey(today), roundMoney(accountBalanceOn(d, account, today) - inst.amount))
  }
  return true
}

/** Insert the plan, or replace the one with its id. */
export function savePlan(d: Store, plan: RecurringInvestment): void {
  const list = d.recurring ?? (d.recurring = [])
  const i = list.findIndex((p) => p.id === plan.id)
  if (i >= 0) list[i] = plan
  else list.push(plan)
}

/** Remove a plan. What it already bought stays in the holding. */
export function deletePlan(d: Store, id: string): void {
  if (d.recurring) d.recurring = d.recurring.filter((p) => p.id !== id)
}

/**
 * Pause from today, or resume. Instalments that fall inside a pause are never bought,
 * also after resuming; pausing and resuming on the same day changes nothing.
 */
export function setPaused(d: Store, id: string, paused: boolean, today: string = todayISO()): void {
  const plan = (d.recurring ?? []).find((p) => p.id === id)
  if (!plan || isPaused(plan) === paused) return
  if (paused) {
    ;(plan.pauses ?? (plan.pauses = [])).push({ from: today })
    return
  }
  const open = plan.pauses!.find((p) => p.to === undefined)!
  const until = addDays(today, -1)
  if (until < open.from) plan.pauses = plan.pauses!.filter((p) => p !== open)
  else open.to = until
  if (plan.pauses!.length === 0) delete plan.pauses
}
