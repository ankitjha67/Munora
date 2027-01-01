import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { EXPLORE_CATEGORIES, MF_GATE, exploreCategory, getScheme, searchSchemes } from '../src/lib/mf'
import { NetError } from '../src/lib/net'

// Every request the fund module sends passes one gate. These tests drive that gate on
// a mocked clock, in order, in one process: the gate's state (its pace after a refusal,
// for one) carries from each test to the next, as it does in the running app.

const SHIPPED = { ...MF_GATE }
// A pace that is easy to count: three at once, then one more every 100 ms.
MF_GATE.perSecond = 10
MF_GATE.burst = 3
MF_GATE.refusalPauseMs = 500
MF_GATE.closedMs = 5_000

interface BridgeReply {
  ok: boolean
  status: number
  body: string
}
const reply = (body: unknown): BridgeReply => ({ ok: true, status: 200, body: JSON.stringify(body) })
const REFUSED: BridgeReply = { ok: false, status: 429, body: '<html>429 Too Many Requests</html>' }
const HITS = [{ schemeCode: 118881, schemeName: 'Taurus Nifty 50 Index Fund - Direct Plan - Growth' }]

/** Every request that reached the network, as a path, in the order it was sent. */
let sent: string[] = []
let answer: (path: string) => BridgeReply = () => reply(HITS)
// The desktop app's transport, which is also where a refusal by the API arrives from.
;(globalThis as unknown as { munora?: unknown }).munora = {
  netFetch: async (req: { url: string }) => {
    const path = req.url.replace('https://api.mfapi.in', '')
    sent.push(path)
    return answer(path)
  },
}

/** Let everything that is ready to run, run. Timers are mocked; setImmediate is not. */
async function flush() {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}
/** Move the mocked clock on, in small steps so work started by one timer can set the next. */
async function advance(t: TestContext, ms: number) {
  for (let done = 0; done < ms; done += 50) {
    t.mock.timers.tick(Math.min(50, ms - done))
    await flush()
  }
}
function begin(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  sent = []
  answer = () => reply(HITS)
}
/** Run the clock until the gate is at rest, so no timer of this test is left behind. */
const rest = (t: TestContext) => advance(t, 8_000)
/**
 * A limit on each test. If the gate ever stopped letting requests through, a test here
 * would wait for a reply that never comes; this turns that into a failure.
 */
const LIMIT = { timeout: 10_000 }
const settled = (p: Promise<unknown>) => p.then((value) => ({ value }), (error: unknown) => ({ error }))
const isBusy = (e: unknown) => e instanceof NetError && e.status === 429 && /limiting requests/.test(e.message)

test('the shipped pace stays under what the API was seen to accept', () => {
  // Measured on 2026-12-31: 130 requests at 4 a second and 72 at 12 a second were all
  // answered, the faster run with growing delays; 615 in ten seconds drew 511 refusals.
  assert.ok(SHIPPED.perSecond >= 2 && SHIPPED.perSecond <= 8, `perSecond ${SHIPPED.perSecond}`)
  assert.ok(SHIPPED.burst + SHIPPED.perSecond <= 12, 'even the first second starts no more than was answered without a refusal')
  assert.ok(SHIPPED.refusalPauseMs >= 1_000, 'a refusal is followed by a real pause')
  assert.ok(SHIPPED.closedMs >= 30_000, 'a run of refusals stops requests for a good while')
})

test('a few requests go at once, the rest one at a time at the set pace', LIMIT, async (t) => {
  begin(t)
  const all = Promise.all(Array.from({ length: 8 }, (_, i) => searchSchemes(`fund ${i}`)))
  await flush()
  assert.equal(sent.length, 3, 'the burst')
  t.mock.timers.tick(99)
  await flush()
  assert.equal(sent.length, 3, 'nothing more before the interval is up')
  t.mock.timers.tick(1)
  await flush()
  assert.equal(sent.length, 4)
  for (let n = 5; n <= 8; n++) {
    await advance(t, 100)
    assert.equal(sent.length, n, `${n} sent after ${(n - 3) * 100} ms`)
  }
  assert.equal((await all).length, 8)
  assert.deepEqual(sent, Array.from({ length: 8 }, (_, i) => `/mf/search?q=fund%20${i}`), 'first come, first served')
  await rest(t)
})

test('what a person is waiting for goes ahead of background lookups', LIMIT, async (t) => {
  begin(t)
  const mid = EXPLORE_CATEGORIES.find((c) => c.key === 'mid')
  assert.ok(mid)
  const funds = Array.from({ length: 6 }, (_, i) => ({ schemeCode: 119000 + i, schemeName: `House ${i} Mid Cap Fund - Direct Plan - Growth`, fundHouse: `House ${i} Mutual Fund`, schemeCategory: 'Equity Scheme - Mid Cap Fund', isinGrowth: `INF00000000${i}`, isinDivReinvestment: null, nav: '120.0', date: '24-12-2026' }))
  const scheme = { meta: { fund_house: 'Taurus Mutual Fund', scheme_type: 'Open Ended Schemes', scheme_category: 'Other Scheme - Index Funds', scheme_code: 118881, scheme_name: HITS[0].schemeName }, data: [{ date: '24-12-2026', nav: '51.3162' }], status: 'SUCCESS' }
  answer = (path) => (path === '/mf/latest' ? reply(funds) : path === '/mf/118881' ? reply(scheme) : reply({ meta: {}, data: [{ date: '24-12-2025', nav: '100.0' }], status: 'SUCCESS' }))

  const screen = exploreCategory(mid)
  await flush()
  // The fund list, then as many year-ago lookups as the burst has room for.
  assert.deepEqual(sent, ['/mf/latest', '/mf/119000?startDate=2025-12-14&endDate=2026-01-14', '/mf/119001?startDate=2025-12-14&endDate=2026-01-14'])
  const opened = getScheme(118881)
  await advance(t, 100)
  assert.equal(sent[3], '/mf/118881', 'the fund someone opened is next, ahead of four waiting lookups')
  await advance(t, 400)
  assert.equal(sent.length, 8)
  assert.equal((await opened).meta.scheme_code, 118881)
  const result = await screen
  assert.equal(result.candidates, 6)
  assert.equal(result.ranked, 6)
  await rest(t)
})

test('after a refusal everything waits, then the refused request is sent again', LIMIT, async (t) => {
  begin(t)
  let refusals = 1
  answer = () => (refusals-- > 0 ? REFUSED : reply(HITS))
  const alpha = searchSchemes('alpha') // the one that is refused
  const others = Promise.all([searchSchemes('one'), searchSchemes('two')]) // these use up the burst
  const beta = searchSchemes('beta') // so this one is already waiting its turn
  await flush()
  assert.deepEqual(sent, ['/mf/search?q=alpha', '/mf/search?q=one', '/mf/search?q=two'])
  await advance(t, 450)
  assert.equal(sent.length, 3, 'nothing is sent during the pause, though the pace alone would have let "beta" go')
  await advance(t, 50)
  assert.deepEqual(sent.slice(3), ['/mf/search?q=alpha', '/mf/search?q=beta'], 'the refused request goes first, ahead of what was already waiting')
  assert.deepEqual(await alpha, HITS, 'the caller never saw the refusal')
  assert.deepEqual(await beta, HITS)
  assert.equal((await others).length, 2)
  await rest(t)
})

test('a refusal halves the pace, and a run of answers brings it back', LIMIT, async (t) => {
  begin(t)
  let batch = Promise.all(Array.from({ length: 5 }, (_, i) => searchSchemes(`slow ${i}`)))
  await flush()
  assert.equal(sent.length, 3)
  await advance(t, 100)
  assert.equal(sent.length, 3, 'one interval of the normal pace is no longer enough')
  await advance(t, 100)
  assert.equal(sent.length, 4)
  await advance(t, 200)
  assert.equal(sent.length, 5)
  await batch

  const run = Promise.all(Array.from({ length: 70 }, (_, i) => searchSchemes(`run ${i}`)))
  await advance(t, 70 * 200)
  assert.equal((await run).length, 70)
  await rest(t)

  sent = []
  batch = Promise.all(Array.from({ length: 5 }, (_, i) => searchSchemes(`quick ${i}`)))
  await flush()
  assert.equal(sent.length, 3)
  await advance(t, 100)
  assert.equal(sent.length, 4, 'back to one every 100 ms')
  await advance(t, 100)
  assert.equal(sent.length, 5)
  await batch
  await rest(t)
})

test('one request is sent again three times at most, then fails with a clear message', LIMIT, async (t) => {
  begin(t)
  answer = (path) => (path === '/mf/search?q=gamma' ? REFUSED : reply(HITS))
  const gamma = settled(searchSchemes('gamma'))
  await flush()
  for (let n = 1; n <= 4; n++) {
    assert.equal(sent.length, n)
    await advance(t, 500)
  }
  assert.equal(sent.length, 4, 'the first try and three more')
  const result = await gamma
  assert.ok('error' in result && isBusy(result.error), 'fails as "limiting requests", not as a bare HTTP 429')
  // The gate is not closed by one unlucky request: the next one is answered.
  const delta = searchSchemes('delta')
  await advance(t, 500)
  assert.deepEqual(await delta, HITS)
  await rest(t)
})

test('when the API keeps refusing, the gate closes: no more requests, and waiting work fails fast', LIMIT, async (t) => {
  begin(t)
  answer = () => REFUSED
  const waiting = Array.from({ length: 10 }, (_, i) => settled(searchSchemes(`h${i}`)))
  await advance(t, 6 * 500)
  const results = await Promise.all(waiting)
  assert.ok(results.every((r) => 'error' in r && isBusy(r.error)), 'all ten were told the service is limiting requests')
  // Ten requests retried on their own would have made forty tries.
  assert.ok(sent.length >= 8 && sent.length <= 12, `stopped after ${sent.length} refusals in a row`)

  const before = sent.length
  const late = await settled(searchSchemes('late'))
  assert.ok('error' in late && isBusy(late.error))
  await advance(t, 2_000)
  assert.equal(sent.length, before, 'nothing at all is sent while the gate is closed')

  await advance(t, 3_000)
  answer = () => reply(HITS)
  const after = searchSchemes('after')
  await advance(t, 500)
  assert.deepEqual(await after, HITS, 'and it opens again by itself')
  assert.equal(sent.length, before + 1)
  await rest(t)
})
