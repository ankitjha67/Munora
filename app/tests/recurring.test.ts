import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { emptyStore } from '../src/lib/types'
import type { Holding, RecurringInvestment, Store } from '../src/lib/types'
import type { PricePoint } from '../src/lib/quotes'
import {
  FREQUENCIES,
  addDays,
  amountOn,
  daysBetween,
  dueDates,
  earlierInstalments,
  isPaused,
  monthlyAmount,
  monthlyInto,
  nextDue,
  pendingDates,
  planFigures,
  planHolding,
  planUnitPrice,
  plansDue,
  recurringStatus,
  recurringTotals,
  removeInstalment,
  setPaused,
  settleDue,
  settlePlan,
  simulate,
} from '../src/lib/recurring'
import { deleteHolding, plansInto, saveHolding } from '../src/lib/holdings'
import { accountFootprint, removeAccount } from '../src/lib/remove'
import { accountBalanceOn } from '../src/lib/selectors'
import { migrateStore } from '../src/lib/migrate'
import { countStore } from '../src/lib/backup'
import { scopedStore } from '../src/lib/profiles'

const near = (a: number | undefined, b: number, eps = 1e-6) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `expected ${a} ~= ${b}`)

const TODAY = '2026-12-31'

function store(): Store {
  const s = emptyStore()
  s.settings.currencyCode = 'USD'
  s.fx = { pivot: 'USD', rates: { USD: 1, INR: 90, GBP: 0.8 }, fetchedAt: Date.now() }
  s.accounts.push(
    { id: 'acc_inv', name: 'Brokerage', type: 'investment', openingBalance: 0, openingDate: '2025-01-01' },
    { id: 'acc_ret', name: 'Provident fund', type: 'retirement', openingBalance: 100000, openingDate: '2025-01-01', balanceHistory: [{ month: '2026-10', balance: 100000 }] },
  )
  return s
}

const plan = (over: Partial<RecurringInvestment> = {}): RecurringInvestment => ({
  id: 'rec_1',
  accountId: 'acc_inv',
  kind: 'security',
  symbol: 'VTI',
  name: 'Vanguard Total Stock Market',
  currency: 'USD',
  amount: 1000,
  amountAsOf: '2026-12-01',
  frequency: 'weekly',
  startDate: '2026-12-01',
  instalments: [],
  createdAt: 1,
  ...over,
})

/** December 2026 with a market holiday on the 8th, a quiet day on the 29th and 30th, and a price for today. */
const DECEMBER: PricePoint[] = [
  { date: '2026-12-01', price: 100 },
  { date: '2026-12-09', price: 125 },
  { date: '2026-12-15', price: 200 },
  { date: '2026-12-22', price: 250 },
  { date: '2026-12-31', price: 300 },
]

test('a monthly plan keeps its day of the month and falls back to the last day of a short month', () => {
  const p = plan({ frequency: 'monthly', startDate: '2026-01-31' })
  assert.deepEqual(dueDates(p, '2026-01-01', '2026-05-31'), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31'])
  assert.deepEqual(dueDates(plan({ frequency: 'monthly', startDate: '2024-01-31' }), '2024-02-01', '2024-03-31'), ['2024-02-29', '2024-03-31'])
})

test('every frequency lands on the right days', () => {
  assert.deepEqual(dueDates(plan({ frequency: 'weekly' }), '2026-12-01', TODAY), ['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29'])
  assert.deepEqual(dueDates(plan({ frequency: 'fortnightly' }), '2026-12-01', TODAY), ['2026-12-01', '2026-12-15', '2026-12-29'])
  assert.deepEqual(dueDates(plan({ frequency: 'quarterly', startDate: '2026-01-15' }), '2026-01-01', TODAY), ['2026-01-15', '2026-04-15', '2026-07-15', '2026-10-15'])
  assert.deepEqual(dueDates(plan({ frequency: 'halfyearly', startDate: '2026-01-15' }), '2026-01-01', TODAY), ['2026-01-15', '2026-07-15'])
  // A start on 29 February moves to the 28th in other years and back in the next leap year.
  assert.deepEqual(dueDates(plan({ frequency: 'yearly', startDate: '2024-02-29' }), '2024-01-01', '2028-12-31'), ['2024-02-29', '2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29'])
})

test('a window far from the start is found without listing the years between', () => {
  // 1 January 2020 and 30 December 2026 are both Wednesdays.
  assert.deepEqual(dueDates(plan({ frequency: 'weekly', startDate: '2020-01-01' }), '2026-12-25', TODAY), ['2026-12-30'])
  assert.deepEqual(dueDates(plan({ frequency: 'monthly', startDate: '2020-03-10' }), '2026-11-01', TODAY), ['2026-11-10', '2026-12-10'])
  assert.deepEqual(dueDates(plan({ frequency: 'yearly', startDate: '2011-06-30' }), '2026-01-01', TODAY), ['2026-06-30'])
  assert.equal(daysBetween('2020-01-01', '2026-12-30') % 7, 0)
})

test('nothing falls before the start, after the end, or inside a pause', () => {
  const monthly = plan({ frequency: 'monthly', startDate: '2020-03-10' })
  assert.deepEqual(dueDates({ ...monthly, endDate: '2026-11-30' }, '2026-11-01', TODAY), ['2026-11-10'])
  assert.deepEqual(dueDates({ ...monthly, pauses: [{ from: '2026-11-01', to: '2026-11-30' }] }, '2026-11-01', TODAY), ['2026-12-10'])
  assert.deepEqual(dueDates({ ...monthly, pauses: [{ from: '2026-12-01' }] }, '2026-11-01', TODAY), ['2026-11-10'])
  assert.deepEqual(dueDates(plan({ startDate: '2027-02-01' }), '2026-01-01', TODAY), [])
  assert.deepEqual(dueDates(monthly, '2026-12-11', '2026-12-31'), [])
})

test('the next instalment and the status of a plan', () => {
  const monthly = plan({ frequency: 'monthly', startDate: '2026-01-05' })
  assert.equal(nextDue(monthly, TODAY), '2027-01-05')
  assert.equal(nextDue(monthly, '2026-12-04'), '2026-12-05')
  // The day itself is not "next".
  assert.equal(nextDue(monthly, '2026-12-05'), '2027-01-05')
  assert.equal(nextDue(plan({ frequency: 'yearly', startDate: '2026-12-30' }), TODAY), '2027-12-30')
  assert.equal(nextDue(plan({ startDate: '2028-03-01' }), TODAY), '2028-03-01')
  assert.equal(nextDue({ ...monthly, endDate: TODAY }, TODAY), undefined)
  assert.equal(nextDue({ ...monthly, pauses: [{ from: '2026-12-10' }] }, TODAY), undefined)

  assert.equal(recurringStatus(monthly, TODAY), 'active')
  assert.equal(recurringStatus({ ...monthly, pauses: [{ from: '2026-12-10' }] }, TODAY), 'paused')
  assert.equal(recurringStatus({ ...monthly, endDate: '2026-12-30' }, TODAY), 'ended')
  assert.equal(recurringStatus({ ...monthly, endDate: TODAY }, TODAY), 'active')
  assert.equal(recurringStatus(plan({ startDate: '2027-01-01' }), TODAY), 'upcoming')
})

test('a yearly step-up counts anniversaries forwards and backwards from the stated amount', () => {
  const p = plan({ frequency: 'monthly', startDate: '2022-01-10', amount: 15000, amountAsOf: TODAY, stepUp: 0.1 })
  assert.equal(amountOn(p, TODAY), 15000)
  assert.equal(amountOn(p, '2027-01-09'), 15000)
  assert.equal(amountOn(p, '2027-01-10'), 16500)
  assert.equal(amountOn(p, '2028-01-10'), 18150)
  // Four anniversaries back: 15000 / 1.1^4.
  assert.equal(amountOn(p, '2022-06-10'), 10245.2)
  assert.equal(amountOn(p, '2023-01-10'), 11269.72)
  assert.equal(amountOn({ ...p, stepUp: undefined }, '2022-06-10'), 15000)
  // A plan that starts later than its amount was stated for steps up from the start.
  const later = plan({ frequency: 'monthly', startDate: '2027-03-01', amount: 500, amountAsOf: TODAY, stepUp: 0.05 })
  assert.equal(amountOn(later, '2027-03-01'), 500)
  assert.equal(amountOn(later, '2028-03-01'), 525)
})

test('an instalment buys at the first price on or after its day, and never at today\'s', () => {
  const sim = simulate(plan(), DECEMBER, '2026-12-01', TODAY, TODAY)
  assert.deepEqual(
    sim.instalments.map((i) => [i.date, i.pricedOn, i.price, i.units, i.amount]),
    [
      ['2026-12-01', '2026-12-01', 100, 10, 1000],
      ['2026-12-08', '2026-12-09', 125, 8, 1000],
      ['2026-12-15', '2026-12-15', 200, 5, 1000],
      ['2026-12-22', '2026-12-22', 250, 4, 1000],
    ],
  )
  // The 29th can only be priced with today's figure, which is not final.
  assert.deepEqual(sim.waiting, ['2026-12-29'])
  assert.deepEqual(sim.unpriced, [])
  // A day later that price is yesterday's and the instalment goes through.
  const next = simulate(plan(), DECEMBER, '2026-12-23', '2027-01-01', '2027-01-01')
  assert.deepEqual(next.instalments.map((i) => [i.date, i.pricedOn, i.units]), [['2026-12-29', '2026-12-31', 3.33333333]])
  assert.deepEqual(next.waiting, [])
})

test('dates the history cannot price are left out, and everything after an unpublished price waits', () => {
  const p = plan({ startDate: '2026-11-03' })
  // History begins on 1 December: 3, 10 and 17 November are more than ten days short of it.
  const sim = simulate(p, DECEMBER, p.startDate, TODAY, TODAY)
  assert.deepEqual(sim.unpriced, ['2026-11-03', '2026-11-10', '2026-11-17'])
  assert.deepEqual(sim.instalments.map((i) => [i.date, i.pricedOn]), [
    ['2026-11-24', '2026-12-01'],
    ['2026-12-01', '2026-12-01'],
    ['2026-12-08', '2026-12-09'],
    ['2026-12-15', '2026-12-15'],
    ['2026-12-22', '2026-12-22'],
  ])
  assert.deepEqual(sim.waiting, ['2026-12-29'])
  // No history at all: nothing is bought and nothing is written off.
  const blank = simulate(plan(), [], '2026-12-01', TODAY, TODAY)
  assert.equal(blank.instalments.length, 0)
  assert.equal(blank.unpriced.length, 0)
  assert.equal(blank.waiting.length, 5)
  // Bad prices in the feed are ignored, not bought at.
  const dirty = simulate(plan(), [{ date: '2026-12-01', price: 0 }, { date: '2026-12-02', price: Number.NaN }, { date: '2026-12-03', price: 50 }], '2026-12-01', '2026-12-05', TODAY)
  assert.deepEqual(dirty.instalments.map((i) => [i.pricedOn, i.units]), [['2026-12-03', 20]])
})

test('metal is bought in the holding\'s own weight and purity, a fixed contribution at face value', () => {
  // 3110.34768 an ounce is 100 a gram of pure gold, and 91.67 a gram of 22 karat.
  const gold = plan({ kind: 'metal', symbol: 'XAU', name: 'Gold', unit: 'g', purity: 1, frequency: 'monthly' })
  const sim = simulate(gold, [{ date: '2026-12-01', price: 3110.34768 }], '2026-12-01', TODAY, TODAY)
  near(sim.instalments[0].units, 10, 1e-6)
  near(sim.instalments[0].price, 100, 1e-6)
  const k22 = simulate({ ...gold, purity: 22 / 24 }, [{ date: '2026-12-01', price: 3110.34768 }], '2026-12-01', TODAY, TODAY)
  near(k22.instalments[0].units, 10 / (22 / 24), 1e-6)

  const fixed = plan({ kind: 'cash', symbol: '', name: 'Provident fund', frequency: 'monthly', startDate: '2026-10-31', amount: 12000 })
  const cash = simulate(fixed, [], fixed.startDate, TODAY, TODAY)
  // No price to wait for, so the one due today counts too.
  assert.deepEqual(cash.instalments.map((i) => [i.date, i.units, i.price]), [['2026-10-31', 12000, 1], ['2026-11-30', 12000, 1], ['2026-12-31', 12000, 1]])
  assert.deepEqual(cash.waiting, [])
})

test('settling starts the holding, adds units and cost, and is safe to run again', () => {
  const s = store()
  s.recurring = [plan()]
  const first = settleDue(s, new Map([['rec_1', DECEMBER]]), TODAY).get('rec_1')!
  assert.equal(first.added.length, 4)
  assert.deepEqual(first.waiting, ['2026-12-29'])

  const p = s.recurring[0]
  const h = planHolding(s, p)!
  assert.equal(s.holdings!.length, 1)
  assert.equal(p.holdingId, h.id)
  assert.equal(h.quantity, 27)
  assert.equal(h.costBasis, 4000)
  assert.equal(h.currency, 'USD')
  assert.equal(h.symbol, 'VTI')
  // The latest known price stands in until a live quote arrives.
  assert.equal(h.price, 300)
  assert.equal(p.settledThrough, '2026-12-22')
  assert.equal(p.instalments.length, 4)
  // The account's balance follows its holdings: 27 units at 300.
  assert.equal(accountBalanceOn(s, s.accounts[0], TODAY), 8100)
  assert.equal(planUnitPrice(s, p), 300)

  const again = settleDue(s, new Map([['rec_1', DECEMBER]]), TODAY).get('rec_1')!
  assert.equal(again.added.length, 0)
  assert.equal(h.quantity, 27)
  assert.equal(p.instalments.length, 4)

  const nextDay = settleDue(s, new Map([['rec_1', DECEMBER]]), '2027-01-01').get('rec_1')!
  assert.deepEqual(nextDay.added.map((i) => i.date), ['2026-12-29'])
  assert.equal(h.quantity, 30.33333333)
  assert.equal(h.costBasis, 5000)
  assert.equal(p.settledThrough, '2026-12-29')
  assert.deepEqual(pendingDates(p, '2027-01-01'), [])
  assert.deepEqual(plansDue(s, '2027-01-01'), [])
  assert.deepEqual(plansDue(s, '2027-01-05').map((x) => x.id), ['rec_1'])
})

test('settling adds to a holding that is already there and leaves an unknown cost unknown', () => {
  const s = store()
  const existing: Holding = { id: 'hld_vti', accountId: 'acc_inv', kind: 'security', symbol: 'VTI', name: 'VTI', quantity: 50, currency: 'USD', price: 280 }
  s.holdings = [existing]
  // Entered as it stands: everything up to the 21st is already in the 50 units.
  s.recurring = [plan({ settledThrough: '2026-12-21' })]
  const r = settlePlan(s, 'rec_1', DECEMBER, TODAY)
  assert.deepEqual(r.added.map((i) => i.date), ['2026-12-22'])
  assert.equal(s.holdings.length, 1)
  assert.equal(existing.quantity, 54)
  assert.equal(existing.costBasis, undefined)
  // Its own live price is kept.
  assert.equal(existing.price, 280)
  assert.equal(s.recurring[0].holdingId, 'hld_vti')

  // With a cost on record the instalment is added to it.
  const t = store()
  t.holdings = [{ ...existing, quantity: 50, costBasis: 9000 }]
  t.recurring = [plan({ settledThrough: '2026-12-21' })]
  settlePlan(t, 'rec_1', DECEMBER, TODAY)
  assert.equal(t.holdings[0].costBasis, 10000)
})

test('settling refuses to mix currencies and to guess without prices', () => {
  const s = store()
  s.holdings = [{ id: 'hld_vti', accountId: 'acc_inv', kind: 'security', symbol: 'VTI', name: 'VTI', quantity: 50, currency: 'GBP', costBasis: 100, price: 2 }]
  s.recurring = [plan()]
  const r = settlePlan(s, 'rec_1', DECEMBER, TODAY)
  assert.equal(r.problem, 'currency')
  assert.equal(s.holdings[0].quantity, 50)
  assert.equal(s.recurring[0].instalments.length, 0)
  assert.equal(s.recurring[0].settledThrough, undefined)

  // A priced plan with no history in hand is skipped entirely.
  const t = store()
  t.recurring = [plan()]
  assert.equal(settleDue(t, new Map(), TODAY).size, 0)
  assert.equal(t.holdings, undefined)

  // A plan whose account is gone changes nothing.
  const u = store()
  u.recurring = [plan({ accountId: 'acc_gone' })]
  assert.equal(settlePlan(u, 'rec_1', DECEMBER, TODAY).problem, 'no-account')
  assert.equal(settlePlan(u, 'rec_missing', DECEMBER, TODAY).added.length, 0)
})

test('a fixed contribution raises the value of an account tracked by value', () => {
  const s = store()
  s.recurring = [plan({ id: 'rec_pf', accountId: 'acc_ret', kind: 'cash', symbol: '', name: 'Provident fund', frequency: 'monthly', startDate: '2026-11-05', amount: 12000 })]
  const r = settleDue(s, new Map(), TODAY).get('rec_pf')!
  assert.deepEqual(r.added.map((i) => i.date), ['2026-11-05', '2026-12-05'])
  const pf = s.accounts[1]
  assert.deepEqual(pf.balanceHistory, [
    { month: '2026-10', balance: 100000 },
    { month: '2026-11', balance: 112000 },
    { month: '2026-12', balance: 124000 },
  ])
  assert.equal(accountBalanceOn(s, pf, TODAY), 124000)
  assert.equal(s.holdings, undefined)
  // A value typed afterwards is the truth, and the next contribution builds on it.
  pf.balanceHistory!.find((p) => p.month === '2026-12')!.balance = 126500
  settleDue(s, new Map(), '2027-01-05')
  assert.equal(accountBalanceOn(s, pf, '2027-01-05'), 138500)
})

test('a fixed contribution into an account that lists its positions is added as cash', () => {
  const s = store()
  s.holdings = [{ id: 'hld_vti', accountId: 'acc_inv', kind: 'security', symbol: 'VTI', name: 'VTI', quantity: 10, currency: 'USD', price: 300 }]
  s.recurring = [plan({ id: 'rec_c', kind: 'cash', symbol: '', name: 'Payroll contribution', frequency: 'monthly', startDate: '2026-12-15', amount: 500 })]
  settleDue(s, new Map(), TODAY)
  const cash = s.holdings.find((h) => h.kind === 'cash')!
  assert.equal(cash.quantity, 500)
  assert.equal(cash.costBasis, undefined)
  assert.equal(accountBalanceOn(s, s.accounts[0], TODAY), 3500)
  assert.equal(planUnitPrice(s, s.recurring[0]), 1)
})

test('pausing skips the instalments inside the pause for good', () => {
  const s = store()
  s.recurring = [plan({ frequency: 'monthly', startDate: '2026-01-05', settledThrough: '2026-11-05' })]
  const p = s.recurring[0]
  setPaused(s, 'rec_1', true, '2026-11-20')
  assert.equal(isPaused(p), true)
  assert.deepEqual(pendingDates(p, TODAY), [])
  assert.equal(monthlyAmount(p, TODAY), 0)
  // Pausing twice is one pause.
  setPaused(s, 'rec_1', true, '2026-11-25')
  assert.deepEqual(p.pauses, [{ from: '2026-11-20' }])

  setPaused(s, 'rec_1', false, '2026-12-20')
  assert.equal(isPaused(p), false)
  assert.deepEqual(p.pauses, [{ from: '2026-11-20', to: '2026-12-19' }])
  // The instalment of 5 December fell inside the pause and is not bought after resuming.
  assert.deepEqual(pendingDates(p, TODAY), [])
  assert.equal(nextDue(p, TODAY), '2027-01-05')
  assert.equal(monthlyAmount(p, TODAY), 1000)

  // Paused and resumed on the same day: nothing was skipped.
  setPaused(s, 'rec_1', true, TODAY)
  setPaused(s, 'rec_1', false, TODAY)
  assert.deepEqual(p.pauses, [{ from: '2026-11-20', to: '2026-12-19' }])
  const q = plan({ id: 'rec_2' })
  s.recurring.push(q)
  setPaused(s, 'rec_2', true, TODAY)
  setPaused(s, 'rec_2', false, TODAY)
  assert.equal(s.recurring[1].pauses, undefined)
})

test('removing an instalment takes its units and cost back out, once', () => {
  const s = store()
  s.recurring = [plan()]
  settleDue(s, new Map([['rec_1', DECEMBER]]), TODAY)
  const h = planHolding(s, s.recurring[0])!
  assert.equal(removeInstalment(s, 'rec_1', '2026-12-08', TODAY), true)
  assert.equal(h.quantity, 19)
  assert.equal(h.costBasis, 3000)
  assert.equal(s.recurring[0].instalments.length, 3)
  assert.equal(accountBalanceOn(s, s.accounts[0], TODAY), 5700)
  assert.equal(removeInstalment(s, 'rec_1', '2026-12-08', TODAY), false)
  // It is not bought again on the next run.
  settleDue(s, new Map([['rec_1', DECEMBER]]), TODAY)
  assert.equal(h.quantity, 19)

  // An estimate from before tracking never touched the holding.
  s.recurring[0].instalments.unshift({ date: '2026-11-24', amount: 1000, units: 10, price: 100, pricedOn: '2026-11-24', earlier: true })
  assert.equal(removeInstalment(s, 'rec_1', '2026-11-24', TODAY), true)
  assert.equal(h.quantity, 19)

  // A fixed contribution comes back out of the account's value.
  const t = store()
  t.recurring = [plan({ id: 'rec_pf', accountId: 'acc_ret', kind: 'cash', symbol: '', name: 'PF', frequency: 'monthly', startDate: '2026-11-05', amount: 12000 })]
  settleDue(t, new Map(), TODAY)
  removeInstalment(t, 'rec_pf', '2026-12-05', TODAY)
  assert.equal(accountBalanceOn(t, t.accounts[1], TODAY), 112000)
})

test('earlier instalments are estimates that count in the figures only', () => {
  const p = plan()
  const sim = earlierInstalments(p, DECEMBER, TODAY)
  assert.equal(sim.instalments.length, 4)
  assert.ok(sim.instalments.every((i) => i.earlier === true))
  const figures = planFigures({ instalments: sim.instalments }, 300, TODAY)
  assert.equal(figures.count, 4)
  assert.equal(figures.earlier, 4)
  assert.equal(figures.invested, 4000)
  assert.equal(figures.units, 27)
  assert.equal(figures.value, 8100)
  assert.equal(figures.gain, 4100)
  near(figures.gainPct, 1.025)
  assert.equal(figures.first, '2026-12-01')
  assert.equal(figures.last, '2026-12-22')
  // Doubling inside a month has no yearly rate worth printing, so none is given.
  assert.equal(figures.annualized, undefined)
})

test('an instalment too recent to have a close is estimated at the current price, so what was put in is complete', () => {
  const p = plan()
  // The instalment of the 29th has only today's price to go on, which is not a close.
  const without = earlierInstalments(p, DECEMBER, TODAY)
  assert.deepEqual(without.waiting, ['2026-12-29'])
  assert.equal(without.instalments.length, 4)

  const withNow = earlierInstalments(p, DECEMBER, TODAY, 320)
  assert.deepEqual(withNow.waiting, [])
  assert.equal(withNow.instalments.length, 5)
  assert.deepEqual(withNow.instalments[4], { date: '2026-12-29', amount: 1000, units: 3.125, price: 320, pricedOn: TODAY, earlier: true })
  // The ones with a close keep it.
  assert.deepEqual(withNow.instalments.slice(0, 4), without.instalments)
  assert.equal(planFigures({ instalments: withNow.instalments }, 320, TODAY).invested, 5000)

  // Something that is not a price estimates nothing.
  for (const bad of [0, -5, NaN, Infinity]) assert.deepEqual(earlierInstalments(p, DECEMBER, TODAY, bad), without)
  // Dates the history has nothing for stay out either way: no price can be guessed for them.
  const old = plan({ startDate: '2026-10-06' })
  const sim = earlierInstalments(old, DECEMBER, TODAY, 320)
  assert.ok(sim.unpriced.length > 0 && sim.unpriced.every((d) => d < '2026-12-01'))
  assert.ok(sim.instalments.every((i) => i.date >= '2026-11-24'), 'only dates the history reaches, give or take the allowed gap')
})

test('the yearly return is the money-weighted one', () => {
  // 1000 a year ago, worth 1100 today: ten percent.
  near(planFigures({ instalments: [{ date: '2025-12-31', amount: 1000, units: 10, price: 100, pricedOn: '2025-12-31' }] }, 110, TODAY).annualized, 0.1, 1e-6)
  // A flat price returns nothing however many instalments there were.
  const flat = planFigures({ instalments: dueDates(plan({ frequency: 'monthly', startDate: '2026-01-10' }), '2026-01-01', TODAY).map((date) => ({ date, amount: 500, units: 5, price: 100, pricedOn: date })) }, 100, TODAY)
  assert.equal(flat.count, 12)
  assert.equal(flat.invested, 6000)
  near(flat.annualized, 0, 1e-6)
  // No price: what went in is known, what it is worth is not.
  const blind = planFigures({ instalments: [{ date: '2025-12-31', amount: 1000, units: 10, price: 100, pricedOn: '2025-12-31' }] }, undefined, TODAY)
  assert.equal(blind.invested, 1000)
  assert.equal(blind.value, undefined)
  assert.equal(blind.annualized, undefined)
  // Under a month of history a yearly rate would be noise.
  assert.equal(planFigures({ instalments: [{ date: '2026-12-10', amount: 1000, units: 10, price: 100, pricedOn: '2026-12-10' }] }, 110, TODAY).annualized, undefined)
  assert.deepEqual(planFigures({ instalments: [] }, 110, TODAY), { count: 0, earlier: 0, invested: 0, units: 0, first: undefined, last: undefined })
})

test('the monthly total converts every running plan to the base currency', () => {
  const s = store()
  s.recurring = [
    plan({ id: 'a', frequency: 'monthly', startDate: '2026-01-05', amount: 300 }),
    plan({ id: 'b', frequency: 'weekly', amount: 100 }),
    plan({ id: 'c', frequency: 'monthly', startDate: '2026-01-05', amount: 9000, currency: 'INR' }),
    plan({ id: 'd', frequency: 'monthly', startDate: '2026-01-05', amount: 700, pauses: [{ from: '2026-12-01' }] }),
    plan({ id: 'e', frequency: 'monthly', startDate: '2027-02-01', amount: 800 }),
    plan({ id: 'f', frequency: 'monthly', startDate: '2026-01-05', amount: 50, currency: 'XYZ' }),
    plan({ id: 'g', frequency: 'yearly', startDate: '2026-04-01', amount: 1200, accountId: 'acc_ret' }),
  ]
  const totals = recurringTotals(s, TODAY)
  // 300 + 100 x 52 / 12 + 9000 / 90 + 1200 / 12.
  near(totals.monthly, 300 + (100 * 52) / 12 + 100 + 100, 1e-9)
  // Five are running: the paused one and the one that has not started are not.
  assert.equal(totals.running, 5)
  assert.equal(totals.unconverted, 1)
  near(monthlyInto(s, ['acc_ret'], TODAY), 100, 1e-9)
  near(monthlyInto(s, [], TODAY), 0, 1e-9)
  assert.deepEqual(recurringTotals(emptyStore(), TODAY), { monthly: 0, running: 0, unconverted: 0 })
})

test('removing an account or a holding takes its recurring investments along, and moving a holding moves them', () => {
  const s = store()
  s.holdings = [{ id: 'hld_vti', accountId: 'acc_inv', kind: 'security', symbol: 'VTI', name: 'VTI', quantity: 5, currency: 'USD', price: 300 }]
  s.recurring = [plan({ holdingId: 'hld_vti' }), plan({ id: 'rec_pf', accountId: 'acc_ret', kind: 'cash', symbol: '', name: 'PF' })]
  assert.equal(accountFootprint(s, 'acc_inv').recurring, 1)
  assert.equal(countStore(s).recurring, 2)
  assert.deepEqual(plansInto(s, 'hld_vti').map((p) => p.id), ['rec_1'])

  // One person's view holds only what is in their accounts.
  s.profiles.push({ id: 'prof_b', name: 'B', color: '#000000' })
  s.accounts[1].profileId = 'prof_b'
  assert.deepEqual(scopedStore(s, 'prof_b').recurring!.map((p) => p.id), ['rec_pf'])

  saveHolding(s, { ...s.holdings[0], accountId: 'acc_ret' }, '2026-12')
  assert.equal(s.recurring[0].accountId, 'acc_ret')

  const t = structuredClone(s)
  deleteHolding(t, 'hld_vti', '2026-12')
  assert.deepEqual(t.recurring!.map((p) => p.id), ['rec_pf'])

  removeAccount(s, 'acc_ret')
  assert.deepEqual(s.recurring, [])
})

test('a plan recorded before its holding is tied to the holding once that is entered', () => {
  const s = store()
  // "I will enter the holding myself": the plan has no holding yet.
  s.recurring = [plan({ instalments: [{ date: '2026-12-01', amount: 1000, units: 10, price: 100, pricedOn: '2026-12-01', earlier: true }], settledThrough: TODAY })]
  assert.equal(planHolding(s, s.recurring[0]), undefined)
  assert.equal(planUnitPrice(s, s.recurring[0]), undefined)

  // The same fund in another account is somebody else's, and a hand-priced one has no feed to buy at.
  saveHolding(s, { id: 'hld_other', accountId: 'acc_ret', kind: 'security', symbol: 'VTI', name: 'VTI', quantity: 1, currency: 'USD', price: 300 }, '2026-12')
  saveHolding(s, { id: 'hld_hand', accountId: 'acc_inv', kind: 'security', symbol: 'VTI', name: 'By hand', quantity: 1, currency: 'USD', price: 300, manualPrice: true }, '2026-12')
  assert.equal(s.recurring[0].holdingId, undefined)
  assert.deepEqual(plansInto(s, 'hld_other'), [])
  assert.deepEqual(plansInto(s, 'hld_hand'), [])

  saveHolding(s, { id: 'hld_vti', accountId: 'acc_inv', kind: 'security', symbol: 'VTI', name: 'VTI', quantity: 12, currency: 'USD', price: 300 }, '2026-12')
  assert.equal(s.recurring[0].holdingId, 'hld_vti', 'tied from here on')
  assert.deepEqual(plansInto(s, 'hld_vti').map((p) => p.id), ['rec_1'])
  assert.equal(planUnitPrice(s, s.recurring[0]), 300)
  // What the user typed as the holding is theirs: tying the plan adds nothing to it.
  assert.equal(s.holdings!.find((h) => h.id === 'hld_vti')!.quantity, 12)

  // From here on the plan follows the holding: into another account, and out with it.
  saveHolding(s, { ...s.holdings!.find((h) => h.id === 'hld_vti')!, accountId: 'acc_ret' }, '2026-12')
  assert.equal(s.recurring[0].accountId, 'acc_ret')
  deleteHolding(s, 'hld_vti', '2026-12')
  assert.deepEqual(s.recurring, [])
})

test('a plan known only by what it buys still follows its holding when that moves or goes', () => {
  // A file written by hand, or by a version that did not tie the two: no holdingId.
  const fresh = () => {
    const s = store()
    s.holdings = [{ id: 'hld_vti', accountId: 'acc_inv', kind: 'security', symbol: 'VTI', name: 'VTI', quantity: 5, currency: 'USD', price: 300 }]
    s.recurring = [plan(), plan({ id: 'rec_other', symbol: 'VXUS' })]
    return s
  }
  const moved = fresh()
  assert.deepEqual(plansInto(moved, 'hld_vti').map((p) => p.id), ['rec_1'])
  saveHolding(moved, { ...moved.holdings![0], accountId: 'acc_ret' }, '2026-12')
  assert.deepEqual(moved.recurring!.map((p) => [p.id, p.accountId, p.holdingId]), [['rec_1', 'acc_ret', 'hld_vti'], ['rec_other', 'acc_inv', undefined]])

  const gone = fresh()
  deleteHolding(gone, 'hld_vti', '2026-12')
  assert.deepEqual(gone.recurring!.map((p) => p.id), ['rec_other'], 'only the plan that bought into it goes')
})

test('a metal holding counted in another unit restates what its plan has bought', () => {
  const s = store()
  // Ten grams of 24K gold at 100 a gram, bought by one instalment of 1,000.
  const gold: Holding = { id: 'hld_au', accountId: 'acc_inv', kind: 'metal', symbol: 'XAU', name: 'Gold', quantity: 10, unit: 'g', purity: 1, currency: 'USD', price: 100 * 31.1034768 }
  s.holdings = [gold]
  s.recurring = [plan({ kind: 'metal', symbol: 'XAU', name: 'Gold', unit: 'g', purity: 1, holdingId: 'hld_au', instalments: [{ date: '2026-12-01', amount: 1000, units: 10, price: 100, pricedOn: '2026-12-01' }], settledThrough: TODAY })]
  const before = planFigures(s.recurring[0], planUnitPrice(s, s.recurring[0]), TODAY)
  near(before.value, 1000, 1e-6)

  // The owner now counts it in troy ounces of 22K, and types the quantity that way.
  const ounces = 10 / 31.1034768 / (22 / 24)
  saveHolding(s, { ...gold, unit: 'oz', purity: 22 / 24, quantity: ounces }, '2026-12')
  const p = s.recurring[0]
  assert.equal(p.unit, 'oz')
  assert.equal(p.purity, 22 / 24)
  near(p.instalments[0].units, ounces, 1e-7)
  near(p.instalments[0].units * p.instalments[0].price, 1000, 1e-4)
  // Worth the same as before the change: only the unit of count moved.
  const after = planFigures(p, planUnitPrice(s, p), TODAY)
  near(after.value, 1000, 1e-4)
  near(after.units, ounces, 1e-7)
  assert.equal(planHolding(s, p)!.id, 'hld_au')

  // Saving it again with nothing changed restates nothing.
  const snapshot = structuredClone(p.instalments)
  saveHolding(s, { ...s.holdings![0] }, '2026-12')
  assert.deepEqual(s.recurring[0].instalments, snapshot)
})

test('a stored plan with broken fields is repaired or dropped on load', () => {
  const s = store() as unknown as Record<string, unknown>
  const good = plan({ holdingId: 'hld_gone', settledThrough: 'yesterday', stepUp: 7, pauses: [{ from: '2026-12-01' }, { from: 'never' }] })
  ;(good as unknown as Record<string, unknown>).amountAsOf = 12
  good.instalments = [
    { date: '2026-12-08', amount: 1000, units: 8, price: 125, pricedOn: '2026-12-09' },
    { date: '2026-12-01', amount: 1000, units: 10, price: 100, pricedOn: 'x' },
    { date: 'bad', amount: 1000, units: 8, price: 125, pricedOn: '2026-12-09' },
    { date: '2026-12-15', amount: Number.NaN, units: 8, price: 125, pricedOn: '2026-12-15' },
  ]
  s.recurring = [
    good,
    null,
    'text',
    { ...plan({ id: 'no_account' }), accountId: 'acc_gone' },
    { ...plan({ id: 'neg' }), amount: -5 },
    { ...plan({ id: 'daily' }), frequency: 'daily' },
    { ...plan({ id: 'kind' }), kind: 'bond' },
    { ...plan({ id: 'date' }), startDate: '2026-13-40' },
    { ...plan({ id: 'rec_ok' }), instalments: 'none' },
  ]
  const out = migrateStore(s)
  assert.ok(out.ok)
  const kept = out.store.recurring!
  assert.deepEqual(kept.map((p) => p.id), ['rec_1', 'rec_ok'])
  const p = kept[0]
  assert.equal(p.holdingId, undefined)
  assert.equal(p.settledThrough, undefined)
  assert.equal(p.stepUp, undefined)
  assert.equal(p.amountAsOf, p.startDate)
  assert.deepEqual(p.pauses, [{ from: '2026-12-01' }])
  assert.deepEqual(p.instalments.map((i) => [i.date, i.pricedOn]), [['2026-12-01', '2026-12-01'], ['2026-12-08', '2026-12-09']])
  assert.deepEqual(kept[1].instalments, [])
  // A store without the list keeps not having one.
  const bare = migrateStore(store())
  assert.ok(bare.ok && bare.store.recurring === undefined)
})

// The migration keeps its own list of what a plan may be, so that it stands on its own.
// This ties that list to what the app can create.
test('every schedule and every kind of plan the app can create survives a save and a load', () => {
  const s = store()
  const kinds: RecurringInvestment['kind'][] = ['security', 'crypto', 'metal', 'mf', 'cash']
  s.recurring = [
    ...FREQUENCIES.map((f) => plan({ id: `rec_${f.key}`, frequency: f.key })),
    ...kinds.map((kind) => plan({ id: `rec_kind_${kind}`, kind, symbol: kind === 'cash' ? '' : 'X' })),
  ]
  const out = migrateStore(JSON.parse(JSON.stringify(s)))
  assert.ok(out.ok)
  assert.deepEqual(out.store.recurring!.map((p) => p.id), s.recurring.map((p) => p.id))
  assert.equal(FREQUENCIES.length, 6, 'a schedule added to the app must be added to the migration as well')
})

test('day arithmetic does not depend on the time zone or on daylight saving', () => {
  assert.equal(addDays('2026-03-07', 1), '2026-03-08')
  assert.equal(addDays('2026-03-08', 1), '2026-03-09')
  assert.equal(addDays('2026-11-01', 1), '2026-11-02')
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(addDays('2024-03-01', -1), '2024-02-29')
  assert.equal(daysBetween('2026-03-01', '2026-04-01'), 31)
  assert.equal(daysBetween('2026-10-25', '2026-11-08'), 14)
})
