import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { dueSignature, fetchDueHistories, planHistory } from '../src/lib/recurringSync'
import { hasSettleable, settleDue } from '../src/lib/recurring'
import { clearQuoteCache } from '../src/lib/quotes'
import { emptyStore } from '../src/lib/types'
import type { RecurringInvestment, Store } from '../src/lib/types'

const TODAY = '2024-12-31'

// Closes long past, so the "session still trading" rule never applies whatever the
// clock of the machine says. Bars are stamped at the 09:30 New York open.
const nyOpen = (iso: string) => Date.parse(`${iso}T14:30:00Z`) / 1000
const chart = (symbol: string, bars: [string, number][]) => ({
  chart: {
    result: [{ meta: { currency: 'USD', symbol, gmtoffset: -18000 }, timestamp: bars.map(([d]) => nyOpen(d)), indicators: { quote: [{ close: bars.map(([, p]) => p) }] } }],
    error: null,
  },
})
const VTI: [string, number][] = [
  ['2024-12-02', 100],
  ['2024-12-09', 125],
  ['2024-12-16', 200],
  ['2024-12-23', 250],
  ['2024-12-30', 400],
]

const plan = (over: Partial<RecurringInvestment> = {}): RecurringInvestment => ({
  id: 'rec_1',
  accountId: 'acc_inv',
  kind: 'security',
  symbol: 'VTI',
  name: 'Vanguard Total Stock Market',
  currency: 'USD',
  amount: 1000,
  amountAsOf: '2024-12-02',
  frequency: 'weekly',
  startDate: '2024-12-02',
  instalments: [],
  createdAt: 1,
  ...over,
})

function store(...plans: RecurringInvestment[]): Store {
  const s = emptyStore()
  s.accounts.push({ id: 'acc_inv', name: 'Brokerage', type: 'investment', openingBalance: 0, openingDate: '2024-01-01' })
  s.recurring = plans
  return s
}

const realFetch = globalThis.fetch
let calls: string[] = []
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  calls = []
  clearQuoteCache()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('/v8/finance/chart/VTI')) return json(chart('VTI', VTI))
    if (url.includes('/v8/finance/chart/DOWN')) throw new TypeError('fetch failed')
    return json({ chart: { result: null, error: { code: 'Not Found', description: 'No data found' } } }, 404)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

test('plans that buy the same thing share one request, reaching back to the oldest instalment owed', async () => {
  const s = store(
    plan({ id: 'old', startDate: '2024-12-02' }),
    // Already dealt with up to the 20th: only the 23rd and the 30th are owed.
    plan({ id: 'recent', startDate: '2024-12-02', settledThrough: '2024-12-20' }),
    plan({ id: 'cash', kind: 'cash', symbol: '', name: 'Provident fund' }),
    plan({ id: 'later', startDate: '2025-02-01' }),
  )
  const { histories, errors } = await fetchDueHistories(s, TODAY)
  assert.equal(errors.size, 0)
  assert.deepEqual([...histories.keys()].sort(), ['old', 'recent'])
  assert.equal(histories.get('old'), histories.get('recent'), 'one history, handed to both')
  assert.deepEqual(histories.get('old')!.map((p) => p.date), VTI.map(([d]) => d))

  const asked = calls.filter((u) => u.includes('/chart/VTI'))
  assert.equal(asked.length, 1)
  // Five days of lead before the oldest date owed, 2 December.
  assert.equal(Number(new URL(asked[0]).searchParams.get('period1')), Date.UTC(2024, 10, 27) / 1000)
  // A fixed contribution has no price to fetch, and a plan that has not begun owes nothing.
  assert.equal(calls.length, 1)
})

test('a feed that fails is reported against every plan that needed it, and the others still get prices', async () => {
  const s = store(plan({ id: 'ok' }), plan({ id: 'bad1', symbol: 'DOWN' }), plan({ id: 'bad2', symbol: 'DOWN' }), plan({ id: 'gone', symbol: 'NOPE' }))
  const { histories, errors } = await fetchDueHistories(s, TODAY)
  assert.deepEqual([...histories.keys()], ['ok'])
  assert.deepEqual([...errors.keys()].sort(), ['bad1', 'bad2', 'gone'])
  assert.match(errors.get('bad1')!, /Could not reach/)
  assert.equal(errors.get('bad1'), errors.get('bad2'))
  assert.ok(errors.get('gone')!.length > 0)
  assert.equal(calls.filter((u) => u.includes('/chart/DOWN')).length, 1, 'one request for the two plans that share it')
})

test('nothing due means nothing asked', async () => {
  const s = store(plan({ id: 'later', startDate: '2025-02-01' }), plan({ id: 'done', settledThrough: TODAY }))
  const { histories, errors } = await fetchDueHistories(s, TODAY)
  assert.equal(histories.size + errors.size, 0)
  assert.equal(calls.length, 0)
  assert.equal(dueSignature(s, TODAY), '')
})

test('fetched prices settle the instalments, and the next day there is nothing left to ask', async () => {
  const s = store(plan())
  const { histories } = await fetchDueHistories(s, TODAY)
  assert.equal(hasSettleable(s, histories, TODAY), true)
  const before = dueSignature(s, TODAY)
  assert.equal(before, 'rec_1:2024-12-02,2024-12-09,2024-12-16,2024-12-23,2024-12-30')

  const results = settleDue(s, histories, TODAY)
  assert.equal(results.get('rec_1')!.added.length, 5)
  // 1,000 at 100, 125, 200, 250 and 400.
  assert.equal(s.holdings![0].quantity, 10 + 8 + 5 + 4 + 2.5)
  assert.equal(s.holdings![0].costBasis, 5000)
  assert.equal(dueSignature(s, TODAY), '')
  assert.equal(hasSettleable(s, histories, TODAY), false)
  assert.notEqual(dueSignature(s, '2025-01-06'), before, 'a new due date is a new thing to ask about')
})

test('a history that cannot price what is owed is not worth a write', () => {
  const s = store(plan({ startDate: '2024-12-30' }))
  // The only price is today's own, which is not a close yet.
  assert.equal(hasSettleable(s, new Map([['rec_1', [{ date: TODAY, price: 300 }]]]), TODAY), false)
  // No history fetched at all for it.
  assert.equal(hasSettleable(s, new Map(), TODAY), false)
  // A fixed contribution needs no history.
  const cash = store(plan({ kind: 'cash', symbol: '', startDate: '2024-12-30' }))
  assert.equal(hasSettleable(cash, new Map(), TODAY), true)
})

test('the history for a plan starts where asked, and a fixed contribution has none', async () => {
  assert.deepEqual(await planHistory({ kind: 'cash', symbol: '' }, '2024-12-01'), [])
  assert.deepEqual(await planHistory({ kind: 'security', symbol: '' }, '2024-12-01'), [])
  assert.equal(calls.length, 0)
  const points = await planHistory({ kind: 'security', symbol: 'VTI' }, '2024-12-10')
  assert.deepEqual(points.map((p) => p.date), ['2024-12-16', '2024-12-23', '2024-12-30'])
})
