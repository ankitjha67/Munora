import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { buildDemoStore } from '../src/lib/seed'
import { emptyStore } from '../src/lib/types'
import type { FxTable, Store, Transaction } from '../src/lib/types'
import { addMonths, presetRange, todayISO } from '../src/lib/dates'
import {
  accountBalanceOn,
  accountStart,
  assetsLiabilities,
  averageMonthlySpend,
  balanceToBase,
  balancesOn,
  currenciesWithoutRate,
  dataStart,
  fxInUse,
  historyStart,
  incomeRows,
  loanRows,
  monthlyCashflow,
  multiCurrencyInUse,
  netWorthByProfile,
  netWorthChange,
  netWorthSeries,
  profitLoss,
  sankeyData,
  spendingRows,
  totals,
} from '../src/lib/selectors'

const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 0.01, `${msg ?? ''} expected ${a} ~= ${b}`)
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

const demo = buildDemoStore()
const ranges = [presetRange('ytd'), presetRange('last_12'), presetRange('this_month'), presetRange('all', '2020-01-01')]

test('demo store is populated', () => {
  assert.ok(demo.accounts.length > 5)
  assert.ok(demo.transactions.length > 500)
})

test('cash flow: every breakdown sums to the same totals', () => {
  for (const r of ranges) {
    const t = totals(demo, r)
    near(t.net, t.income - t.expense, 'net')
    near(sum(spendingRows(demo, r, 'groups').map((x) => x.amount)), t.expense, 'groups vs expense')
    near(sum(spendingRows(demo, r, 'categories').map((x) => x.amount)), t.expense, 'categories vs expense')
    near(sum(spendingRows(demo, r, 'merchants').map((x) => x.amount)), t.expense, 'merchants vs expense')
    near(sum(incomeRows(demo, r, 'categories').map((x) => x.amount)), t.income, 'income categories')
    near(sum(incomeRows(demo, r, 'merchants').map((x) => x.amount)), t.income, 'income merchants')
    const mcf = monthlyCashflow(demo, r)
    near(sum(mcf.map((m) => m.income)), t.income, 'monthly income')
    near(sum(mcf.map((m) => m.expense)), t.expense, 'monthly expense')
  }
})

test('sankey conserves money through the hub', () => {
  for (const r of ranges) {
    const t = totals(demo, r)
    const { links } = sankeyData(demo, r, 'groups')
    near(sum(links.filter((l) => l.target === 'hub').map((l) => l.value)), t.income, 'into hub')
    const out = sum(links.filter((l) => l.source === 'hub').map((l) => l.value))
    near(out, t.net > 0.005 ? t.income : t.expense, 'out of hub')
    for (const l of links) assert.ok(Number.isFinite(l.value), 'finite link')
  }
})

test('profit and loss children sum to their parents', () => {
  for (const r of ranges) {
    const pl = profitLoss(demo, r)
    near(sum(pl.income.children!.map((c) => c.amount)), pl.income.amount, 'income children')
    near(sum(pl.expenses.children!.map((c) => c.amount)), pl.expenses.amount, 'expense children')
    for (const g of pl.expenses.children!) near(sum(g.children!.map((c) => c.amount)), g.amount, `group ${g.name}`)
    near(pl.savings.amount, pl.income.amount - pl.expenses.amount, 'savings')
  }
})

test('net worth agrees across the series, the balance sheet and the per-person split', () => {
  const today = todayISO()
  const { assets, liabilities } = assetsLiabilities(demo, today)
  const series = netWorthSeries(demo, presetRange('ytd'))
  near(series[series.length - 1].value, assets - liabilities, 'series end vs balance sheet')
  near(sum(netWorthByProfile(demo, today).map((p) => p.net)), assets - liabilities, 'per-person vs balance sheet')
  const change = netWorthChange(demo, presetRange('ytd'))
  near(change.current, assets - liabilities, 'change.current')
  assert.ok(Number.isFinite(change.change))
})

test('balancesOn matches accountBalanceOn for every account', () => {
  const today = todayISO()
  const bals = balancesOn(demo, today)
  for (const a of demo.accounts) near(bals.get(a.id) ?? NaN, accountBalanceOn(demo, a, today), a.name)
})

test('loans report a positive balance and a sane paid share', () => {
  for (const row of loanRows(demo, todayISO())) {
    assert.ok(row.balance >= 0, `${row.account.name} balance`)
    assert.ok(row.paidPct >= 0 && row.paidPct <= 1, `${row.account.name} paidPct ${row.paidPct}`)
  }
})

test('an empty store produces zeros, never NaN', () => {
  const s: Store = emptyStore()
  const r = presetRange('ytd')
  const t = totals(s, r)
  assert.deepEqual([t.income, t.expense, t.net], [0, 0, 0])
  assert.deepEqual(spendingRows(s, r, 'groups'), [])
  const al = assetsLiabilities(s, todayISO())
  assert.deepEqual([al.assets, al.liabilities], [0, 0])
  for (const p of netWorthSeries(s, r)) assert.equal(p.value, 0)
  assert.equal(profitLoss(s, r).savings.shareOfIncome, 0)
})

test('valued accounts read the latest balance point at or before the date, whatever the stored order', () => {
  const s = emptyStore()
  s.accounts.push({
    id: 'acc_x', name: 'Brokerage', type: 'investment', openingBalance: 100, openingDate: '2025-01-01',
    // Deliberately unsorted: a past valuation entered after a recent one.
    balanceHistory: [
      { month: '2026-03', balance: 300 },
      { month: '2026-01', balance: 200 },
      { month: '2026-06', balance: 400 },
    ],
  })
  const a = s.accounts[0]
  assert.equal(accountBalanceOn(s, a, '2025-12-31'), 100, 'before any point: opening balance')
  assert.equal(accountBalanceOn(s, a, '2026-01-31'), 200)
  assert.equal(accountBalanceOn(s, a, '2026-02-15'), 200)
  assert.equal(accountBalanceOn(s, a, '2026-04-30'), 300)
  assert.equal(accountBalanceOn(s, a, '2026-12-31'), 400)
})

test('a refund larger than the spend in its group does not corrupt the sankey', () => {
  const s = emptyStore()
  s.accounts.push({ id: 'acc_c', name: 'Checking', type: 'checking', openingBalance: 0, openingDate: '2026-01-01' })
  s.categoryGroups.push({ id: 'grp_inc', name: 'Income', kind: 'income', color: '#0a0' }, { id: 'grp_shop', name: 'Shopping', kind: 'expense', color: '#a00' }, { id: 'grp_food', name: 'Food', kind: 'expense', color: '#00a' })
  s.categories.push({ id: 'cat_pay', groupId: 'grp_inc', name: 'Paychecks' }, { id: 'cat_shop', groupId: 'grp_shop', name: 'Clothes' }, { id: 'cat_food', groupId: 'grp_food', name: 'Groceries' })
  s.transactions.push(
    { id: 't1', date: '2026-03-01', merchant: 'Employer', amount: 5000, accountId: 'acc_c', categoryId: 'cat_pay' },
    { id: 't2', date: '2026-03-05', merchant: 'Grocer', amount: -400, accountId: 'acc_c', categoryId: 'cat_food' },
    // Only a refund in Shopping this month: the group nets to a NEGATIVE spend.
    { id: 't3', date: '2026-03-09', merchant: 'Store', amount: 120, accountId: 'acc_c', categoryId: 'cat_shop' },
  )
  const r = { start: '2026-03-01', end: '2026-03-31' }
  const { links, nodes, income } = sankeyData(s, r, 'groups')
  for (const l of links) assert.ok(l.value > 0, `link ${l.source}->${l.target} must be positive, got ${l.value}`)
  for (const n of nodes) assert.ok(n.amount >= 0, `node ${n.name} must not be negative, got ${n.amount}`)
  for (const row of spendingRows(s, r, 'groups')) assert.ok(row.share >= 0 && row.share <= 1, `share out of range for ${row.name}: ${row.share}`)
  // The refund is drawn as money coming in, and the diagram still balances:
  // 5,000 pay + 120 refund in; 400 food + 4,720 saved out.
  near(income, 5120)
  near(sum(links.filter((l) => l.target === 'hub').map((l) => l.value)), 5120)
  near(sum(links.filter((l) => l.source === 'hub').map((l) => l.value)), 5120)
  assert.ok(nodes.some((n) => n.side === 'source' && /Shopping/.test(n.name)))
  near(nodes.find((n) => n.id === 'savings')!.amount, totals(s, r).net)
  // The rows themselves still add up to the true total (400 - 120).
  near(sum(spendingRows(s, r, 'groups').map((x) => x.amount)), 280)
})

// ---------- opening balances ----------

const tx = (id: string, date: string, amount: number, accountId = 'acc_c'): Transaction => ({ id, date, merchant: 'M', amount, accountId })

function oneAccount(openingBalance: number, openingDate: string): Store {
  const s = emptyStore()
  s.accounts.push({ id: 'acc_c', name: 'Checking', type: 'checking', openingBalance, openingDate })
  return s
}

test('the opening balance is the balance on the opening date; earlier transactions are history, not extra money', () => {
  // The common onboarding path: add the account today with today's balance, then import last quarter.
  const s = oneAccount(50000, '2026-12-31')
  s.transactions.push(tx('a', '2026-10-10', -5000), tx('b', '2026-11-10', -4000), tx('c', '2026-12-10', -3000))
  const a = s.accounts[0]
  assert.equal(accountBalanceOn(s, a, '2026-12-31'), 50000, 'today is what was typed')
  assert.equal(accountBalanceOn(s, a, '2026-11-30'), 53000)
  assert.equal(accountBalanceOn(s, a, '2026-10-31'), 57000)
  assert.equal(accountBalanceOn(s, a, '2026-09-30'), 62000, 'before any of it')
  // The one-pass version agrees on every date.
  for (const d of ['2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31']) assert.equal(balancesOn(s, d).get('acc_c'), accountBalanceOn(s, a, d), d)
  // The back-filled months appear in net worth instead of reading zero.
  assert.deepEqual(netWorthSeries(s, { start: '2026-10-01', end: '2026-12-31' }).map((p) => p.value), [57000, 53000, 50000])
  assert.equal(accountStart(s, a), '2026-10-10')
})

test('activity on or after the opening date adds to the opening balance', () => {
  const s = oneAccount(1000, '2026-06-15')
  s.transactions.push(tx('a', '2026-06-15', -100), tx('b', '2026-07-01', 250), tx('c', '2026-06-14', -40))
  const a = s.accounts[0]
  assert.equal(accountBalanceOn(s, a, '2026-06-15'), 900, 'same-day activity counts')
  assert.equal(accountBalanceOn(s, a, '2026-07-31'), 1150)
  assert.equal(accountBalanceOn(s, a, '2026-06-14'), 1000, 'the 14th ended at the opening balance')
  assert.equal(accountBalanceOn(s, a, '2026-06-13'), 1040, 'before the 40 was spent')
})

test('starting to track an account is not a gain', () => {
  const s = emptyStore()
  const today = todayISO()
  s.accounts.push(
    { id: 'a1', name: 'Savings', type: 'savings', openingBalance: 100000, openingDate: today },
    { id: 'a2', name: 'Brokerage', type: 'investment', openingBalance: 200000, openingDate: today },
    // A home entered with no opening balance, just a first valuation this month.
    { id: 'a3', name: 'Home', type: 'real_estate', openingBalance: 0, openingDate: today, balanceHistory: [{ month: today.slice(0, 7), balance: 500000 }] },
  )
  const c = netWorthChange(s, presetRange('ytd'))
  near(c.current, 800000)
  near(c.change, 0, 'nothing was earned by adding accounts')
  // Real movement still shows: spend 1,000 from savings today.
  s.transactions.push(tx('t', today, -1000, 'a1'))
  near(netWorthChange({ ...s }, presetRange('ytd')).change, -1000)
})

test('the demo household change over all time is its growth, not its whole net worth', () => {
  const all = presetRange('all', '2015-01-01')
  const c = netWorthChange(demo, all)
  const { assets, liabilities } = assetsLiabilities(demo, todayISO())
  near(c.current, assets - liabilities)
  assert.ok(Math.abs(c.change) < Math.abs(c.current) * 0.9, `change ${c.change} should be well below net worth ${c.current}`)
})

test('the balance sheet for a past date leaves out accounts that had not started', () => {
  const s = oneAccount(1000, '2026-01-01')
  s.accounts.push({ id: 'new', name: 'Opened later', type: 'savings', openingBalance: 9000, openingDate: '2026-06-01' })
  const march = assetsLiabilities(s, '2026-03-31')
  near(march.assets, 1000)
  near(netWorthSeries(s, { start: '2026-03-01', end: '2026-03-31' })[0].value, march.assets - march.liabilities)
  near(sum(netWorthByProfile(s, '2026-03-31').map((p) => p.net)), 1000)
  near(assetsLiabilities(s, '2026-06-30').assets, 10000)
})

test('owned and owed go by the sign of the balance, the same way on every screen', () => {
  const s = emptyStore()
  s.accounts.push(
    { id: 'chk', name: 'Overdrawn', type: 'checking', openingBalance: -200, openingDate: '2026-01-01' },
    { id: 'sav', name: 'Savings', type: 'savings', openingBalance: 10000, openingDate: '2026-01-01' },
    { id: 'card', name: 'Overpaid card', type: 'credit', openingBalance: 300, openingDate: '2026-01-01' },
  )
  const al = assetsLiabilities(s, '2026-06-30')
  near(al.assets, 10300)
  near(al.liabilities, 200)
  const [me] = netWorthByProfile(s, '2026-06-30')
  near(me.assets, al.assets)
  near(me.liabilities, al.liabilities)
  near(me.net, 10100)
})

test('a loan payment is only attributed when the lender is unambiguous, newest first', () => {
  const s = oneAccount(5000, '2026-01-01')
  s.accounts.push({ id: 'l1', name: 'Car loan', type: 'loan', institution: 'Big Bank', openingBalance: -20000, openingDate: '2026-01-01', originalPrincipal: 25000 })
  // Stored out of date order on purpose: the latest payment is not the last element.
  s.transactions.push({ ...tx('p2', '2026-05-05', -450), merchant: 'Big Bank' }, { ...tx('p1', '2026-03-05', -400), merchant: 'Big Bank' })
  assert.equal(loanRows(s, '2026-06-30')[0].monthlyPayment, 450)
  s.accounts.push({ id: 'l2', name: 'Home loan', type: 'loan', institution: 'Big Bank', openingBalance: -90000, openingDate: '2026-01-01' })
  for (const row of loanRows({ ...s }, '2026-06-30')) assert.equal(row.monthlyPayment, undefined, `${row.account.name} must not claim the shared payment`)
})

test('average monthly spending ignores the month in progress and months before the data began', () => {
  const s = oneAccount(0, '2026-01-01')
  const today = todayISO()
  const thisMonth = today.slice(0, 7)
  const m1 = addMonths(thisMonth, -1)
  const m2 = addMonths(thisMonth, -2)
  s.transactions.push(tx('a', `${m2}-10`, -300), tx('b', `${m1}-10`, -500), tx('c', `${thisMonth}-01`, -40))
  const { average, months } = averageMonthlySpend(s, presetRange('last_12'))
  assert.equal(months, 2)
  near(average, 400, 'two whole months of 300 and 500')
  // No whole month yet: the figure is simply what has been spent.
  const fresh = oneAccount(0, today)
  fresh.transactions.push(tx('x', `${thisMonth}-01`, -75))
  assert.deepEqual(averageMonthlySpend(fresh, presetRange('this_month')), { average: 75, months: 0 })
})

test('history start covers back-filled valuations and ignores mistyped years', () => {
  const s = oneAccount(0, '2026-05-01')
  s.accounts.push({ id: 'h', name: 'Home', type: 'real_estate', openingBalance: 0, openingDate: '2026-05-01', balanceHistory: [{ month: '2024-12', balance: 400000 }, { month: '2026-05', balance: 460000 }] })
  s.transactions.push(tx('ok', '2025-03-03', -10), tx('typo', '0026-05-01', -10))
  assert.equal(historyStart(s), '2024-12-01')
  assert.equal(dataStart(s), '2025-03-03')
  // The back-dated valuation is visible in the series rather than zero.
  near(netWorthSeries(s, { start: '2024-12-01', end: '2024-12-31' }, { accountId: 'h' })[0].value, 400000)
})

test('exchange rates are wanted as soon as anything is in another currency, a recurring investment included', () => {
  const blank = (): Store => {
    const s = emptyStore()
    s.accounts.push({ id: 'brk', name: 'Brokerage', type: 'investment', openingBalance: 0, openingDate: '2026-01-01' })
    return s
  }
  assert.equal(fxInUse(blank()), false, 'everything in the base currency')

  const account = blank()
  account.accounts.push({ id: 'eur', name: 'Euro account', type: 'savings', openingBalance: 10, openingDate: '2026-01-01', currency: 'EUR' })
  assert.equal(fxInUse(account), true)

  // A plan that buys in rupees, with no account or holding in rupees yet: its monthly
  // amount is still totalled in the base currency, so a rate is needed.
  const plan = blank()
  plan.recurring = [{ id: 'r', accountId: 'brk', kind: 'mf', symbol: '122639', name: 'Fund', currency: 'INR', amount: 5000, amountAsOf: '2026-01-05', frequency: 'monthly', startDate: '2026-01-05', instalments: [], createdAt: 1 }]
  assert.equal(fxInUse(plan), true)
  // The note about converted accounts on the net worth page is not about plans.
  assert.equal(multiCurrencyInUse(plan), false)

  const same = blank()
  same.recurring = [{ id: 'r', accountId: 'brk', kind: 'security', symbol: 'VTI', name: 'VTI', currency: same.settings.currencyCode, amount: 100, amountAsOf: '2026-01-05', frequency: 'monthly', startDate: '2026-01-05', instalments: [], createdAt: 1 }]
  assert.equal(fxInUse(same), false)
})

test('a currency in use with no exchange rate is named, because its amounts are counted one for one', () => {
  const base = (): Store => {
    const s = emptyStore()
    s.accounts.push({ id: 'brk', name: 'Brokerage', type: 'investment', openingBalance: 0, openingDate: '2026-01-01' })
    return s
  }
  const rates = (list: Record<string, number>): FxTable => ({ pivot: 'USD', fetchedAt: 1, source: 'test', rates: list })
  const home = base().settings.currencyCode
  assert.deepEqual(currenciesWithoutRate(base()), [], 'nothing in another currency')

  // No table at all: every other currency in use is unconverted.
  const none = base()
  none.accounts.push({ id: 'jpy', name: 'Yen account', type: 'savings', openingBalance: 1_000_000, openingDate: '2026-01-01', currency: 'JPY' })
  none.accounts.push({ id: 'eur', name: 'Euro account', type: 'savings', openingBalance: 10, openingDate: '2026-01-01', currency: 'EUR' })
  none.fx = undefined
  assert.deepEqual(currenciesWithoutRate(none), ['EUR', 'JPY'])
  // This is what makes it worth saying: a million yen goes into net worth as a million.
  assert.equal(balanceToBase(none, none.accounts[1], 1_000_000), 1_000_000)

  // A table that has one of the two.
  const partial = structuredClone(none)
  partial.fx = rates({ [home]: 1, EUR: 0.9 })
  assert.deepEqual(currenciesWithoutRate(partial), ['JPY'])

  // Both known: nothing to say.
  const full = structuredClone(none)
  full.fx = rates({ [home]: 1, EUR: 0.9, JPY: 150 })
  assert.deepEqual(currenciesWithoutRate(full), [])

  // No rate for the base currency itself: nothing converts, whatever else is listed.
  const noBase = structuredClone(none)
  noBase.fx = rates({ EUR: 0.9, JPY: 150 })
  assert.deepEqual(currenciesWithoutRate(noBase), ['EUR', 'JPY'])

  // A hidden account is out of every total, so its currency is not asked about.
  const hidden = structuredClone(none)
  hidden.fx = rates({ [home]: 1, EUR: 0.9 })
  hidden.accounts.find((x) => x.id === 'jpy')!.hidden = true
  assert.deepEqual(currenciesWithoutRate(hidden), [])

  // Holdings and recurring investments count as well, each currency once.
  const more = base()
  more.fx = rates({ [home]: 1 })
  more.holdings = [{ id: 'h', accountId: 'brk', kind: 'security', symbol: 'RELIANCE.NS', name: 'Reliance', quantity: 1, currency: 'INR', price: 1 }]
  more.recurring = [
    { id: 'r1', accountId: 'brk', kind: 'mf', symbol: '122639', name: 'Fund', currency: 'INR', amount: 5000, amountAsOf: '2026-01-05', frequency: 'monthly', startDate: '2026-01-05', instalments: [], createdAt: 0 },
    { id: 'r2', accountId: 'brk', kind: 'security', symbol: 'VOD.L', name: 'Vodafone', currency: 'GBP', amount: 50, amountAsOf: '2026-01-05', frequency: 'monthly', startDate: '2026-01-05', instalments: [], createdAt: 0 },
  ]
  assert.deepEqual(currenciesWithoutRate(more), ['GBP', 'INR'])
})
