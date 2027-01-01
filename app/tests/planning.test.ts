import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import type { Plan, Store } from '../src/lib/types'
import { buildDemoStore } from '../src/lib/seed'
import { computeFire, fireNumber, projectSeries, yearsToTarget } from '../src/lib/fire'
import { defaultPlanReturn, planProgress, planSeries, plansSaved } from '../src/lib/plans'
import { accountBalanceOn, balanceToBase } from '../src/lib/selectors'
import { todayISO } from '../src/lib/dates'

const near = (a: number, b: number, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not within ${tolerance} of ${b}`)

const fire = (over: Partial<Parameters<typeof computeFire>[0]> = {}) =>
  computeFire({ annualExpenses: 40000, annualIncome: 100000, annualSavings: 60000, investable: 200000, withdrawalRate: 0.04, realReturn: 0.05, ...over })

test('with no spending figure there is no target, not an instant "reached"', () => {
  const r = fire({ annualExpenses: 0 })
  assert.equal(r.status, 'no-spending')
  assert.equal(r.yearsToFire, null)
  assert.equal(r.progress, 0)
})

test('the target is the spending divided by the withdrawal rate', () => {
  assert.equal(fireNumber(40000, 0.04), 1_000_000)
  assert.equal(fire().fireNumber, 1_000_000)
  near(fireNumber(35000, 0.035), 1_000_000, 1e-6)
})

test('progress and years are measured on the same investable assets', () => {
  const r = fire({ investable: 250000 })
  near(r.progress, 0.25)
  assert.equal(r.status, 'on-track')
  assert.equal(r.yearsToFire, yearsToTarget(250000, 60000, 0.05, 1_000_000))
  assert.equal(fire({ investable: 1_200_000 }).status, 'reached')
  assert.equal(fire({ investable: 1_200_000 }).progress, 1)
})

test('savings are what is actually set aside, not income less the planned spending', () => {
  // Earning 100k, spending 80k now, planning to live on 40k later: 20k a year is saved.
  const r = fire({ annualSavings: 20000 })
  assert.equal(r.annualSavings, 20000)
  near(r.savingsRate, 0.2)
  assert.equal(fire({ annualSavings: -5000 }).annualSavings, 0)
})

test('a 0% return is a real assumption, and with no saving it never arrives', () => {
  assert.equal(yearsToTarget(100, 0, 0, 1000), null)
  assert.equal(fire({ realReturn: 0, annualSavings: 0 }).status, 'out-of-reach')
  // 0% return, 100k a year saved, 800k to go: eight years.
  assert.equal(fire({ realReturn: 0, annualSavings: 100000 }).yearsToFire, 8)
})

test('the projection starts at today and compounds yearly', () => {
  const s = projectSeries(1000, 100, 0.1, 2)
  assert.deepEqual(s, [
    { year: 0, value: 1000 },
    { year: 1, value: 1200 },
    { year: 2, value: 1420 },
  ])
})

function storeWithPlan(patch: Partial<Plan> = {}, settings: Partial<Store['settings']> = {}): { store: Store; plan: Plan } {
  const store = buildDemoStore()
  Object.assign(store.settings, settings)
  const plan: Plan = { id: 'plan_t', name: 'Test', kind: 'wealth', targetAmount: 100000, accountIds: [], funds: [], createdAt: 0, ...patch }
  store.plans = [plan]
  return { store, plan }
}

test('a goal without its own return grows at the planning return with inflation added back', () => {
  const a = storeWithPlan({}, { expectedReturn: 0.05, inflationRate: 0.02 })
  near(defaultPlanReturn(a.store), 1.05 * 1.02 - 1)
  near(planProgress(a.store, a.plan, new Map()).rate, 0.071)
  const b = storeWithPlan({}, { expectedReturn: 0.05, inflationRate: undefined })
  near(defaultPlanReturn(b.store), 0.05)
  const c = storeWithPlan({ expectedReturn: 0.09 }, { expectedReturn: 0.05, inflationRate: 0.02 })
  near(planProgress(c.store, c.plan, new Map()).rate, 0.09)
})

test('a fund marked to its NAV is converted from rupees into the base currency', () => {
  const { store, plan } = storeWithPlan({ funds: [{ code: 1, name: 'Fund', invested: 1000, units: 100 }] })
  assert.equal(store.settings.currencyCode, 'USD')
  const inr = store.fx!.rates.INR
  const usd = store.fx!.rates.USD
  const p = planProgress(store, plan, new Map([[1, 880]]))
  // 100 units at a NAV of 880 rupees is 88,000 rupees.
  near(p.fundValues[0].value, (88000 / inr) * usd, 1e-6)
  assert.equal(p.fundValues[0].marked, true)
  near(p.fromFunds, p.fundValues[0].value)
  assert.ok(p.fromFunds < 5000, 'rupees must not be read as dollars')
})

test('a rupee base needs no conversion, and a missing rate falls back to the amount invested', () => {
  const inrBase = storeWithPlan({ funds: [{ code: 1, invested: 50000, units: 100 }] }, { currencyCode: 'INR' })
  assert.equal(planProgress(inrBase.store, inrBase.plan, new Map([[1, 880]])).fundValues[0].value, 88000)

  const noRate = storeWithPlan({ funds: [{ code: 1, invested: 1000, units: 100 }] })
  delete noRate.store.fx!.rates.INR
  const f = planProgress(noRate.store, noRate.plan, new Map([[1, 880]])).fundValues[0]
  assert.equal(f.value, 1000)
  assert.equal(f.marked, false)
  assert.equal(f.noRate, true)
  assert.equal(f.gain, undefined)
})

test('the chart always ends on the target month', () => {
  for (const months of [1, 7, 47, 48, 49, 100, 361]) {
    const { store, plan } = storeWithPlan({ monthlyContribution: 500 })
    const p = { ...planProgress(store, plan, new Map()), monthsLeft: months, current: 1000 }
    const s = planSeries(p, 0.06, '2026-03-15')
    assert.equal(s[0].month, '2026-03')
    const last = s[s.length - 1]
    const total = 2026 * 12 + 2 + months
    assert.equal(last.month, `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`, `${months} months`)
    assert.ok(s.length <= 50, `${months} months gave ${s.length} points`)
    assert.equal(new Set(s.map((x) => x.month)).size, s.length, 'no month appears twice')
  }
})

test('an account that funds two goals is counted once in the combined total', () => {
  const store = buildDemoStore()
  const today = todayISO()
  const [a, b] = store.accounts.filter((x) => !x.hidden && x.type === 'savings' || x.type === 'investment').slice(0, 2)
  assert.ok(a && b)
  const value = (id: string) => {
    const acc = store.accounts.find((x) => x.id === id)!
    return balanceToBase(store, acc, accountBalanceOn(store, acc, today))
  }
  const mk = (id: string, accountIds: string[], funds: Plan['funds'] = []): Plan => ({ id, name: id, kind: 'wealth', targetAmount: 1, accountIds, funds, createdAt: 0 })
  store.plans = [mk('p1', [a.id, b.id]), mk('p2', [a.id], [{ code: 9, invested: 250 }])]
  const rows = store.plans.map((p) => planProgress(store, p, new Map()))
  const { saved, sharedAccounts } = plansSaved(store, rows)
  near(saved, value(a.id) + value(b.id) + 250, 1e-6)
  assert.equal(sharedAccounts, 1)
  // Each goal still shows the shared account in full.
  near(rows[0].current + rows[1].current, 2 * value(a.id) + value(b.id) + 250, 1e-6)
})
