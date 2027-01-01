import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { lumpSum, monthlyPlan, rangeStats, xirr } from '../src/lib/backtest'
import type { PricePoint } from '../src/lib/quotes'

const near = (actual: number | undefined, expected: number, tol = 1e-6) => {
  assert.ok(actual !== undefined, 'expected a number')
  assert.ok(Math.abs(actual - expected) <= tol, `expected ${expected}, got ${actual}`)
}

test('xirr: money doubling in exactly one year is 100%', () => {
  near(xirr([{ date: '2024-01-01', amount: -1000 }, { date: '2024-12-31', amount: 2000 }]), 1, 1e-6)
})

test('xirr: 10% over two years compounds, it is not 5% a year', () => {
  near(xirr([{ date: '2022-01-01', amount: -1000 }, { date: '2024-01-01', amount: 1210 }]), 0.1, 2e-4)
})

test('xirr: a loss is a negative rate', () => {
  near(xirr([{ date: '2023-01-01', amount: -1000 }, { date: '2024-01-01', amount: 900 }]), -0.1, 1e-6)
})

test('xirr: several contributions (checked against the definition)', () => {
  const flows = [
    { date: '2023-01-01', amount: -1000 },
    { date: '2023-07-01', amount: -1000 },
    { date: '2024-01-01', amount: 2200 },
  ]
  const rate = xirr(flows)
  assert.ok(rate !== undefined)
  // Substitute back: the flows must net to zero at this rate.
  const days = (d: string) => (Date.parse(d) - Date.parse('2023-01-01')) / 86_400_000
  const npv = flows.reduce((s, f) => s + f.amount / (1 + rate) ** (days(f.date) / 365), 0)
  assert.ok(Math.abs(npv) < 1e-6, `npv ${npv}`)
  assert.ok(rate > 0.12 && rate < 0.15, `rate ${rate}`)
})

test('xirr: no answer without both money in and money out, or without time passing', () => {
  assert.equal(xirr([]), undefined)
  assert.equal(xirr([{ date: '2024-01-01', amount: -100 }]), undefined)
  assert.equal(xirr([{ date: '2024-01-01', amount: -100 }, { date: '2024-06-01', amount: -100 }]), undefined)
  assert.equal(xirr([{ date: '2024-01-01', amount: -100 }, { date: '2024-01-01', amount: 150 }]), undefined)
  assert.equal(xirr([{ date: '2024-01-01', amount: Number.NaN }, { date: '2024-06-01', amount: 100 }]), undefined)
})

const series: PricePoint[] = [
  { date: '2024-01-02', price: 100 },
  { date: '2024-01-15', price: 110 },
  { date: '2024-02-01', price: 125 },
  { date: '2024-02-20', price: 80 },
  { date: '2024-03-01', price: 100 },
  { date: '2024-03-28', price: 150 },
]

test('lump sum: units bought at the first price, valued at the last', () => {
  const r = lumpSum(series, 1000)
  assert.ok(r)
  assert.equal(r.units, 10)
  assert.equal(r.invested, 1000)
  assert.equal(r.value, 1500)
  assert.equal(r.gain, 500)
  assert.equal(r.gainPct, 0.5)
  assert.equal(r.purchases, 1)
  assert.equal(r.from, '2024-01-02')
  assert.equal(r.to, '2024-03-28')
  assert.ok(r.annualized !== undefined && r.annualized > 3, 'a 50% gain in 86 days annualises well above 300%')
})

test('monthly plan: one purchase at the first price of each month', () => {
  const r = monthlyPlan(series, 100)
  assert.ok(r)
  assert.equal(r.purchases, 3)
  assert.equal(r.invested, 300)
  near(r.units, 100 / 100 + 100 / 125 + 100 / 100)
  near(r.value, 2.8 * 150)
  near(r.gain, 120)
  near(r.gainPct, 0.4)
  assert.equal(r.from, '2024-01-02')
})

test('monthly plan: a purchase on the final day is not counted, it has had no time to move', () => {
  const r = monthlyPlan([...series, { date: '2024-04-01', price: 200 }], 100)
  assert.ok(r)
  assert.equal(r.purchases, 3)
  assert.equal(r.to, '2024-04-01')
  near(r.value, 2.8 * 200)
})

test('short histories give a result but no yearly rate', () => {
  const r = lumpSum([{ date: '2024-01-02', price: 100 }, { date: '2024-01-20', price: 105 }], 1000)
  assert.ok(r)
  near(r.gainPct, 0.05)
  assert.equal(r.annualized, undefined)
})

test('nothing to work with returns null rather than a made-up figure', () => {
  assert.equal(lumpSum([], 1000), null)
  assert.equal(lumpSum([{ date: '2024-01-02', price: 100 }], 1000), null)
  assert.equal(lumpSum(series, 0), null)
  assert.equal(lumpSum(series, -5), null)
  assert.equal(monthlyPlan(series, Number.NaN), null)
  assert.equal(monthlyPlan([{ date: '2024-01-02', price: 0 }, { date: '2024-01-03', price: Number.NaN }], 100), null)
})

test('bad prices in the series are skipped, not treated as zero', () => {
  const r = lumpSum([{ date: '2024-01-01', price: 0 }, { date: '2024-01-02', price: 50 }, { date: '2024-03-02', price: 75 }], 100)
  assert.ok(r)
  assert.equal(r.from, '2024-01-02')
  assert.equal(r.units, 2)
  assert.equal(r.value, 150)
})

test('range stats: change, extremes and the deepest fall from a peak', () => {
  const s = rangeStats(series)
  assert.ok(s)
  assert.equal(s.change, 0.5)
  assert.deepEqual(s.high, { date: '2024-03-28', price: 150 })
  assert.deepEqual(s.low, { date: '2024-02-20', price: 80 })
  near(s.maxDrawdown, 1 - 80 / 125)
  assert.equal(rangeStats([{ date: '2024-01-02', price: 100 }]), null)
})

test('range stats: a series that only rises has no drawdown', () => {
  const s = rangeStats([{ date: '2024-01-01', price: 1 }, { date: '2024-01-02', price: 2 }, { date: '2024-01-03', price: 3 }])
  assert.ok(s)
  assert.equal(s.maxDrawdown, 0)
})
