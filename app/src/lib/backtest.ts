// "What if I had invested" arithmetic over a price history: one purchase held to the
// end, or the same amount bought every month. Pure functions, no I/O.
//
// Prices are closing prices. Dividends, fees and taxes are not modelled, so the result
// understates a dividend-paying share and overstates anything with a load.

import type { PricePoint } from './quotes'

export interface Flow {
  date: string // YYYY-MM-DD
  /** Negative = money put in, positive = money taken out (or the closing value). */
  amount: number
}

export interface BacktestResult {
  /** Total put in. */
  invested: number
  /** What the units bought are worth at the last price. */
  value: number
  gain: number
  /** Gain as a fraction of the amount invested. */
  gainPct: number
  units: number
  /** Number of purchases made. */
  purchases: number
  from: string
  to: string
  /** Yearly rate that explains the result, as a fraction. Undefined under ~30 days. */
  annualized?: number
}

const DAY_MS = 86_400_000

function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number)
  const [by, bm, bd] = b.split('-').map(Number)
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / DAY_MS)
}

const usable = (points: readonly PricePoint[]) => points.filter((p) => Number.isFinite(p.price) && p.price > 0)

/**
 * The yearly rate at which the flows net to zero (the money-weighted return). Found by
 * bisection, which cannot diverge the way Newton's method does on lumpy flows.
 * Undefined when the flows do not change sign or span less than a day.
 */
export function xirr(flows: readonly Flow[]): number | undefined {
  const live = flows.filter((f) => Number.isFinite(f.amount) && f.amount !== 0)
  if (!live.some((f) => f.amount < 0) || !live.some((f) => f.amount > 0)) return undefined
  const start = live.reduce((min, f) => (f.date < min ? f.date : min), live[0].date)
  const years = live.map((f) => daysBetween(start, f.date) / 365)
  if (Math.max(...years) <= 0) return undefined

  const npv = (rate: number) => live.reduce((sum, f, i) => sum + f.amount / (1 + rate) ** years[i], 0)
  let lo = -0.9999
  let hi = 10
  let fLo = npv(lo)
  let fHi = npv(hi)
  // Widen once for extreme winners; beyond that the answer is not a meaningful rate.
  if (fLo * fHi > 0) {
    hi = 1000
    fHi = npv(hi)
    if (fLo * fHi > 0) return undefined
  }
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2
    const fMid = npv(mid)
    if (Math.abs(fMid) < 1e-9 || hi - lo < 1e-10) return mid
    if (fLo * fMid < 0) {
      hi = mid
      fHi = fMid
    } else {
      lo = mid
      fLo = fMid
    }
  }
  return (lo + hi) / 2
}

function finish(invested: number, units: number, purchases: number, from: string, last: PricePoint, flows: Flow[]): BacktestResult {
  const value = units * last.price
  const gain = value - invested
  const result: BacktestResult = { invested, value, gain, gainPct: invested > 0 ? gain / invested : 0, units, purchases, from, to: last.date }
  // A yearly rate from a few weeks of data is noise multiplied by twelve.
  if (daysBetween(from, last.date) >= 30) result.annualized = xirr([...flows, { date: last.date, amount: value }])
  return result
}

/** `amount` invested once at the first price and held to the last. */
export function lumpSum(points: readonly PricePoint[], amount: number): BacktestResult | null {
  const series = usable(points)
  if (series.length < 2 || !(amount > 0)) return null
  const first = series[0]
  const units = amount / first.price
  return finish(amount, units, 1, first.date, series[series.length - 1], [{ date: first.date, amount: -amount }])
}

/**
 * `amount` invested at the first price of every calendar month in the series. The
 * month the series ends in is bought too, unless its first price is also the last one
 * (a purchase made today has had no time to move).
 */
export function monthlyPlan(points: readonly PricePoint[], amount: number): BacktestResult | null {
  const series = usable(points)
  if (series.length < 2 || !(amount > 0)) return null
  const last = series[series.length - 1]
  const flows: Flow[] = []
  let units = 0
  let month = ''
  for (const p of series) {
    const m = p.date.slice(0, 7)
    if (m === month) continue
    month = m
    if (p.date === last.date) continue
    units += amount / p.price
    flows.push({ date: p.date, amount: -amount })
  }
  if (flows.length === 0) return null
  return finish(amount * flows.length, units, flows.length, flows[0].date, last, flows)
}

export interface RangeStats {
  first: PricePoint
  last: PricePoint
  high: PricePoint
  low: PricePoint
  /** Change from the first price to the last, as a fraction. */
  change: number
  /** Largest fall from a peak to a later trough, as a positive fraction. */
  maxDrawdown: number
}

/** Summary figures for a price series, or null when it has fewer than two prices. */
export function rangeStats(points: readonly PricePoint[]): RangeStats | null {
  const series = usable(points)
  if (series.length < 2) return null
  let high = series[0]
  let low = series[0]
  let peak = series[0].price
  let maxDrawdown = 0
  for (const p of series) {
    if (p.price > high.price) high = p
    if (p.price < low.price) low = p
    if (p.price > peak) peak = p.price
    else maxDrawdown = Math.max(maxDrawdown, 1 - p.price / peak)
  }
  const first = series[0]
  const last = series[series.length - 1]
  return { first, last, high, low, change: last.price / first.price - 1, maxDrawdown }
}
