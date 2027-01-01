import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { emptyStore } from '../src/lib/types'
import type { Holding, Store } from '../src/lib/types'
import { applyQuotes, convert, holdingRefs, marketValue, portfolio, pricesStale, syncHoldingBalances, unitFactor, unitPrice } from '../src/lib/holdings'
import { normalizeHistory, upsertBalancePoint } from '../src/lib/balances'
import type { Quote } from '../src/lib/quotes'
import { accountBalanceOn } from '../src/lib/selectors'

const near = (a: number | undefined, b: number, eps = 1e-6) => assert.ok(a !== undefined && Math.abs(a - b) < eps, `expected ${a} ~= ${b}`)

function store(): Store {
  const s = emptyStore()
  s.settings.currencyCode = 'USD'
  s.fx = { pivot: 'USD', rates: { USD: 1, INR: 90, GBP: 0.8 }, fetchedAt: Date.now() }
  s.accounts.push(
    { id: 'acc_us', name: 'Brokerage', type: 'investment', openingBalance: 0, openingDate: '2025-01-01' },
    { id: 'acc_in', name: 'Demat', type: 'investment', openingBalance: 0, openingDate: '2025-01-01', currency: 'INR' },
  )
  return s
}

const h = (over: Partial<Holding>): Holding => ({ id: `h_${Math.random()}`, accountId: 'acc_us', kind: 'security', symbol: 'AAPL', name: 'Apple', quantity: 10, currency: 'USD', ...over })

test('metal weights convert to troy ounces of pure metal', () => {
  const gold = (over: Partial<Holding>) => h({ kind: 'metal', symbol: 'XAU', price: 3000, ...over })
  near(unitFactor(gold({ unit: 'oz', purity: 1 })), 1)
  // One troy ounce is 31.1034768 g; a kilogram is 32.1507466 troy ounces; a tola is 3/8 of one.
  near(marketValue(gold({ quantity: 31.1034768, unit: 'g', purity: 1 })), 3000, 1e-6)
  near(marketValue(gold({ quantity: 1, unit: 'kg', purity: 1 })), 3000 * 32.1507466, 1e-3)
  near(marketValue(gold({ quantity: 8, unit: 'tola', purity: 1 })), 3000 * 3, 1e-3)
  // 22 karat is 22/24 pure.
  near(marketValue(gold({ quantity: 24, unit: 'oz', purity: 22 / 24 })), 3000 * 22)
  near(unitPrice(gold({ unit: 'g', purity: 1 })), 3000 / 31.1034768)
  // Defaults: grams, pure.
  near(unitFactor(gold({})), 1 / 31.1034768)
})

test('value needs a price, except cash which is worth its amount', () => {
  assert.equal(marketValue(h({ price: undefined })), undefined)
  assert.equal(marketValue(h({ price: 0 })), undefined)
  assert.equal(marketValue(h({ price: Number.NaN })), undefined)
  assert.equal(marketValue(h({ price: 12.5, quantity: 4 })), 50)
  assert.equal(marketValue(h({ kind: 'cash', symbol: '', quantity: 1234.5 })), 1234.5)
})

test('conversion refuses to guess when a rate is missing', () => {
  const s = store()
  assert.equal(convert(9000, 'INR', 'USD', s), 100)
  assert.equal(convert(50, 'USD', 'USD', s), 50)
  assert.equal(convert(50, 'XYZ', 'USD', s), undefined)
  s.fx = undefined
  assert.equal(convert(50, 'INR', 'USD', s), undefined)
  assert.equal(convert(50, 'INR', 'INR', s), 50)
})

test('portfolio totals convert every position to the base currency', () => {
  const s = store()
  s.holdings = [
    h({ id: 'a', price: 200, prevClose: 190, quantity: 10, costBasis: 1500 }), // $2,000, cost $1,500, day +$100
    h({ id: 'b', accountId: 'acc_in', symbol: 'RELIANCE.NS', currency: 'INR', price: 1800, prevClose: 1800, quantity: 100, costBasis: 135000 }), // Rs 180,000 = $2,000, cost $1,500
    h({ id: 'c', kind: 'cash', symbol: '', quantity: 500 }),
  ]
  const p = portfolio(s)
  near(p.totals.value, 4500)
  near(p.totals.cost, 3000)
  near(p.totals.gain, 1000)
  near(p.totals.gainPct, 1000 / 3000)
  near(p.totals.dayChange, 100)
  near(p.totals.dayChangePct, 100 / 3900) // against yesterday's value of the two priced positions
  assert.equal(p.totals.count, 3)
  assert.equal(p.totals.unvalued, 0)
  near(p.byAccount.get('acc_us'), 2500)
  near(p.byAccount.get('acc_in'), 2000)
  near(p.byKind.get('security'), 4000)
  near(p.byKind.get('cash'), 500)
  near(p.rows.reduce((t, r) => t + r.weight, 0), 1)
})

test('positions that cannot be valued are counted, not silently dropped or guessed', () => {
  const s = store()
  s.holdings = [
    h({ id: 'a', price: 100, quantity: 1 }),
    h({ id: 'b', price: undefined }),
    h({ id: 'c', currency: 'XYZ', price: 5 }),
  ]
  const p = portfolio(s)
  near(p.totals.value, 100)
  assert.equal(p.totals.unvalued, 2)
  assert.deepEqual(p.rows.map((r) => r.issue), [undefined, 'no-price', 'no-rate'])
  assert.equal(p.totals.gainPct, undefined)
  assert.equal(p.totals.dayChangePct, undefined)
})

test('hidden accounts are listed but left out of totals; other people are left out entirely', () => {
  const s = store()
  s.accounts[1].hidden = true
  s.holdings = [h({ id: 'a', price: 100, quantity: 1 }), h({ id: 'b', accountId: 'acc_in', currency: 'INR', price: 9000, quantity: 1 }), h({ id: 'c', accountId: 'acc_someone_else', price: 1 })]
  const p = portfolio(s)
  assert.equal(p.rows.length, 2)
  near(p.totals.value, 100)
  assert.equal(p.totals.count, 1)
})

test('syncing writes the account balance for the month, in the account currency', () => {
  const s = store()
  s.accounts[1].balanceHistory = [{ month: '2026-01', balance: 1 }]
  s.holdings = [
    h({ id: 'a', price: 200, quantity: 10 }),
    h({ id: 'b', kind: 'cash', symbol: '', quantity: 250.555 }),
    h({ id: 'c', accountId: 'acc_in', kind: 'security', symbol: 'AAPL', currency: 'USD', price: 200, quantity: 1 }), // $200 in an INR account
  ]
  const res = syncHoldingBalances(s, '2026-03')
  assert.deepEqual(res.updated.sort(), ['acc_in', 'acc_us'])
  assert.deepEqual(res.skipped, [])
  assert.deepEqual(s.accounts[0].balanceHistory, [{ month: '2026-03', balance: 2250.56 }])
  assert.deepEqual(s.accounts[1].balanceHistory, [{ month: '2026-01', balance: 1 }, { month: '2026-03', balance: 18000 }])
  // Net worth reads it back through the ordinary selector.
  assert.equal(accountBalanceOn(s, s.accounts[0], '2026-03-31'), 2250.56)
  assert.equal(accountBalanceOn(s, s.accounts[1], '2026-02-28'), 1)
  // Nothing changed, so a second sync reports no updates.
  assert.deepEqual(syncHoldingBalances(s, '2026-03').updated, [])
})

test('an account with an unvalued position is skipped rather than understated', () => {
  const s = store()
  s.accounts[0].balanceHistory = [{ month: '2026-02', balance: 777 }]
  s.holdings = [h({ id: 'a', price: 200, quantity: 10 }), h({ id: 'b', price: undefined, costBasis: undefined })]
  const res = syncHoldingBalances(s, '2026-03')
  assert.deepEqual(res.updated, [])
  assert.deepEqual(res.skipped, [{ accountId: 'acc_us', reason: 'no-price' }])
  assert.deepEqual(s.accounts[0].balanceHistory, [{ month: '2026-02', balance: 777 }])

  // With a cost basis, the position is carried at cost until a price arrives.
  s.holdings[1].costBasis = 300
  assert.deepEqual(syncHoldingBalances(s, '2026-03').updated, ['acc_us'])
  assert.equal(accountBalanceOn(s, s.accounts[0], '2026-03-31'), 2300)

  // A currency with no rate also blocks the write.
  s.holdings.push(h({ id: 'c', currency: 'XYZ', price: 1 }))
  assert.deepEqual(syncHoldingBalances(s, '2026-04').skipped, [{ accountId: 'acc_us', reason: 'no-rate' }])
})

test('fresh quotes are applied by kind and symbol, never across currencies', () => {
  const s = store()
  s.holdings = [
    h({ id: 'a', price: 1 }),
    h({ id: 'b', symbol: 'VOD.L', currency: 'GBP', price: 1 }),
    h({ id: 'c', symbol: 'MANUAL', price: 42, manualPrice: true }),
    h({ id: 'd', kind: 'cash', symbol: '', quantity: 5 }),
    h({ id: 'e', kind: 'crypto', symbol: 'AAPL', price: 1 }), // same symbol text, different kind
  ]
  const q = (over: Partial<Quote>): Quote => ({ kind: 'security', symbol: 'AAPL', price: 340, prevClose: 343, currency: 'USD', at: 1000, source: 't', ...over })
  const quotes = new Map<string, Quote>([
    ['security:AAPL', q({})],
    ['security:VOD.L', q({ symbol: 'VOD.L', currency: 'USD', price: 9 })], // feed switched currency
    ['security:MANUAL', q({ symbol: 'MANUAL', price: 1 })],
  ])
  const res = applyQuotes(s, quotes)
  assert.equal(res.applied, 1)
  assert.deepEqual(res.mismatched.map((x) => x.id), ['b'])
  assert.deepEqual([s.holdings[0].price, s.holdings[0].prevClose, s.holdings[0].priceAt], [340, 343, 1000])
  assert.equal(s.holdings[1].price, 1, 'mismatched currency left alone')
  assert.equal(s.holdings[2].price, 42, 'manual price left alone')
  assert.equal(s.holdings[4].price, 1, 'a crypto holding is not priced by a stock quote')
  assert.equal(applyQuotes(s, quotes).applied, 0, 'idempotent')
})

test('only live-priced holdings ask for quotes, each instrument once', () => {
  const s = store()
  s.holdings = [h({ id: 'a' }), h({ id: 'b' }), h({ id: 'c', kind: 'cash', symbol: '' }), h({ id: 'd', symbol: 'X', manualPrice: true }), h({ id: 'e', kind: 'metal', symbol: 'XAU' })]
  assert.deepEqual(holdingRefs(s), [{ kind: 'security', symbol: 'AAPL' }, { kind: 'metal', symbol: 'XAU' }])
})

test('staleness is judged by when prices were last checked', () => {
  const s = store()
  assert.equal(pricesStale(s, 1000), false, 'nothing to price')
  s.holdings = [h({ id: 'a' })]
  assert.equal(pricesStale(s, 1000), true, 'never checked')
  s.pricesCheckedAt = 10_000
  assert.equal(pricesStale(s, 1000, 10_500), false)
  assert.equal(pricesStale(s, 1000, 11_500), true)
})

test('balance history helpers keep one sorted point per month', () => {
  assert.deepEqual(
    normalizeHistory([{ month: '2026-03', balance: 3 }, { month: '2026-01', balance: 1 }, { month: '2026-03', balance: 33 }, { month: 'bad', balance: 9 }, { month: '2026-02', balance: Number.NaN }]),
    [{ month: '2026-01', balance: 1 }, { month: '2026-03', balance: 33 }],
  )
  const acc = store().accounts[0]
  assert.equal(upsertBalancePoint(acc, '2026-05', 5), true)
  assert.equal(upsertBalancePoint(acc, '2026-02', 2), true)
  assert.equal(upsertBalancePoint(acc, '2026-05', 55), true)
  assert.equal(upsertBalancePoint(acc, '2026-05', 55), false, 'no change')
  assert.equal(upsertBalancePoint(acc, '2026-06', Number.NaN), false, 'refuses NaN')
  assert.deepEqual(acc.balanceHistory, [{ month: '2026-02', balance: 2 }, { month: '2026-05', balance: 55 }])
})
