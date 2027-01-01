import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { COINGECKO_MAX_DAYS, clearQuoteCache, fetchDailyHistory, fetchQuotes, majorUnits, parseCoinGeckoPrices, parseCoinGeckoSearch, parseGoldApi, parseYahooHistory, parseYahooQuote, parseYahooSearch, quoteKey, searchInstruments, withDayMove, yahooDailyUrl } from '../src/lib/quotes'
import { parseFxSeries } from '../src/lib/fxHistory'
import { mapLimit, NetError, withTimeout } from '../src/lib/net'

// Shapes below are trimmed copies of real replies captured from each feed.
const yahoo = (meta: Record<string, unknown>, timestamp: number[] = [], close: (number | null)[] = []) => ({ chart: { result: [{ meta, timestamp, indicators: { quote: [{ close }] } }], error: null } })
const AAPL = yahoo({ currency: 'USD', symbol: 'AAPL', fullExchangeName: 'NasdaqGS', instrumentType: 'EQUITY', regularMarketTime: 1798664401, gmtoffset: -18000, regularMarketPrice: 339.98, regularMarketChangePercent: -0.996, longName: 'Apple Inc.', chartPreviousClose: 343.4 })
const VOD = yahoo({ currency: 'GBp', symbol: 'VOD.L', fullExchangeName: 'LSE', instrumentType: 'EQUITY', regularMarketTime: 1798649454, regularMarketPrice: 126.5, regularMarketChangePercent: 0.437, chartPreviousClose: 125.95, shortName: 'VODAFONE GROUP PLC' })
const NOT_FOUND = { chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } }
// The gold contract, a few dollars above spot and down half a percent on the day.
const GOLD_FUTURES = yahoo({ currency: 'USD', symbol: 'GC=F', fullExchangeName: 'COMEX', instrumentType: 'FUTURE', regularMarketTime: 1798697000, regularMarketPrice: 3582, chartPreviousClose: 3600 })

test('a stock quote is read from the chart metadata', () => {
  const q = parseYahooQuote(AAPL, 'AAPL')
  assert.equal(q.price, 339.98)
  assert.equal(q.prevClose, 343.4)
  assert.equal(q.changePct, -0.996)
  assert.equal(q.currency, 'USD')
  assert.equal(q.at, 1798664401000)
  assert.equal(q.name, 'Apple Inc.')
  assert.equal(q.exchange, 'NasdaqGS')
})

test('London prices quoted in pence are converted to pounds', () => {
  const q = parseYahooQuote(VOD, 'VOD.L')
  assert.equal(q.currency, 'GBP')
  assert.ok(Math.abs(q.price - 1.265) < 1e-9)
  assert.ok(Math.abs(q.prevClose! - 1.2595) < 1e-9)
  assert.deepEqual(majorUnits('ZAc'), { currency: 'ZAR', divisor: 100 })
  assert.deepEqual(majorUnits('usd'), { currency: 'USD', divisor: 1 })
  assert.deepEqual(majorUnits(undefined), { currency: 'USD', divisor: 1 })
})

test('the day change is derived when the feed omits it', () => {
  const q = parseYahooQuote(yahoo({ currency: 'INR', regularMarketPrice: 110, chartPreviousClose: 100 }), 'X.NS')
  assert.ok(Math.abs(q.changePct! - 10) < 1e-9)
  const noPrev = parseYahooQuote(yahoo({ currency: 'INR', regularMarketPrice: 110 }), 'X.NS')
  assert.equal(noPrev.prevClose, undefined)
  assert.equal(noPrev.changePct, undefined)
})

test('unknown symbols and malformed replies fail with a readable message, never a crash', () => {
  assert.throws(() => parseYahooQuote(NOT_FOUND, 'NOPE'), (e: unknown) => e instanceof NetError && /delisted/.test(e.message))
  for (const junk of [null, undefined, 'oops', 42, {}, { chart: {} }, { chart: { result: [] } }, yahoo({ currency: 'USD' }), yahoo({ regularMarketPrice: 0 }), yahoo({ regularMarketPrice: -3 })]) {
    assert.throws(() => parseYahooQuote(junk, 'X'), NetError)
  }
})

test('history skips missing closes and dates each bar in the exchange time zone', () => {
  const nyse = yahoo({ currency: 'USD', gmtoffset: -18000 }, [1767191400, 1767277800, 1767364200], [271.86, null, 270.5])
  assert.deepEqual(parseYahooHistory(nyse, 'AAPL'), [
    { date: '2025-12-31', price: 271.86 },
    { date: '2026-01-02', price: 270.5 },
  ])
  // Sydney opens at 10:00 local, which is 23:00 UTC the day before.
  const sydneyOpen = Date.UTC(2026, 0, 4, 23, 0) / 1000
  assert.deepEqual(parseYahooHistory(yahoo({ currency: 'AUD', gmtoffset: 39600 }, [sydneyOpen], [42]), 'BHP.AX'), [{ date: '2026-01-05', price: 42 }])
  // Pence history is converted too.
  assert.deepEqual(parseYahooHistory(yahoo({ currency: 'GBp', gmtoffset: 0 }, [Date.UTC(2026, 0, 5, 8) / 1000], [250]), 'X.L'), [{ date: '2026-01-05', price: 2.5 }])
  assert.deepEqual(parseYahooHistory(yahoo({ currency: 'USD' }), 'X'), [])
})

// New York, 27 to 31 December 2024: each bar is stamped with its 09:30 open, and the
// feed says the session of the 31st runs until 16:00 local. Long past, so nothing here
// depends on the clock of the machine running the tests.
const nyOpen = (day: number) => Date.UTC(2024, 11, day, 14, 30) / 1000
const nyClose31 = Date.UTC(2024, 11, 31, 21, 0)
const VTI_DAILY = yahoo(
  { currency: 'USD', symbol: 'VTI', gmtoffset: -18000, currentTradingPeriod: { regular: { start: nyOpen(31), end: nyClose31 / 1000 } } },
  [nyOpen(27), nyOpen(30), nyOpen(31)],
  [294.1, 290.9, 289.8],
)

test('the bar of a session still trading is not a close, and is left out when closes are asked for', () => {
  const closed = [
    { date: '2024-12-27', price: 294.1 },
    { date: '2024-12-30', price: 290.9 },
  ]
  const live = { date: '2024-12-31', price: 289.8 }
  // Mid-session, and one second before the bell.
  assert.deepEqual(parseYahooHistory(VTI_DAILY, 'VTI', Date.UTC(2024, 11, 31, 16, 0)), closed)
  assert.deepEqual(parseYahooHistory(VTI_DAILY, 'VTI', nyClose31 - 1000), closed)
  // At the bell the bar is final.
  assert.deepEqual(parseYahooHistory(VTI_DAILY, 'VTI', nyClose31), [...closed, live])
  // Before the open nothing is stamped inside the session yet, so nothing is dropped.
  const beforeOpen = yahoo({ currency: 'USD', gmtoffset: -18000, currentTradingPeriod: { regular: { start: nyOpen(31), end: nyClose31 / 1000 } } }, [nyOpen(27), nyOpen(30)], [294.1, 290.9])
  assert.deepEqual(parseYahooHistory(beforeOpen, 'VTI', Date.UTC(2024, 11, 31, 9, 0)), closed)
  // A chart wants the price so far, so without the time everything is kept.
  assert.deepEqual(parseYahooHistory(VTI_DAILY, 'VTI'), [...closed, live])
  // A reply that does not say when the session ends cannot be second-guessed.
  const noSession = yahoo({ currency: 'USD', gmtoffset: -18000 }, [nyOpen(30), nyOpen(31)], [290.9, 289.8])
  assert.equal(parseYahooHistory(noSession, 'VTI', Date.UTC(2024, 11, 31, 16, 0)).length, 2)
})

test('the daily request reaches from a few days before the start to a day past now', () => {
  const url = new URL(yahooDailyUrl('RELIANCE.NS', '2024-01-10', Date.UTC(2026, 11, 31, 12)))
  assert.equal(url.pathname, '/v8/finance/chart/RELIANCE.NS')
  assert.equal(url.searchParams.get('interval'), '1d')
  assert.equal(Number(url.searchParams.get('period1')), Date.UTC(2024, 0, 5) / 1000)
  assert.equal(Number(url.searchParams.get('period2')), Date.UTC(2027, 0, 1, 12) / 1000)
  // Symbols with characters a URL treats specially survive.
  assert.ok(yahooDailyUrl('GC=F', '2026-01-01', 0).includes('/chart/GC%3DF?'))
})

test('search results drop option chains and entries without a symbol', () => {
  const hits = parseYahooSearch({
    quotes: [
      { symbol: 'RELIANCE.NS', longname: 'Reliance Industries Limited', shortname: 'RELIANCE INDUSTRIES LTD', exchDisp: 'NSE', typeDisp: 'Equity', quoteType: 'EQUITY' },
      { symbol: 'AAPL270115C00100000', shortname: 'AAPL Jan 2027 100 call', quoteType: 'OPTION' },
      { shortname: 'no symbol' },
      { symbol: '^NSEI', exchDisp: 'NSE', typeDisp: 'Index', quoteType: 'INDEX' },
    ],
  })
  assert.deepEqual(hits, [
    { kind: 'security', symbol: 'RELIANCE.NS', name: 'Reliance Industries Limited', detail: 'NSE · Equity' },
    { kind: 'security', symbol: '^NSEI', name: '^NSEI', detail: 'NSE · Index' },
  ])
  assert.deepEqual(parseYahooSearch(null), [])
  assert.deepEqual(parseYahooSearch({ quotes: 'nope' }), [])
})

test('crypto prices report which ids were not found', () => {
  const { quotes, missing } = parseCoinGeckoPrices({ bitcoin: { usd: 51233, usd_24h_change: 5.1613365912887215, last_updated_at: 1798697881 }, ethereum: { usd: 110, usd_24h_change: 10 } }, ['bitcoin', 'ethereum', 'not-a-coin'])
  assert.deepEqual(missing, ['not-a-coin'])
  assert.equal(quotes[0].price, 51233)
  assert.equal(quotes[0].at, 1798697881000)
  assert.equal(quotes[0].currency, 'USD')
  assert.ok(Math.abs(quotes[1].prevClose! - 100) < 1e-9, 'previous value implied by the 24h change')
  assert.deepEqual(parseCoinGeckoPrices(null, ['x']).missing, ['x'])
})

test('crypto search maps coins to feed ids with display tickers', () => {
  assert.deepEqual(parseCoinGeckoSearch({ coins: [{ id: 'solana', name: 'Solana', symbol: 'SOL', market_cap_rank: 7 }, { name: 'no id' }] }), [{ kind: 'crypto', symbol: 'solana', name: 'Solana', ticker: 'SOL', detail: 'Rank #7' }])
})

test('metal spot prices parse, and an unknown metal is an error', () => {
  const q = parseGoldApi({ currency: 'USD', name: 'Gold', price: 3565.719971, symbol: 'XAU', updatedAt: '2026-12-31T06:17:57Z' }, 'XAU')
  assert.equal(q.price, 3565.719971)
  assert.equal(q.currency, 'USD')
  assert.equal(q.at, Date.parse('2026-12-31T06:17:57Z'))
  assert.equal(q.prevClose, undefined)
  assert.throws(() => parseGoldApi({ error: 'Symbol not found' }, 'ZZZ'), NetError)
})

test('an exchange-rate series is sorted and cleaned', () => {
  const json = { rates: { '2026-12-02': { INR: 92.99 }, '2026-12-01': { INR: 92.5 }, bogus: { INR: 1 }, '2026-12-03': { EUR: 0.9 }, '2026-12-04': { INR: 0 } } }
  assert.deepEqual(parseFxSeries(json, 'INR'), [
    { date: '2026-12-01', rate: 92.5 },
    { date: '2026-12-02', rate: 92.99 },
  ])
  assert.deepEqual(parseFxSeries(null, 'INR'), [])
})

test('a day move laid over a quote gives its previous close, and a move that makes no sense is ignored', () => {
  const spot = parseGoldApi({ currency: 'USD', name: 'Gold', price: 3550, symbol: 'XAU', updatedAt: '2026-12-31T06:17:57Z' }, 'XAU')
  assert.equal(spot.changePct, undefined)
  const moved = withDayMove(spot, -0.5)
  assert.equal(moved.changePct, -0.5)
  assert.ok(Math.abs(moved.prevClose! - 3550 / 0.995) < 1e-9)
  // The price and where it came from are the spot quote's own.
  assert.equal(moved.price, 3550)
  assert.equal(moved.source, spot.source)
  assert.equal(withDayMove(spot, 0).prevClose, 3550)
  for (const bad of [undefined, NaN, Infinity, -100, -250]) assert.equal(withDayMove(spot, bad), spot)
})

// ---------- end to end against a stubbed network ----------

const realFetch = globalThis.fetch
let calls: string[] = []
/** Set by a test to make the gold contract's quote unavailable. */
let futuresDown = false
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  calls = []
  futuresDown = false
  clearQuoteCache()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('/v8/finance/chart/VTI') && url.includes('period1=')) return json(VTI_DAILY)
    if (url.includes('/v8/finance/chart/BAD') && url.includes('period1=')) return json(NOT_FOUND, 404)
    if (url.includes('coingecko.com') && url.includes('market_chart')) return json(coinChart())
    if (url.includes('/v8/finance/chart/AAPL')) return json(AAPL)
    if (url.includes('/v8/finance/chart/NOPE')) return json(NOT_FOUND, 404)
    if (url.includes('/v8/finance/chart/DOWN')) throw new TypeError('fetch failed')
    if (url.includes(`/v8/finance/chart/${encodeURIComponent('GC=F')}`)) return futuresDown ? json(NOT_FOUND, 404) : json(GOLD_FUTURES)
    if (url.includes('coingecko.com') && url.includes('simple/price')) return json({ bitcoin: { usd: 51233, usd_24h_change: 5, last_updated_at: 1798697881 } })
    if (url.includes('gold-api.com/price/XAU')) return json({ currency: 'USD', name: 'Gold', price: 3565.72, symbol: 'XAU', updatedAt: '2026-12-31T06:17:57Z' })
    if (url.includes('/v1/finance/search')) return json({ quotes: [{ symbol: 'AAPL', longname: 'Apple Inc.', exchDisp: 'NASDAQ', typeDisp: 'Equity', quoteType: 'EQUITY' }] })
    return json({ error: 'not stubbed' }, 404)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

test('one bad symbol or one failed request never blocks the other quotes', async () => {
  const refs = [
    { kind: 'security', symbol: 'AAPL' },
    { kind: 'security', symbol: 'NOPE' },
    { kind: 'security', symbol: 'DOWN' },
    { kind: 'crypto', symbol: 'bitcoin' },
    { kind: 'crypto', symbol: 'not-a-coin' },
    { kind: 'metal', symbol: 'XAU' },
  ] as const
  const { quotes, errors } = await fetchQuotes([...refs])
  assert.deepEqual([...quotes.keys()].sort(), ['crypto:bitcoin', 'metal:XAU', 'security:AAPL'])
  assert.deepEqual([...errors.keys()].sort(), ['crypto:not-a-coin', 'security:DOWN', 'security:NOPE'])
  assert.equal(quotes.get(quoteKey(refs[0]))!.price, 339.98)
  assert.match(errors.get('security:DOWN')!, /Could not reach/)
  for (const msg of errors.values()) assert.ok(msg.length > 0)
})

test('a metal is priced at spot and takes its day change from the futures contract', async () => {
  const gold = { kind: 'metal', symbol: 'XAU' } as const
  const { quotes, errors } = await fetchQuotes([gold])
  const q = quotes.get(quoteKey(gold))!
  assert.equal(errors.size, 0)
  // Spot price and source, not the contract's 3,582.
  assert.equal(q.price, 3565.72)
  assert.equal(q.source, 'gold-api.com')
  assert.equal(q.currency, 'USD')
  // The contract fell from 3,600 to 3,582: half a percent.
  assert.ok(Math.abs(q.changePct! - -0.5) < 1e-9)
  assert.ok(Math.abs(q.prevClose! - 3565.72 / 0.995) < 1e-3)
  assert.equal(calls.filter((u) => u.includes('gold-api.com')).length, 1)
  assert.equal(calls.filter((u) => u.includes('finance/chart')).length, 1)
})

test('without the futures quote a metal still has its price, only no day change', async () => {
  futuresDown = true
  const gold = { kind: 'metal', symbol: 'XAU' } as const
  const { quotes, errors } = await fetchQuotes([gold])
  const q = quotes.get(quoteKey(gold))!
  assert.equal(errors.size, 0)
  assert.equal(q.price, 3565.72)
  assert.equal(q.changePct, undefined)
  assert.equal(q.prevClose, undefined)
})

test('quotes are cached briefly, and crypto ids go out in one request', async () => {
  await fetchQuotes([{ kind: 'crypto', symbol: 'bitcoin' }, { kind: 'crypto', symbol: 'not-a-coin' }, { kind: 'security', symbol: 'AAPL' }])
  assert.equal(calls.filter((u) => u.includes('coingecko')).length, 1, 'both coins in one call')
  const before = calls.length
  const again = await fetchQuotes([{ kind: 'security', symbol: 'AAPL' }, { kind: 'crypto', symbol: 'bitcoin' }])
  assert.equal(calls.length, before, 'served from cache')
  assert.equal(again.quotes.size, 2)
  await fetchQuotes([{ kind: 'security', symbol: 'AAPL' }], 0)
  assert.equal(calls.length, before + 1, 'maxAge 0 forces a refetch')
})

/** Three midnights ending today, then the price at this moment: what the coin feed sends. */
function coinChart() {
  const midnight = Math.floor(Date.now() / 86_400_000) * 86_400_000
  return { prices: [[midnight - 2 * 86_400_000, 100], [midnight - 86_400_000, 110], [midnight, 120], [midnight + 3_600_000 + 17, 125], ['x', 1], [midnight, -4]] }
}
const utcDay = (offsetDays: number) => new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + offsetDays * 86_400_000).toISOString().slice(0, 10)

test('settled daily history for a listed instrument starts at the day asked for and stops at the last close', async () => {
  // The stubbed session ended in 2024, so all three bars are closes.
  const all = await fetchDailyHistory({ kind: 'security', symbol: 'VTI' }, '2024-12-27')
  assert.deepEqual(all.map((p) => p.date), ['2024-12-27', '2024-12-30', '2024-12-31'])
  // The request reaches a few days further back; those days are not handed on.
  const later = await fetchDailyHistory({ kind: 'security', symbol: 'VTI' }, '2024-12-28')
  assert.deepEqual(later, [
    { date: '2024-12-30', price: 290.9 },
    { date: '2024-12-31', price: 289.8 },
  ])
  const asked = calls.filter((u) => u.includes('/chart/VTI'))
  assert.equal(asked.length, 2)
  assert.ok(asked.every((u) => u.includes('interval=1d') && u.includes('period2=')))
  await assert.rejects(fetchDailyHistory({ kind: 'security', symbol: 'BAD' }, '2024-12-01'), NetError)
  // A metal the app has no contract for has no history, and asks nobody.
  const before = calls.length
  assert.deepEqual(await fetchDailyHistory({ kind: 'metal', symbol: 'XXX' }, '2024-12-01'), [])
  assert.equal(calls.length, before)
})

test('settled daily history for a coin keeps the midnight prices and drops the one for this moment', async () => {
  const points = await fetchDailyHistory({ kind: 'crypto', symbol: 'bitcoin' }, utcDay(-1))
  assert.deepEqual(points, [
    { date: utcDay(-1), price: 110 },
    { date: utcDay(0), price: 120 },
  ])
  // However far back the plan starts, the feed is never asked for more than it serves.
  await fetchDailyHistory({ kind: 'crypto', symbol: 'bitcoin' }, '2015-01-01')
  const days = calls.filter((u) => u.includes('market_chart')).map((u) => Number(new URL(u).searchParams.get('days')))
  assert.equal(days.length, 2)
  assert.ok(days[0] >= 2 && days[0] <= 5, `days asked for a one-day reach: ${days[0]}`)
  assert.equal(days[1], COINGECKO_MAX_DAYS)
})

test('instrument search routes to the right feed and ignores too-short queries', async () => {
  assert.deepEqual(await searchInstruments('security', 'a'), [])
  assert.equal((await searchInstruments('security', 'apple'))[0].symbol, 'AAPL')
  assert.deepEqual((await searchInstruments('metal', 'gol')).map((h) => h.symbol), ['XAU'])
  assert.equal((await searchInstruments('metal', '')).length, 4)
})

test('mapLimit keeps order and never exceeds its concurrency', async () => {
  let active = 0
  let peak = 0
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
    active++
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, n * 3))
    active--
    return n * 10
  })
  assert.deepEqual(out, [50, 10, 40, 20, 30])
  assert.ok(peak <= 2, `peak concurrency ${peak}`)
  assert.deepEqual(await mapLimit([], 3, async (x) => x), [])
})

test('withTimeout rejects a promise that never settles and passes through one that does', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 20), NetError)
  assert.equal(await withTimeout(Promise.resolve('ok'), 1000), 'ok')
})
