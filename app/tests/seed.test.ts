import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { buildDemoStore } from '../src/lib/seed'
import { fxStale } from '../src/lib/fx'
import { vehiclesForRegion } from '../src/lib/vehicles'
import { migrateStore } from '../src/lib/migrate'
import { holdingRefs, portfolio, pricesStale, syncHoldingBalances } from '../src/lib/holdings'
import { planProgress, plansSaved } from '../src/lib/plans'
import { monthlyInto, nextDue, planFigures, planHolding, planUnitPrice, plansDue, recurringStatus, recurringTotals, settleDue } from '../src/lib/recurring'
import { todayISO } from '../src/lib/dates'

test('the demo household is identical every time it is built', () => {
  const a = buildDemoStore()
  const b = buildDemoStore()
  assert.equal(a.transactions.length, b.transactions.length)
  assert.deepEqual(a.transactions, b.transactions)
  assert.deepEqual(a.accounts, b.accounts)
  assert.deepEqual(a.holdings, b.holdings)
  assert.deepEqual(a.plans, b.plans)
  assert.deepEqual(a.recurring, b.recurring)
})

test('demo transaction ids are unique', () => {
  const s = buildDemoStore()
  assert.equal(new Set(s.transactions.map((t) => t.id)).size, s.transactions.length)
})

test('built-in exchange rates count as stale, so live ones are fetched on first launch', () => {
  assert.equal(fxStale(buildDemoStore().fx), true)
})

test('the demo store passes through migration unchanged in size', () => {
  const s = buildDemoStore()
  const r = migrateStore(JSON.parse(JSON.stringify(s)))
  assert.ok(r.ok)
  if (!r.ok) return
  assert.equal(r.store.transactions.length, s.transactions.length)
  assert.equal(r.store.accounts.length, s.accounts.length)
  assert.deepEqual(r.store.holdings, s.holdings)
  assert.deepEqual(r.store.recurring, JSON.parse(JSON.stringify(s.recurring)), 'recurring investments survive a save and a load as they are')
  assert.equal(r.store.transactions.filter((t) => t.needsReview).length, s.transactions.filter((t) => t.needsReview).length)
})

test('the demo household invests on a schedule, and what is on record is already in its balances', () => {
  const s = buildDemoStore()
  const today = todayISO()
  const plans = s.recurring!
  assert.deepEqual(plans.map((p) => p.id), ['rec_vti', 'rec_401k_a', 'rec_401k_j', 'rec_roth', 'rec_529'])
  assert.equal(new Set(plans.map((p) => p.accountId)).size, plans.length, 'one per account')

  for (const p of plans) {
    const account = s.accounts.find((a) => a.id === p.accountId)
    assert.ok(account && (account.type === 'investment' || account.type === 'retirement'), `${p.id} goes into an investing account`)
    assert.equal(recurringStatus(p, today), 'active')
    assert.equal(p.settledThrough, today)
    assert.ok(p.instalments.length >= 1, `${p.id} has instalments on record`)
    // Estimates only: nothing here was added on top of the balances the demo was built with.
    assert.ok(p.instalments.every((i) => i.earlier === true && i.date <= today && i.amount === p.amount), p.id)
    assert.deepEqual(p.instalments.map((i) => i.date), [...p.instalments.map((i) => i.date)].sort(), `${p.id} is in date order`)
    assert.equal(new Set(p.instalments.map((i) => i.date)).size, p.instalments.length)
    const next = nextDue(p, today)
    assert.ok(next && next > today, `${p.id} has a next instalment`)
  }

  // Opening the demo asks no price feed for history, and adds nothing to any account.
  assert.deepEqual(plansDue(s, today), [])
  const before = JSON.stringify(s)
  for (const result of settleDue(s, new Map(), today).values()) assert.deepEqual(result, { added: [], waiting: [], unpriced: [] })
  assert.equal(JSON.stringify(s), before)

  // The ETF order buys into the holding the brokerage already has, and claims no more
  // of it than is there.
  const etf = plans[0]
  const held = planHolding(s, etf)!
  assert.equal(held.id, 'hld_vti')
  const figures = planFigures(etf, planUnitPrice(s, etf), today)
  assert.equal(figures.invested, 500 * etf.instalments.length)
  assert.ok(figures.units > 0 && figures.units < held.quantity, `${figures.units} of ${held.quantity} shares`)
  assert.ok(etf.instalments.every((i) => i.price > 0 && Math.abs(i.units * i.price - i.amount) < 0.01))
  if (etf.instalments.length >= 12) {
    // Bought on the way up to the recorded price: worth more than was paid, by a believable margin.
    assert.ok(figures.gainPct! > 0 && figures.gainPct! < 0.6, `gain ${figures.gainPct}`)
    assert.ok(figures.annualized! > 0 && figures.annualized! < 0.5, `yearly return ${figures.annualized}`)
  }

  assert.deepEqual(recurringTotals(s, today), { monthly: 2980, running: 5, unconverted: 0 })
  // The retirement goal is paid for by the two 401(k)s and the Roth.
  assert.equal(monthlyInto(s, ['acc_401k_a', 'acc_401k_j', 'acc_roth'], today), 2180)
  assert.equal(monthlyInto(s, ['acc_529'], today), 300)
  assert.equal(monthlyInto(s, ['acc_savings'], today), 0)
})

test('the demo brokerage holds positions worth exactly its balance', () => {
  const s = buildDemoStore()
  const brokerage = s.accounts.find((a) => a.id === 'acc_brokerage')!
  const latest = brokerage.balanceHistory![brokerage.balanceHistory!.length - 1].balance
  const p = portfolio(s)
  assert.equal(p.totals.unvalued, 0)
  assert.equal(p.rows.every((r) => r.account.id === 'acc_brokerage'), true)
  assert.ok(Math.abs(p.totals.value - latest) < 0.005, `${p.totals.value} is not ${latest}`)
  // Cash is what was left after whole shares, never a negative plug.
  const cash = s.holdings!.find((h) => h.kind === 'cash')!
  assert.ok(cash.quantity >= 0 && cash.quantity < latest * 0.1, `cash is ${cash.quantity}`)
  assert.equal(new Set(s.holdings!.map((h) => h.id)).size, s.holdings!.length)
  // Offline, pricing the account from its positions changes nothing.
  assert.deepEqual(syncHoldingBalances(s), { updated: [], skipped: [] })
  assert.equal(brokerage.balanceHistory![brokerage.balanceHistory!.length - 1].balance, latest)
  assert.ok(p.totals.gain > 0 && p.totals.dayChange !== 0)
})

test('demo prices count as never fetched, so live ones replace them on first launch', () => {
  const s = buildDemoStore()
  assert.equal(s.pricesCheckedAt, undefined)
  assert.equal(pricesStale(s, 10 * 60 * 1000), true)
  assert.deepEqual(holdingRefs(s).map((r) => r.symbol).sort(), ['AAPL', 'BND', 'VTI', 'VXUS'])
  assert.equal(s.holdings!.every((h) => h.priceAt === undefined), true)
})

test('no vehicle is offered twice for any region', () => {
  for (const region of ['US', 'IN', 'UK', 'INTL']) {
    const { region: mine, other } = vehiclesForRegion(region)
    const keys = [...mine, ...other].map((v) => v.key)
    assert.equal(new Set(keys).size, keys.length, `duplicates for ${region}`)
  }
})

test('the demo goals are paid for by real accounts that exist, and no account pays for two', () => {
  const s = buildDemoStore()
  const plans = s.plans ?? []
  assert.equal(plans.length, 3)
  const ids = new Set(s.accounts.map((a) => a.id))
  const used = plans.flatMap((p) => p.accountIds)
  assert.ok(used.every((id) => ids.has(id)))
  assert.equal(new Set(used).size, used.length)
  assert.ok(plans.every((p) => !p.profileId || s.profiles.some((x) => x.id === p.profileId)))
  const rows = plans.map((p) => planProgress(s, p, new Map()))
  assert.equal(plansSaved(s, rows).sharedAccounts, 0)
  for (const r of rows) {
    assert.ok(r.current > 0, `${r.plan.name} has money behind it`)
    assert.ok(r.monthsLeft !== null && r.monthsLeft > 12, `${r.plan.name} is more than a year out`)
    assert.ok(r.projected !== null && Number.isFinite(r.projected))
  }
  // The demo survives migration with its goals intact.
  const r = migrateStore(JSON.parse(JSON.stringify(s)))
  assert.ok(r.ok)
  if (r.ok) assert.deepEqual(r.store.plans, s.plans)
})

test('opened at the end of 2026, the demo shows a goal behind and goals on pace, none reached', (t) => {
  // The demo household moves with the calendar, so what its goals look like is pinned to a day.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 31, 12) })
  const s = buildDemoStore()
  const rows = (s.plans ?? []).map((p) => planProgress(s, p, new Map()))
  assert.deepEqual(rows.map((r) => [r.plan.name, r.onTrack, r.rawProgress < 1]), [
    ["Riya's college fund", false, true],
    ['Retire at 60', true, true],
    ['Kitchen remodel', true, true],
  ])
})
