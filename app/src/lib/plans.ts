// Goal-based plan analytics. A plan is funded by any mix of existing accounts and
// specific mutual funds; progress is measured against their live value, so the
// numbers move as balances change and NAVs refresh.

import type { Plan, PlanKind, Store } from './types'
import { balancesOn, balanceToBase } from './selectors'
import { addMonths, todayISO, monthKey } from './dates'
import { inflateBy } from './macro'
import { fxRate } from './fx'
import { DEFAULT_REAL_RETURN } from './fire'

/** AMFI publishes every NAV in rupees. */
const FUND_CURRENCY = 'INR'

export const PLAN_KINDS: { key: PlanKind; label: string; note: string }[] = [
  { key: 'retirement', label: 'Retirement', note: 'Income after you stop working' },
  { key: 'education', label: 'Education', note: 'School, college or a course' },
  { key: 'home', label: 'Home', note: 'Down payment or purchase' },
  { key: 'vehicle', label: 'Vehicle', note: 'Car, bike or upgrade' },
  { key: 'travel', label: 'Travel', note: 'A trip or sabbatical' },
  { key: 'emergency', label: 'Emergency fund', note: 'Months of expenses set aside' },
  { key: 'wealth', label: 'Wealth building', note: 'General long-term investing' },
  { key: 'other', label: 'Other', note: 'Anything else you are saving for' },
]

export const planKindLabel = (k: PlanKind) => PLAN_KINDS.find((x) => x.key === k)?.label ?? 'Other'

/** Live NAV per scheme code, supplied by the page from the mutual fund cache. */
export type NavMap = Map<number, number>

export interface PlanFundValue {
  code: number
  name: string
  /** What was put in, in the base currency. */
  invested: number
  /** Live value in the base currency when units, a NAV and a rate are known, otherwise the invested amount. */
  value: number
  /** Gain as a fraction of invested, only when marked to market. */
  gain?: number
  marked: boolean
  /** Units and a NAV are known but no exchange rate turns rupees into the base currency. */
  noRate?: boolean
}

export interface PlanProgress {
  plan: Plan
  /** Value of linked accounts, in base currency. */
  fromAccounts: number
  /** Value of linked funds, in base currency. */
  fromFunds: number
  current: number
  target: number
  /** 0..1, capped at 1 for display; `rawProgress` is uncapped. */
  progress: number
  rawProgress: number
  remaining: number
  fundValues: PlanFundValue[]
  /** Months until the target date, null when no date is set. */
  monthsLeft: number | null
  /** Projected value at the target date at the expected return. */
  projected: number | null
  /** Projected minus target; negative means a shortfall. */
  surplus: number | null
  onTrack: boolean | null
  /** Monthly contribution needed to hit the target on time. */
  requiredMonthly: number | null
  /** Total put in so far across funds (accounts have no cost basis here). */
  investedInFunds: number
  /** The target actually being aimed at. Equals plan.targetAmount unless the goal is
   * inflation-adjusted, in which case it is that amount grown to the target date. */
  effectiveTarget: number
  /** Inflation rate used, as a fraction, when the target was adjusted. */
  inflationUsed?: number
  /** The yearly return the projection grows at, as a fraction. */
  rate: number
}

/**
 * The yearly return a goal is projected at when it has none of its own. Goals are in
 * future money, so the planning return (kept after inflation, for the independence
 * projection) is put back into nominal terms. With no inflation rate set it is used
 * as it stands, which errs on the cautious side.
 */
export function defaultPlanReturn(store: Store): number {
  const real = store.settings.expectedReturn ?? DEFAULT_REAL_RETURN
  const inflation = store.settings.inflationRate
  return inflation === undefined ? real : (1 + real) * (1 + inflation) - 1
}

export const planReturn = (store: Store, plan: Plan): number => plan.expectedReturn ?? defaultPlanReturn(store)


function monthsBetween(fromISO: string, toMonth: string): number {
  const [fy, fm] = fromISO.slice(0, 7).split('-').map(Number)
  const [ty, tm] = toMonth.split('-').map(Number)
  return (ty - fy) * 12 + (tm - fm)
}

/** Future value of a lump sum plus a monthly contribution, compounded monthly. */
export function futureValue(present: number, monthly: number, annualRate: number, months: number): number {
  if (months <= 0) return present
  const r = annualRate / 12
  if (Math.abs(r) < 1e-9) return present + monthly * months
  const growth = Math.pow(1 + r, months)
  return present * growth + monthly * ((growth - 1) / r)
}

/** Monthly contribution required to reach `target` from `present` in `months`. */
export function requiredContribution(present: number, target: number, annualRate: number, months: number): number {
  if (months <= 0) return Math.max(0, target - present)
  const r = annualRate / 12
  const growth = Math.pow(1 + r, months)
  if (Math.abs(r) < 1e-9) return Math.max(0, (target - present) / months)
  const need = target - present * growth
  if (need <= 0) return 0
  return need / ((growth - 1) / r)
}

export function planProgress(store: Store, plan: Plan, navs: NavMap): PlanProgress {
  const today = todayISO()
  const bals = balancesOn(store, today)

  let fromAccounts = 0
  for (const id of plan.accountIds) {
    const acc = store.accounts.find((a) => a.id === id)
    if (!acc) continue
    fromAccounts += balanceToBase(store, acc, bals.get(acc.id) ?? 0)
  }

  // A NAV is in rupees; everything else about a goal is in the base currency.
  const base = store.settings.currencyCode
  const toBase = base === FUND_CURRENCY ? 1 : fxRate(FUND_CURRENCY, base, store.fx)
  const fundValues: PlanFundValue[] = plan.funds.map((f) => {
    const nav = navs.get(f.code)
    const priced = !!(f.units && nav)
    const marked = priced && toBase !== undefined
    const value = marked ? f.units! * nav! * toBase : f.invested
    return {
      code: f.code,
      name: f.name ?? `Scheme #${f.code}`,
      invested: f.invested,
      value,
      gain: marked && f.invested > 0 ? value / f.invested - 1 : undefined,
      marked,
      noRate: priced && !marked ? true : undefined,
    }
  })
  const fromFunds = fundValues.reduce((t, f) => t + f.value, 0)
  const investedInFunds = fundValues.reduce((t, f) => t + f.invested, 0)

  const current = fromAccounts + fromFunds

  const rate = planReturn(store, plan)
  const monthsLeft = plan.targetDate ? Math.max(0, monthsBetween(today, plan.targetDate)) : null
  const monthly = plan.monthlyContribution ?? 0

  // A target set in today's money buys less later, so optionally grow it by inflation.
  const inflation = store.settings.inflationRate
  const inflate = !!plan.inflateTarget && inflation !== undefined && monthsLeft !== null
  const target = inflate ? inflateBy(plan.targetAmount, inflation, monthsLeft / 12) : plan.targetAmount
  const rawProgress = target > 0 ? current / target : 0

  let projected: number | null = null
  let surplus: number | null = null
  let onTrack: boolean | null = null
  let reqMonthly: number | null = null
  if (monthsLeft !== null) {
    projected = futureValue(current, monthly, rate, monthsLeft)
    surplus = projected - target
    onTrack = projected >= target
    reqMonthly = requiredContribution(current, target, rate, monthsLeft)
  }

  return {
    plan,
    fromAccounts,
    fromFunds,
    current,
    target,
    progress: Math.max(0, Math.min(1, rawProgress)),
    rawProgress,
    remaining: Math.max(0, target - current),
    fundValues,
    monthsLeft,
    projected,
    surplus,
    onTrack,
    requiredMonthly: reqMonthly,
    investedInFunds,
    effectiveTarget: target,
    inflationUsed: inflate ? inflation : undefined,
    rate,
  }
}

/**
 * What all the goals hold between them. An account that funds two goals is one pot of
 * money, so it is counted once here even though each goal shows it in full.
 */
export function plansSaved(store: Store, rows: readonly PlanProgress[]): { saved: number; sharedAccounts: number } {
  const bals = balancesOn(store, todayISO())
  const uses = new Map<string, number>()
  for (const r of rows) for (const id of new Set(r.plan.accountIds)) uses.set(id, (uses.get(id) ?? 0) + 1)
  let saved = 0
  let sharedAccounts = 0
  for (const [id, count] of uses) {
    const acc = store.accounts.find((a) => a.id === id)
    if (!acc) continue
    saved += balanceToBase(store, acc, bals.get(id) ?? 0)
    if (count > 1) sharedAccounts++
  }
  for (const r of rows) saved += r.fromFunds
  return { saved, sharedAccounts }
}

/**
 * Projected value from this month to the target month, for the plan's chart. Long
 * plans are thinned to keep the line readable, but the target month itself is always
 * the last point: that is the figure the verdict quotes.
 */
export function planSeries(p: PlanProgress, rate: number = p.rate, today: string = todayISO()): { month: string; value: number; target: number }[] {
  const months = p.monthsLeft ?? 60
  const monthly = p.plan.monthlyContribution ?? 0
  const start = monthKey(today)
  const step = Math.max(1, Math.ceil(months / 48))
  const offsets: number[] = []
  for (let m = 0; m < months; m += step) offsets.push(m)
  offsets.push(months)
  return offsets.map((m) => ({ month: addMonths(start, m), value: futureValue(p.current, monthly, rate, m), target: p.target }))
}

export const currentMonth = () => monthKey(todayISO())
