import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { resetStorage } from './setup'
import { cachedMacro, getMacro, inflateBy, inflationFraction, macroCountry, macroHasData, macroLabel } from '../src/lib/macro'
import { NetError } from '../src/lib/net'

// World Bank replies are [paging, rows]; these are trimmed copies of real ones (2026-12-31).
const wb = (rows: { date: string; value: number | null }[] | null) => [{ page: 1, pages: 1, per_page: 20, total: rows?.length ?? 0 }, rows]
const INFLATION = wb([
  { date: '2025', value: 2.39884954182294 },
  { date: '2024', value: 4.9530355097366 },
  { date: '2023', value: 5.64914318907925 },
])
const LENDING = wb([
  { date: '2025', value: null },
  { date: '2024', value: 8.9 },
])
/** What the API sends for an economy it has no figures for (Taiwan, for one). */
const NOTHING = [{ page: 0, pages: 0, per_page: 0, total: 0, sourceid: null, lastupdated: null }, null]

const realFetch = globalThis.fetch
let calls: string[] = []
let route: (url: string, init?: RequestInit) => Response | Promise<Response>
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
function outcome(p: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([p.then((v) => v, (e: unknown) => e), sleep(ms).then(() => 'pending')])
}
const healthy = (url: string) => json(url.includes('FP.CPI.TOTL.ZG') ? INFLATION : LENDING)

beforeEach(() => {
  calls = []
  route = healthy
  resetStorage()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    return route(url, init)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

test('a snapshot keeps the newest published year of each indicator and is cached', async () => {
  const snap = await getMacro('INR')
  assert.equal(snap.countryName, 'India')
  assert.deepEqual(snap.series.inflation.latest, { year: 2025, value: 2.4 })
  assert.deepEqual(snap.series.inflation.history.map((p) => p.year), [2023, 2024, 2025])
  assert.deepEqual(snap.series.lendingRate.latest, { year: 2024, value: 8.9 }, 'years without a value are skipped')
  assert.equal(calls.length, 5)
  assert.ok(calls.every((u) => u.includes('/country/IND/')))
  await getMacro('INR')
  assert.equal(calls.length, 5, 'second read served from the cache')
  assert.deepEqual(cachedMacro('INR')?.series.inflation.latest, { year: 2025, value: 2.4 })
})

test('an indicator that failed to load is retried, not remembered as missing', async () => {
  route = (url) => (url.includes('FP.CPI.TOTL.ZG') ? json({ message: 'bad gateway' }, 502) : healthy(url))
  const partial = await getMacro('INR')
  assert.equal(partial.series.inflation.latest, undefined)
  assert.deepEqual(partial.series.lendingRate.latest, { year: 2024, value: 8.9 })
  assert.equal(cachedMacro('INR'), null, 'a partial snapshot is not saved')

  route = healthy
  const before = calls.length
  const full = await getMacro('INR')
  assert.ok(calls.length > before, 'the network was asked again')
  assert.deepEqual(full.series.inflation.latest, { year: 2025, value: 2.4 })
})

test('a refresh that fails for one indicator keeps the figure already stored', async () => {
  const first = await getMacro('INR')
  assert.equal(first.incomplete, undefined)

  route = (url) => (url.includes('FP.CPI.TOTL.ZG') ? json({ message: 'bad gateway' }, 502) : healthy(url))
  const refreshed = await getMacro('INR', true)
  assert.deepEqual(refreshed.incomplete, ['inflation'], 'the indicator that failed is named')
  assert.equal(macroLabel('inflation'), 'Inflation (CPI)')
  assert.deepEqual(refreshed.series.inflation.latest, { year: 2025, value: 2.4 }, 'its earlier figure is still shown')
  assert.deepEqual(cachedMacro('INR'), first, 'the complete snapshot stored earlier is untouched')
})

test('a refresh that fails completely is an error, and the stored copy survives it', async () => {
  const first = await getMacro('INR')
  route = () => json({ message: 'down' }, 503)
  await assert.rejects(getMacro('INR', true), (err: unknown) => err instanceof NetError && err.status === 503)
  assert.deepEqual(cachedMacro('INR'), first)
})

test('callers that ask at the same time share one set of requests', async () => {
  const [a, b] = await Promise.all([getMacro('INR'), getMacro('INR', true)])
  assert.equal(calls.length, 5)
  assert.equal(a, b)
})

test('an economy with no published figures is not an error, and is not asked for again', async () => {
  route = () => json(NOTHING)
  const snap = await getMacro('KWD')
  assert.equal(snap.series.inflation.latest, undefined)
  assert.deepEqual(snap.series.gdpGrowth.history, [])
  assert.equal(macroHasData(snap), false)
  const before = calls.length
  await getMacro('KWD')
  assert.equal(calls.length, before)
})

test('an empty snapshot is checked again after a day, a full one is kept for a month', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T00:00:00Z') })
  route = () => json(NOTHING)
  await getMacro('KWD')
  route = healthy
  await getMacro('INR')
  t.mock.timers.tick(25 * 3600 * 1000)
  assert.equal(cachedMacro('KWD'), null, 'nothing to show, so it is asked for again soon')
  assert.ok(cachedMacro('INR'), 'figures are annual, a day changes nothing')
  t.mock.timers.tick(30 * 24 * 3600 * 1000)
  assert.equal(cachedMacro('INR'), null)
})

test('the API\'s own error reply is a failure, not an economy without figures', async () => {
  // What api.worldbank.org sends, with HTTP 200, for a country or indicator it rejects.
  route = () => json([{ message: [{ id: '120', key: 'Invalid value', value: 'The provided parameter value is not valid' }] }])
  await assert.rejects(getMacro('INR'), (err: unknown) => err instanceof NetError && /could not be read/.test(err.message))
  assert.equal(cachedMacro('INR'), null)
})

test('a reply in any other shape is a failure too, never an economy without figures', async () => {
  const paging = { page: 1, pages: 1, per_page: 100, total: 2 }
  const replies: [what: string, body: unknown][] = [
    ['an object', { error: 'maintenance' }],
    ['text', 'Service temporarily unavailable'],
    ['null', null],
    ['an empty list', []],
    ['paging with no rows after it', [paging]],
    ['a list that does not start with paging', ['2025', null]],
    ['rows that are an object', [paging, { date: '2025', value: 2.4 }]],
    ['rows that are text', [paging, 'no data']],
    // Not a shape the API is known to send, but an error must not pass for an empty answer.
    ['an error message with a second element', [{ message: [{ id: '120', key: 'Invalid value' }] }, null]],
  ]
  for (const [what, body] of replies) {
    route = () => json(body)
    await assert.rejects(getMacro('INR', true), (err: unknown) => err instanceof NetError && /could not be read/.test(err.message), what)
    assert.equal(cachedMacro('INR'), null, what)
  }
  // Rows that hold something other than figures are passed over, not fatal.
  route = () => json([paging, [null, { date: 'n/a', value: 3 }, { date: '2024', value: '5' }, { date: '2023', value: 5.64914318907925 }, {}]])
  const snap = await getMacro('INR', true)
  assert.deepEqual(snap.series.inflation.history, [{ year: 2023, value: 5.65 }])
})

test('Taiwan is not offered, because the World Bank publishes nothing for it', async () => {
  assert.equal(macroCountry('TWD'), undefined)
  assert.deepEqual(macroCountry('INR'), ['IND', 'India'])
  // Asking anyway is refused at once, without a request to anyone.
  await assert.rejects(getMacro('TWD'), /No national statistics are mapped for TWD\./)
  await assert.rejects(getMacro('XXX', true), /No national statistics are mapped for XXX\./)
  assert.deepEqual(calls, [])
})

test('inflation is handed to the planning maths as a fraction', async () => {
  const snap = await getMacro('INR')
  assert.equal(inflationFraction(snap), 0.024)
  assert.equal(inflationFraction(null), undefined)
  assert.equal(inflationFraction(undefined), undefined)
  route = () => json(NOTHING)
  assert.equal(inflationFraction(await getMacro('KWD')), undefined, 'no figure, no rate: the caller falls back to its own')
  // 100 today costs 121 after two years of 10% inflation, and the same after none.
  assert.ok(Math.abs(inflateBy(100, 0.1, 2) - 121) < 1e-9)
  assert.equal(inflateBy(100, 0, 30), 100)
  assert.equal(inflateBy(100, 0.1, 0), 100)
})

test('a damaged cache is ignored instead of crashing the page', () => {
  for (const stored of ['null', '[1,2]', '"text"', '{"INR":null}', '{"INR":{"fetchedAt":"soon"}}', `{"INR":{"fetchedAt":${Date.now()},"series":{}}}`, '{not json']) {
    localStorage.setItem('munora-macro-v2', stored)
    assert.equal(cachedMacro('INR'), null, stored)
  }
})

test('a stored snapshot is used only when every part of it has the expected shape', async () => {
  const good = await getMacro('INR')
  const keep = (snap: unknown) => localStorage.setItem('munora-macro-v2', JSON.stringify({ INR: snap }))
  keep(good)
  assert.deepEqual(cachedMacro('INR'), good, 'a whole snapshot is served as it was saved')

  const inflation = good.series.inflation
  const withInflation = (part: Record<string, unknown>) => ({ ...good, series: { ...good.series, inflation: { ...inflation, ...part } } })
  const damaged: [what: string, snap: unknown][] = [
    // The page reads latest.value, so a null there used to take the page down.
    ['a null where the newest figure belongs', withInflation({ latest: null })],
    ['a newest figure with no value', withInflation({ latest: { year: 2025 } })],
    ['a null in the history', withInflation({ history: [null] })],
    ['a year written as text', withInflation({ history: [{ year: '2025', value: 2.4 }] })],
    ['a value that is not a number', withInflation({ history: [{ year: 2025, value: null }] })],
    ['a history that is not a list', withInflation({ history: 'none' })],
    ['no history', withInflation({ history: undefined })],
    ['an indicator missing', { ...good, series: { ...good.series, realRate: undefined } }],
    ['an indicator that is null', { ...good, series: { ...good.series, gdpGrowth: null } }],
    ['no series at all', { ...good, series: null }],
    ['no country name', { ...good, countryName: undefined }],
    ['no time of loading', { ...good, fetchedAt: null }],
    ['no source', { ...good, source: 7 }],
  ]
  for (const [what, snap] of damaged) {
    keep(snap)
    assert.equal(cachedMacro('INR'), null, what)
  }

  // One damaged entry does not take the others with it.
  localStorage.setItem('munora-macro-v2', JSON.stringify({ INR: good, USD: { ...good, currency: 'USD', series: null } }))
  assert.deepEqual(cachedMacro('INR'), good)
  assert.equal(cachedMacro('USD'), null)
  // A list is not a cache, even one that holds a good snapshot.
  localStorage.setItem('munora-macro-v2', JSON.stringify([good]))
  assert.equal(cachedMacro('0'), null)
  // And a damaged entry is simply loaded again.
  keep(withInflation({ latest: null }))
  const before = calls.length
  assert.deepEqual((await getMacro('INR')).series.inflation.latest, { year: 2025, value: 2.4 })
  assert.equal(calls.length, before + 5)
})

test('a snapshot saved before partial loads stopped being stored is not trusted', async () => {
  // The older cache could hold a failed indicator as "no data" for a month.
  const poisoned = await getMacro('INR')
  localStorage.setItem('munora-macro-v1', JSON.stringify({ INR: { ...poisoned, series: { ...poisoned.series, inflation: { ...poisoned.series.inflation, latest: undefined, history: [] } } } }))
  localStorage.removeItem('munora-macro-v2')
  assert.equal(cachedMacro('INR'), null)
  await getMacro('INR')
  assert.equal(localStorage.getItem('munora-macro-v1'), null, 'the old cache is removed once a good snapshot is saved')
})

test('a request that never answers gives up with a readable error', async () => {
  route = (_url, init) => hang(init)
  const result = await outcome(getMacro('INR', true, 40), 1500)
  assert.ok(result instanceof NetError, `expected a timeout error, got ${String(result)}`)
  assert.match(result.message, /No response/)
})

test('a transport that ignores the abort signal still gives up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  route = () => new Promise<Response>(() => {})
  const settled = getMacro('INR', true, 40).then((v) => v, (e: unknown) => e)
  t.mock.timers.tick(2_100)
  const result = await settled
  assert.ok(result instanceof NetError, `expected a timeout error, got ${String(result)}`)
  assert.match(result.message, /No response/)
})

test('a reply that stalls part-way through its body is a readable error too', async () => {
  // The headers arrive, then the body never finishes: reading it fails with a bare abort.
  route = () => {
    const res = new Response('[', { status: 200 })
    Object.defineProperty(res, 'text', { value: () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')) })
    return res
  }
  await assert.rejects(getMacro('INR', true), (err: unknown) => err instanceof NetError && /No response|Could not reach/.test(err.message))
})
