import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { resetStorage } from './setup'
import { EXPLORE_CATEGORIES, MF_GATE, clearMfCaches, exploreCategory, getAllSchemes, getScheme, loadLastScan, scanNewSchemes, searchSchemes } from '../src/lib/mf'
import { NetError } from '../src/lib/net'

// These tests are about what is asked and what is kept, not about pacing (see
// mf-gate.test.ts for that), so the gate is opened wide before the first request.
MF_GATE.perSecond = 10_000
MF_GATE.burst = 10_000
MF_GATE.refusalPauseMs = 1

// Replies below are trimmed copies of what api.mfapi.in sent on 2026-12-31.
const meta = (code: number, name: string, category: string, house = 'Test Mutual Fund') => ({ fund_house: house, scheme_type: 'Open Ended Schemes', scheme_category: category, scheme_code: code, scheme_name: name, isin_growth: null, isin_div_reinvestment: null })
const TAURUS = {
  meta: meta(118881, 'Taurus Nifty 50 Index Fund - Direct Plan - Growth', 'Other Scheme - Index Funds', 'Taurus Mutual Fund'),
  data: [
    { date: '24-12-2026', nav: '51.31620' },
    { date: '23-12-2026', nav: '51.81130' },
    { date: '24-12-2025', nav: '52.90000' },
  ],
  status: 'SUCCESS',
}
/** What the API answers for a code it does not know: HTTP 200 and an empty scheme. */
const UNKNOWN = { meta: { fund_house: '', scheme_type: '', scheme_category: '', scheme_code: 0, scheme_name: '', isin_growth: null, isin_div_reinvestment: null }, data: [], status: 'SUCCESS' }

interface BridgeRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}
interface BridgeReply {
  ok: boolean
  status: number
  body: string
}
/** The desktop app's bridge to its main process, as lib/net looks for it. */
const host = globalThis as unknown as { munora?: { netFetch: (req: BridgeRequest) => Promise<BridgeReply> } }

const realFetch = globalThis.fetch
let calls: string[] = []
let route: (url: string, init?: RequestInit) => Response | Promise<Response>
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
/** A request that never answers, but honours the abort signal the way a browser does. */
const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
/** What a promise has done after `ms`: its value, its error, or the word "pending". */
function outcome(p: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([p.then((v) => v, (e: unknown) => e), sleep(ms).then(() => 'pending')])
}

beforeEach(() => {
  calls = []
  route = () => json({ error: 'not stubbed' }, 404)
  resetStorage()
  clearMfCaches()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    return route(url, init)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete host.munora
})

test('a scheme is read once, with its NAVs oldest first, then served from memory', async () => {
  route = () => json(TAURUS)
  const s = await getScheme(118881)
  assert.equal(s.meta.scheme_name, 'Taurus Nifty 50 Index Fund - Direct Plan - Growth')
  assert.equal(s.meta.fund_house, 'Taurus Mutual Fund')
  assert.deepEqual(s.navs, [
    { date: '2025-12-24', nav: 52.9 },
    { date: '2026-12-23', nav: 51.8113 },
    { date: '2026-12-24', nav: 51.3162 },
  ])
  await getScheme(118881)
  assert.equal(calls.length, 1, 'second read served from memory')
  // Straight after the first read, so the copy in memory is not even a millisecond old.
  await getScheme(118881, 0)
  assert.equal(calls.length, 2, 'a max age of 0 forces a fresh read')
})

test('rows of a reply that are not NAVs are dropped, not shown as zero', async () => {
  route = () =>
    json({
      ...TAURUS,
      data: [{ date: '24-12-2026', nav: '51.31620' }, { date: '23-12-2026', nav: 'N.A.' }, { date: 'yesterday', nav: '50' }, { date: '22-12-2026', nav: '0' }, null, { date: '21-12-2026', nav: '50.5' }],
    })
  assert.deepEqual((await getScheme(118881)).navs, [
    { date: '2026-12-21', nav: 50.5 },
    { date: '2026-12-24', nav: 51.3162 },
  ])
})

test('an unknown scheme code is an error, not an empty fund', async () => {
  route = () => json(UNKNOWN)
  await assert.rejects(getScheme(999999), (e: unknown) => e instanceof NetError && /999999/.test(e.message))
  // Nothing was kept, so asking again asks the network again.
  await assert.rejects(getScheme(999999))
  assert.equal(calls.length, 2)
})

test('a reply that is not a scheme at all is a readable error', async () => {
  for (const body of [[], 'maintenance', { status: 'SUCCESS' }, { meta: null, data: [] }]) {
    route = () => json(body)
    await assert.rejects(getScheme(118881), (e: unknown) => e instanceof NetError && /could not be read/.test(e.message), JSON.stringify(body))
  }
  route = () => new Response('<html>502 Bad Gateway</html>', { status: 200 })
  await assert.rejects(getScheme(118881), (e: unknown) => e instanceof NetError && /could not be read/.test(e.message))
})

test('a failed refresh is never served from the cache afterwards', async () => {
  let down = true
  route = async () => {
    if (!down) return json(TAURUS)
    await sleep(40)
    return json({ error: 'bad gateway' }, 502)
  }
  const first = getScheme(118881)
  await sleep(5)
  const forced = getScheme(118881, 0)
  await assert.rejects(first)
  await assert.rejects(forced)
  down = false
  const before = calls.length
  const s = await getScheme(118881)
  assert.equal(s.meta.scheme_code, 118881)
  assert.equal(calls.length, before + 1, 'the network was asked again')
})

test('when a forced refresh fails, the copy already in memory is still served', async () => {
  route = () => json(TAURUS)
  await getScheme(118881)
  route = () => json({ error: 'bad gateway' }, 502)
  await assert.rejects(getScheme(118881, 0), (e: unknown) => e instanceof NetError && e.status === 502)
  const before = calls.length
  assert.equal((await getScheme(118881)).navs.length, 3)
  assert.equal(calls.length, before, 'served from memory, no new request')
})

test('a request that never answers fails with a readable error and is not kept', async () => {
  route = (_url, init) => hang(init)
  const result = await outcome(getScheme(555, undefined, 40), 1500)
  assert.ok(result instanceof NetError, `expected a timeout error, got ${String(result)}`)
  assert.match(result.message, /No response/)
  assert.equal(calls.length, 2, 'asked once, then once more')
  route = () => json({ ...TAURUS, meta: { ...TAURUS.meta, scheme_code: 555 } })
  assert.equal((await getScheme(555)).meta.scheme_code, 555, 'the next read starts a new request')
})

test('a search that never answers ends too, so the box cannot spin for ever', async () => {
  route = (_url, init) => hang(init)
  const result = await outcome(searchSchemes('parag parikh', 40), 1500)
  assert.ok(result instanceof NetError, `expected a timeout error, got ${String(result)}`)
  assert.match(result.message, /No response/)
})

// mfapi.in leaves about one request in twenty with no reply at all, on every route,
// and answers the same request at once when it is sent again.
test('a read left without a reply is asked once more, and that answer is used', async () => {
  const list = Array.from({ length: 5 }, (_, i) => ({ schemeCode: 100000 + i, schemeName: `Scheme ${i}` }))
  const reads: [name: string, run: () => Promise<unknown>, body: unknown][] = [
    ['search', () => searchSchemes('parag parikh', 40), list],
    ['scheme', () => getScheme(118881, 0, 40), TAURUS],
    ['whole list', () => getAllSchemes(40), list],
  ]
  for (const [name, run, body] of reads) {
    calls = []
    route = (_url, init) => (calls.length === 1 ? hang(init) : json(body))
    const started = Date.now()
    const result = await outcome(run(), 1500)
    assert.ok(!(result instanceof Error) && result !== 'pending', `${name}: answered, got ${String(result)}`)
    assert.equal(calls.length, 2, `${name}: sent twice`)
    assert.equal(calls[0], calls[1], `${name}: the same request both times`)
    assert.ok(Date.now() - started < 1000, `${name}: the first try was given up after its own short limit`)
  }
})

test('the second try waits longer than the first, and there is no third', async () => {
  const waits: number[] = []
  route = (_url, init) => {
    const started = Date.now()
    init?.signal?.addEventListener('abort', () => waits.push(Date.now() - started))
    return hang(init)
  }
  const result = await outcome(searchSchemes('parag parikh', 60), 3000)
  assert.ok(result instanceof NetError && /No response/.test(result.message), String(result))
  assert.equal(calls.length, 2)
  assert.ok(waits[0] >= 50 && waits[0] < 150, `first try waited ${waits[0]} ms`)
  assert.ok(waits[1] >= 170 && waits[1] < 400, `second try waited ${waits[1]} ms, three times as long`)
})

test('a failure that may pass is asked once more; a plain "no" from the API is not', async () => {
  // Server errors and unreadable replies come and go.
  for (const flaky of [() => json({ error: 'bad gateway' }, 502), () => new Response('<html>upstream timed out</html>', { status: 200 }), () => Promise.reject(new TypeError('fetch failed'))]) {
    calls = []
    route = () => (calls.length === 1 ? flaky() : json(TAURUS))
    assert.equal((await getScheme(118881, 0)).meta.scheme_code, 118881)
    assert.equal(calls.length, 2)
  }
  // "No such thing" will be the same answer the second time.
  for (const status of [400, 404, 410]) {
    calls = []
    route = () => json({ error: 'no' }, status)
    await assert.rejects(getScheme(118881, 0), (e: unknown) => e instanceof NetError && e.status === status)
    assert.equal(calls.length, 1, `HTTP ${status} is not asked again`)
  }
  // Nor is a reply that arrived whole but is not a scheme: the API answered.
  calls = []
  route = () => json(UNKNOWN)
  await assert.rejects(getScheme(999999, 0))
  assert.equal(calls.length, 1)
})

test('a refusal is repeated by the gate only, never a second time by the read', async () => {
  // The gate sends a refused request again three times, each after a pause.
  let refuse = true
  route = () => (refuse ? json({ error: 'slow down' }, 429) : json(TAURUS))
  await assert.rejects(getScheme(118881, 0), (e: unknown) => e instanceof NetError && e.status === 429 && /limiting requests/.test(e.message))
  assert.equal(calls.length, 4, 'four tries in all, not eight')
  // An answer ends the run of refusals, so the gate stays open for the tests that follow.
  refuse = false
  assert.equal((await getScheme(118881, 0)).meta.scheme_code, 118881)
})

test('search results keep only real scheme references', async () => {
  route = () => json([{ schemeCode: 122639, schemeName: ' Parag Parikh Flexi Cap Fund - Direct Plan - Growth ' }, { schemeCode: 'x', schemeName: 'Broken' }, { schemeCode: 5, schemeName: '' }, null, { schemeCode: '120716', schemeName: 'UTI Nifty 50 Index Fund - Direct Plan - Growth' }])
  assert.deepEqual(await searchSchemes('  flexi cap  '), [
    { schemeCode: 122639, schemeName: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth' },
    { schemeCode: 120716, schemeName: 'UTI Nifty 50 Index Fund - Direct Plan - Growth' },
  ])
  assert.equal(calls[0], 'https://api.mfapi.in/mf/search?q=flexi%20cap')
  route = () => json({ message: 'rate limited' })
  await assert.rejects(searchSchemes('flexi cap'), (e: unknown) => e instanceof NetError && /could not be read/.test(e.message))
})

test('two scans started together share one download and one result', async () => {
  const universe = (n: number) => Array.from({ length: n }, (_, i) => ({ schemeCode: 100000 + i, schemeName: `Scheme ${i}` }))
  route = () => json(universe(1000))
  assert.equal((await scanNewSchemes()).baseline, true)
  route = async () => {
    await sleep(20)
    return json(universe(1007))
  }
  const before = calls.length
  const [a, b] = await Promise.all([scanNewSchemes(), scanNewSchemes()])
  assert.equal(a.newSchemes.length, 7)
  assert.equal(b.newSchemes.length, 7)
  assert.equal(calls.length, before + 1, 'one download')
  assert.equal(loadLastScan()?.newSchemes.length, 7, 'the saved scan still lists the new schemes')
})

test('a scan that fails leaves the last good scan and its baseline alone', async () => {
  const universe = (n: number) => Array.from({ length: n }, (_, i) => ({ schemeCode: 100000 + i, schemeName: `Scheme ${i}` }))
  route = () => json(universe(1000))
  await scanNewSchemes()
  route = () => json(universe(1003))
  assert.equal((await scanNewSchemes()).newSchemes.length, 3)
  for (const bad of [() => json({ error: 'down' }, 503), () => json([]), () => json({ not: 'a list' })]) {
    route = bad
    await assert.rejects(scanNewSchemes(), (e: unknown) => e instanceof NetError)
    assert.equal(loadLastScan()?.newSchemes.length, 3, 'the saved scan is untouched')
  }
  // The baseline was not replaced by the failed scans either: nothing is new now.
  route = () => json(universe(1003))
  assert.equal((await scanNewSchemes()).newSchemes.length, 0)
})

// mfapi.in sends no CORS header on /mf/{code}, /mf/{code}/latest and /mf, so a page
// cannot read those replies. Node has no CORS and would let a plain fetch through,
// which is why the transport is pinned here rather than left to a live check.
test('every request goes through the app transport, never the page fetch', async () => {
  const mid = EXPLORE_CATEGORIES.find((c) => c.key === 'mid')
  assert.ok(mid)
  const latest = [
    { schemeCode: 119775, schemeName: 'Kotak Mid Cap Fund - Direct Plan - Growth', fundHouse: 'Kotak Mahindra Mutual Fund', schemeType: 'Open Ended Schemes', schemeCategory: 'Equity Schemes - Mid Cap Fund', isinGrowth: 'INF174K01LS2', isinDivReinvestment: null, nav: '160.5', date: '24-12-2026' },
    { schemeCode: 118989, schemeName: 'HDFC Mid Cap Fund - Direct Plan - Growth Option', fundHouse: 'HDFC Mutual Fund', schemeType: 'Open Ended Schemes', schemeCategory: 'Equity Scheme - Mid Cap Fund', isinGrowth: 'INF179K01XQ0', isinDivReinvestment: null, nav: '220.0', date: '24-12-2026' },
  ]
  const seen: BridgeRequest[] = []
  const reply = (body: unknown): BridgeReply => ({ ok: true, status: 200, body: JSON.stringify(body) })
  host.munora = {
    netFetch: async (req) => {
      seen.push(req)
      const path = req.url.replace('https://api.mfapi.in', '')
      if (path === '/mf/118881') return reply(TAURUS)
      if (path.startsWith('/mf/search?q=')) return reply([{ schemeCode: 118881, schemeName: TAURUS.meta.scheme_name }])
      if (path === '/mf') return reply(latest.map((r) => ({ schemeCode: r.schemeCode, schemeName: r.schemeName })))
      if (path === '/mf/latest') return reply(latest)
      if (/^\/mf\/\d+\?startDate=\d{4}-\d{2}-\d{2}&endDate=\d{4}-\d{2}-\d{2}$/.test(path)) return reply({ meta: {}, data: [{ date: '24-12-2025', nav: '100.0' }], status: 'SUCCESS' })
      return { ok: false, status: 404, body: '' }
    },
  }
  assert.equal((await getScheme(118881)).navs.length, 3)
  assert.equal((await searchSchemes('taurus nifty')).length, 1)
  assert.equal((await scanNewSchemes()).total, 2)
  const screen = await exploreCategory(mid)
  assert.equal(screen.ranked, 2)

  assert.equal(calls.length, 0, 'the page fetch was never used')
  assert.deepEqual(
    seen.map((r) => r.url.replace('https://api.mfapi.in', '')).sort(),
    ['/mf', '/mf/118881', '/mf/118989?startDate=2025-12-14&endDate=2026-01-14', '/mf/119775?startDate=2025-12-14&endDate=2026-01-14', '/mf/latest', '/mf/search?q=taurus%20nifty'],
  )
  for (const r of seen) {
    assert.equal(r.method, 'GET', r.url)
    assert.equal(r.body, undefined, r.url)
    assert.ok(typeof r.timeoutMs === 'number' && r.timeoutMs >= 1000 && r.timeoutMs <= 90_000, `${r.url} carries a timeout`)
  }
})

test('what the transport reports is turned into errors a person can read', async () => {
  let answer: BridgeReply = { ok: false, status: 0, body: 'getaddrinfo ENOTFOUND api.mfapi.in' }
  host.munora = { netFetch: async () => answer }
  // The transport itself failed: offline, DNS, blocked.
  await assert.rejects(getScheme(118881), (e: unknown) => e instanceof NetError && e.status === 0 && /Could not reach the server/.test(e.message) && !/ENOTFOUND/.test(e.message))
  answer = { ok: false, status: 503, body: '<html>Service Unavailable</html>' }
  await assert.rejects(getScheme(118881), (e: unknown) => e instanceof NetError && e.status === 503)
  answer = { ok: true, status: 200, body: '<html>maintenance</html>' }
  await assert.rejects(getScheme(118881), (e: unknown) => e instanceof NetError && /could not be read/.test(e.message))
  answer = { ok: true, status: 200, body: JSON.stringify(TAURUS) }
  assert.equal((await getScheme(118881)).meta.scheme_code, 118881, 'nothing from the failures was kept')
  assert.equal(calls.length, 0)
})

test('a transport that never answers cannot hold a request open for ever', async () => {
  host.munora = { netFetch: () => new Promise<BridgeReply>(() => {}) }
  // Two tries, of 40 ms and 120 ms; lib/net allows the transport 2 s of grace on each.
  const result = await outcome(getScheme(118881, undefined, 40), 6000)
  assert.ok(result instanceof NetError, `expected a timeout error, got ${String(result)}`)
  assert.match(result.message, /No response/)
})

test('a search nobody is waiting for any more is not sent a second time', async () => {
  // The first try stalls, and before it is given up the text in the box has changed.
  route = (_url, init) => hang(init)
  const moved = new AbortController()
  const pending = outcome(searchSchemes('parag parikh', 40, moved.signal), 1500)
  await sleep(10)
  moved.abort()
  const result = await pending
  assert.ok(result instanceof NetError && /No response/.test(result.message), String(result))
  assert.equal(calls.length, 1, 'the request was not repeated for an answer that would be thrown away')

  // A search that is still wanted is asked again, exactly as before.
  calls = []
  const kept = new AbortController()
  await outcome(searchSchemes('parag parikh', 40, kept.signal), 1500)
  assert.equal(calls.length, 2)
})
