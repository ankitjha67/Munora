// Live market prices for holdings and the markets watchlist.
//
// Sources, all keyless:
//   security  Yahoo Finance chart endpoint: stocks, ETFs, indices, funds, futures and
//             FX pairs on most exchanges. It is unofficial, answers only to a browser
//             User-Agent and sends no CORS headers, so it goes through the CORS-free
//             transport in lib/net.
//   crypto    CoinGecko public API (CORS-open).
//   metal     gold-api.com spot prices, per troy ounce in USD (CORS-open).
//   mf        AMFI NAVs through mfapi.in (India), via lib/mf.
//
// Only instrument symbols are ever sent. Quantities, balances and account names never
// leave the device.

import type { PricedKind } from './types'
import { fetchJson, mapLimit, NetError, proxiedJson } from './net'
import { getScheme, searchSchemes } from './mf'

export interface InstrumentRef {
  kind: PricedKind
  symbol: string
}

export interface Quote extends InstrumentRef {
  name?: string
  /** Price per unit in `currency`. Metals are per troy ounce. */
  price: number
  currency: string
  prevClose?: number
  /** Percent change against the previous close (1.25 means +1.25%). */
  changePct?: number
  /** When the provider says the price is from, epoch ms. */
  at: number
  source: string
  exchange?: string
  /** Provider instrument type: EQUITY, ETF, INDEX, MUTUALFUND, FUTURE, CURRENCY. */
  type?: string
}

export interface SearchHit extends InstrumentRef {
  name: string
  /** Short display ticker when it differs from the feed symbol (BTC for "bitcoin"). */
  ticker?: string
  /** Exchange and instrument type, for telling apart listings with the same name. */
  detail?: string
}

export interface PricePoint {
  date: string // YYYY-MM-DD
  price: number
}

export type HistoryRange = '1m' | '6m' | '1y' | '5y'

export const quoteKey = (r: { kind: string; symbol: string }) => `${r.kind}:${r.symbol}`

/** Prices move during the day but most free feeds are delayed about 15 minutes anyway. */
export const QUOTE_TTL_MS = 10 * 60 * 1000

export const SOURCE_LABEL: Record<PricedKind, string> = {
  security: 'Yahoo Finance',
  crypto: 'CoinGecko',
  metal: 'gold-api.com',
  mf: 'AMFI (mfapi.in)',
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const isPrice = (x: unknown): x is number => isNum(x) && x > 0

// ---------- Yahoo Finance (stocks, ETFs, indices, funds) ----------

const YAHOO = 'https://query1.finance.yahoo.com'
const YAHOO_SEARCH = 'https://query2.finance.yahoo.com'
// The endpoint answers 429 to non-browser agents.
const YAHOO_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  Accept: 'application/json',
}

/** Exchanges that quote in a minor unit: London in pence, Johannesburg in cents, Tel Aviv in agorot. */
const MINOR_UNITS: Record<string, { currency: string; divisor: number }> = {
  GBp: { currency: 'GBP', divisor: 100 },
  GBX: { currency: 'GBP', divisor: 100 },
  ZAc: { currency: 'ZAR', divisor: 100 },
  ZAC: { currency: 'ZAR', divisor: 100 },
  ILA: { currency: 'ILS', divisor: 100 },
}

/** Convert a minor-unit quote (pence) to the major currency (pounds). */
export function majorUnits(currency: string | undefined): { currency: string; divisor: number } {
  const c = currency || 'USD'
  return MINOR_UNITS[c] ?? { currency: c.toUpperCase(), divisor: 1 }
}

interface YahooMeta {
  currency?: string
  symbol?: string
  instrumentType?: string
  fullExchangeName?: string
  exchangeName?: string
  regularMarketPrice?: number
  regularMarketTime?: number
  regularMarketChangePercent?: number
  chartPreviousClose?: number
  previousClose?: number
  longName?: string
  shortName?: string
  gmtoffset?: number
  /** The session the exchange is in, or the next one: epoch seconds. */
  currentTradingPeriod?: { regular?: { start?: number; end?: number } }
}

interface YahooChart {
  chart?: {
    result?: { meta?: YahooMeta; timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] | null
    error?: { code?: string; description?: string } | null
  }
}

function yahooResult(json: unknown, symbol: string) {
  const chart = (json as YahooChart | null)?.chart
  const result = chart?.result?.[0]
  if (!result?.meta) {
    throw new NetError(chart?.error ? `No price found for ${symbol}. The symbol may be wrong or delisted.` : `Unexpected reply for ${symbol}.`)
  }
  return { meta: result.meta, timestamps: result.timestamp ?? [], closes: result.indicators?.quote?.[0]?.close ?? [] }
}

/** Parse a `range=1d` chart reply, where `chartPreviousClose` is the prior session's close. */
export function parseYahooQuote(json: unknown, symbol: string): Quote {
  const { meta } = yahooResult(json, symbol)
  if (!isPrice(meta.regularMarketPrice)) throw new NetError(`No current price for ${symbol}.`)
  const { currency, divisor } = majorUnits(meta.currency)
  const price = meta.regularMarketPrice / divisor
  const rawPrev = isPrice(meta.chartPreviousClose) ? meta.chartPreviousClose : isPrice(meta.previousClose) ? meta.previousClose : undefined
  const prevClose = rawPrev === undefined ? undefined : rawPrev / divisor
  const changePct = isNum(meta.regularMarketChangePercent) ? meta.regularMarketChangePercent : prevClose ? (price / prevClose - 1) * 100 : undefined
  return {
    kind: 'security',
    symbol: meta.symbol || symbol,
    name: meta.longName || meta.shortName || undefined,
    price,
    currency,
    prevClose,
    changePct,
    at: isNum(meta.regularMarketTime) ? meta.regularMarketTime * 1000 : Date.now(),
    source: SOURCE_LABEL.security,
    exchange: meta.fullExchangeName || meta.exchangeName || undefined,
    type: meta.instrumentType || undefined,
  }
}

/** Daily closes from a chart reply, dated in the exchange's own time zone. */
/**
 * Daily prices from a chart reply, oldest first. The last bar of a live session is the
 * price so far, not a close: pass `closedAsOf` (epoch ms) to leave it out while that
 * session is still trading.
 */
export function parseYahooHistory(json: unknown, symbol: string, closedAsOf?: number): PricePoint[] {
  const { meta, timestamps, closes } = yahooResult(json, symbol)
  const { divisor } = majorUnits(meta.currency)
  const offset = isNum(meta.gmtoffset) ? meta.gmtoffset : 0
  const session = meta.currentTradingPeriod?.regular
  const liveFrom = closedAsOf !== undefined && isNum(session?.start) && isNum(session?.end) && closedAsOf / 1000 < session.end ? session.start : Infinity
  const byDate = new Map<string, number>()
  for (let i = 0; i < timestamps.length; i++) {
    const close = closes[i]
    if (!isPrice(close) || !isNum(timestamps[i]) || timestamps[i] >= liveFrom) continue
    byDate.set(new Date((timestamps[i] + offset) * 1000).toISOString().slice(0, 10), close / divisor)
  }
  return [...byDate].map(([date, price]) => ({ date, price })).sort((a, b) => (a.date < b.date ? -1 : 1))
}

interface YahooSearch {
  quotes?: { symbol?: string; shortname?: string; longname?: string; exchDisp?: string; typeDisp?: string; quoteType?: string }[]
}

export function parseYahooSearch(json: unknown): SearchHit[] {
  const quotes = (json as YahooSearch | null)?.quotes
  if (!Array.isArray(quotes)) return []
  const out: SearchHit[] = []
  for (const q of quotes) {
    // Options chains are not something a household tracks as a position here.
    if (!q?.symbol || q.quoteType === 'OPTION') continue
    out.push({
      kind: 'security',
      symbol: q.symbol,
      name: q.longname || q.shortname || q.symbol,
      detail: [q.exchDisp, q.typeDisp].filter(Boolean).join(' · ') || undefined,
    })
  }
  return out
}

const yahooChartUrl = (symbol: string, range: string, interval: string) => `${YAHOO}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`

async function yahooQuote(symbol: string): Promise<Quote> {
  return parseYahooQuote(await proxiedJson(yahooChartUrl(symbol, '1d', '1d'), YAHOO_HEADERS), symbol)
}

// ---------- CoinGecko (crypto) ----------

const COINGECKO = 'https://api.coingecko.com/api/v3'

type CoinGeckoPrices = Record<string, { usd?: number; usd_24h_change?: number; last_updated_at?: number } | undefined>

export function parseCoinGeckoPrices(json: unknown, ids: string[]): { quotes: Quote[]; missing: string[] } {
  const data = (json ?? {}) as CoinGeckoPrices
  const quotes: Quote[] = []
  const missing: string[] = []
  for (const id of ids) {
    const row = data[id]
    if (!row || !isPrice(row.usd)) {
      missing.push(id)
      continue
    }
    const changePct = isNum(row.usd_24h_change) ? row.usd_24h_change : undefined
    quotes.push({
      kind: 'crypto',
      symbol: id,
      price: row.usd,
      currency: 'USD',
      changePct,
      // CoinGecko reports a rolling 24h change rather than a session close.
      prevClose: changePct !== undefined && changePct > -100 ? row.usd / (1 + changePct / 100) : undefined,
      at: isNum(row.last_updated_at) ? row.last_updated_at * 1000 : Date.now(),
      source: SOURCE_LABEL.crypto,
      type: 'CRYPTOCURRENCY',
    })
  }
  return { quotes, missing }
}

interface CoinGeckoSearch {
  coins?: { id?: string; name?: string; symbol?: string; market_cap_rank?: number | null }[]
}

export function parseCoinGeckoSearch(json: unknown): SearchHit[] {
  const coins = (json as CoinGeckoSearch | null)?.coins
  if (!Array.isArray(coins)) return []
  const out: SearchHit[] = []
  for (const c of coins) {
    if (!c?.id || !c.name) continue
    out.push({ kind: 'crypto', symbol: c.id, name: c.name, ticker: c.symbol?.toUpperCase(), detail: c.market_cap_rank ? `Rank #${c.market_cap_rank}` : 'Crypto' })
  }
  return out.slice(0, 12)
}

// ---------- gold-api.com (precious metals, spot) ----------

const GOLD_API = 'https://api.gold-api.com/price'

export const METALS: { symbol: string; name: string }[] = [
  { symbol: 'XAU', name: 'Gold' },
  { symbol: 'XAG', name: 'Silver' },
  { symbol: 'XPT', name: 'Platinum' },
  { symbol: 'XPD', name: 'Palladium' },
]

/** Futures contracts that track each metal: the price history and the day's move come from them. */
const METAL_FUTURES: Record<string, string> = { XAU: 'GC=F', XAG: 'SI=F', XPT: 'PL=F', XPD: 'PA=F' }

export function parseGoldApi(json: unknown, symbol: string): Quote {
  const row = (json ?? {}) as { price?: number; name?: string; currency?: string; updatedAt?: string; error?: string }
  if (!isPrice(row.price)) throw new NetError(row.error ? `No spot price for ${symbol}.` : `Unexpected reply for ${symbol}.`)
  const at = row.updatedAt ? Date.parse(row.updatedAt) : NaN
  return {
    kind: 'metal',
    symbol,
    name: row.name || METALS.find((m) => m.symbol === symbol)?.name,
    price: row.price,
    currency: (row.currency || 'USD').toUpperCase(),
    at: Number.isFinite(at) ? at : Date.now(),
    source: SOURCE_LABEL.metal,
    type: 'SPOT',
  }
}

/**
 * A quote with a day's move laid over it. gold-api.com gives a spot price and nothing
 * to compare it with, so on its own a metal shows no change for the day and drops out
 * of the day's gain. Its futures contract trades a few dollars from spot but moves with
 * it, so the contract's percentage is carried over and the previous close worked back
 * from it, the same way a coin's is from its 24-hour change.
 */
export function withDayMove(quote: Quote, changePct: number | undefined): Quote {
  if (changePct === undefined || !Number.isFinite(changePct) || changePct <= -100) return quote
  return { ...quote, changePct, prevClose: quote.price / (1 + changePct / 100) }
}

async function metalQuote(symbol: string): Promise<Quote> {
  const futures = METAL_FUTURES[symbol]
  const [spot, move] = await Promise.all([
    fetchJson(`${GOLD_API}/${encodeURIComponent(symbol)}`).then((json) => parseGoldApi(json, symbol)),
    // The spot price is the quote. Without the day's move it is still a price.
    futures
      ? yahooQuote(futures).then(
          (q) => q.changePct,
          () => undefined,
        )
      : undefined,
  ])
  return withDayMove(spot, move)
}

// ---------- AMFI mutual funds (India) ----------

async function mfQuote(symbol: string): Promise<Quote> {
  const code = Number(symbol)
  if (!Number.isInteger(code) || code <= 0) throw new NetError(`"${symbol}" is not an AMFI scheme code.`)
  const scheme = await getScheme(code)
  const last = scheme.navs[scheme.navs.length - 1]
  if (!last) throw new NetError(`No NAV published for scheme ${symbol}.`)
  const prev = scheme.navs[scheme.navs.length - 2]
  const [y, m, d] = last.date.split('-').map(Number)
  return {
    kind: 'mf',
    symbol,
    name: scheme.meta.scheme_name,
    price: last.nav,
    currency: 'INR',
    prevClose: prev?.nav,
    changePct: prev ? (last.nav / prev.nav - 1) * 100 : undefined,
    at: new Date(y, m - 1, d).getTime(),
    source: SOURCE_LABEL.mf,
    exchange: scheme.meta.fund_house,
    type: 'MUTUALFUND',
  }
}

// ---------- batch quotes with a short-lived cache ----------

export interface QuoteBatch {
  quotes: Map<string, Quote>
  /** Why a symbol has no quote, keyed like `quotes`. */
  errors: Map<string, string>
}

const cache = new Map<string, { quote: Quote; fetchedAt: number }>()

export function clearQuoteCache() {
  cache.clear()
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Fetch the latest price for each instrument. Failures are isolated per symbol: one
 * delisted ticker or one feed being down never blocks the rest.
 */
export async function fetchQuotes(refs: InstrumentRef[], maxAgeMs: number = QUOTE_TTL_MS): Promise<QuoteBatch> {
  const quotes = new Map<string, Quote>()
  const errors = new Map<string, string>()
  const wanted = new Map<string, InstrumentRef>()
  for (const r of refs) {
    if (!r.symbol) continue
    const key = quoteKey(r)
    const hit = cache.get(key)
    if (hit && Date.now() - hit.fetchedAt < maxAgeMs) quotes.set(key, hit.quote)
    else wanted.set(key, r)
  }

  const store = (q: Quote, requested: InstrumentRef) => {
    // Key by what was asked for: a feed may canonicalise the symbol it echoes back.
    const key = quoteKey(requested)
    const quote = { ...q, symbol: requested.symbol }
    cache.set(key, { quote, fetchedAt: Date.now() })
    quotes.set(key, quote)
  }
  const pending = [...wanted.values()]
  const ofKind = (kind: PricedKind) => pending.filter((r) => r.kind === kind)

  const one = (kind: PricedKind, load: (symbol: string) => Promise<Quote>, limit: number) =>
    mapLimit(ofKind(kind), limit, async (r) => {
      try {
        store(await load(r.symbol), r)
      } catch (err) {
        errors.set(quoteKey(r), messageOf(err))
      }
    })

  const crypto = async () => {
    const all = ofKind('crypto')
    for (let i = 0; i < all.length; i += 100) {
      const chunk = all.slice(i, i + 100)
      const ids = chunk.map((r) => r.symbol)
      try {
        const json = await fetchJson(`${COINGECKO}/simple/price?ids=${ids.map(encodeURIComponent).join(',')}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`)
        const parsed = parseCoinGeckoPrices(json, ids)
        for (const q of parsed.quotes) store(q, { kind: 'crypto', symbol: q.symbol })
        for (const id of parsed.missing) errors.set(quoteKey({ kind: 'crypto', symbol: id }), `No price found for ${id}.`)
      } catch (err) {
        const status = err instanceof NetError ? err.status : 0
        const msg = status === 429 ? 'CoinGecko is rate limiting requests. Try again in a minute.' : messageOf(err)
        for (const r of chunk) errors.set(quoteKey(r), msg)
      }
    }
  }

  await Promise.all([
    one('security', yahooQuote, 4),
    one('metal', metalQuote, 2),
    one('mf', mfQuote, 4),
    crypto(),
  ])
  return { quotes, errors }
}

// ---------- search ----------

/** Find instruments by name or symbol within one kind. */
export async function searchInstruments(kind: PricedKind, query: string, abandoned?: AbortSignal): Promise<SearchHit[]> {
  const q = query.trim()
  if (kind === 'metal') {
    const needle = q.toLowerCase()
    return METALS.filter((m) => !needle || m.name.toLowerCase().includes(needle) || m.symbol.toLowerCase().includes(needle)).map((m) => ({
      kind: 'metal',
      symbol: m.symbol,
      name: m.name,
      detail: 'Spot price',
    }))
  }
  if (q.length < 2) return []
  if (kind === 'security') {
    return parseYahooSearch(await proxiedJson(`${YAHOO_SEARCH}/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0`, YAHOO_HEADERS))
  }
  if (kind === 'crypto') return parseCoinGeckoSearch(await fetchJson(`${COINGECKO}/search?query=${encodeURIComponent(q)}`))
  // AMFI search needs at least three characters.
  if (q.length < 3) return []
  const results = await searchSchemes(q, undefined, abandoned)
  return results.slice(0, 20).map((r) => ({ kind: 'mf', symbol: String(r.schemeCode), name: r.schemeName, detail: `AMFI ${r.schemeCode}` }))
}

// ---------- price history ----------

const YAHOO_RANGE: Record<HistoryRange, { range: string; interval: string }> = {
  '1m': { range: '1mo', interval: '1d' },
  '6m': { range: '6mo', interval: '1d' },
  '1y': { range: '1y', interval: '1d' },
  '5y': { range: '5y', interval: '1wk' },
}
const RANGE_DAYS: Record<HistoryRange, number> = { '1m': 31, '6m': 183, '1y': 365, '5y': 1826 }

/** The public CoinGecko API serves at most one year of daily history. */
export const maxHistoryRange = (kind: PricedKind): HistoryRange => (kind === 'crypto' ? '1y' : '5y')

function isoDaysAgo(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() - days)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** The most daily history the public CoinGecko API serves. */
export const COINGECKO_MAX_DAYS = 365

/**
 * Daily prices for a coin over the last `days` days, in US dollars, oldest first. The
 * feed gives one point at midnight UTC per day and a last one for this moment;
 * `midnightOnly` leaves that last one out.
 */
async function coinGeckoDaily(id: string, days: number, midnightOnly = false): Promise<PricePoint[]> {
  const json = await fetchJson<{ prices?: [number, number][] }>(`${COINGECKO}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${Math.min(days, COINGECKO_MAX_DAYS)}&interval=daily`)
  const byDate = new Map<string, number>()
  for (const row of json.prices ?? []) {
    if (!Array.isArray(row) || !isNum(row[0]) || !isPrice(row[1])) continue
    if (midnightOnly && row[0] % 86_400_000 !== 0) continue
    byDate.set(new Date(row[0]).toISOString().slice(0, 10), row[1])
  }
  return [...byDate].map(([date, price]) => ({ date, price })).sort((a, b) => (a.date < b.date ? -1 : 1))
}

/** Daily price history for charting. Metals use the matching futures contract. */
export async function fetchHistory(ref: InstrumentRef, range: HistoryRange): Promise<PricePoint[]> {
  if (ref.kind === 'mf') {
    const scheme = await getScheme(Number(ref.symbol))
    const from = isoDaysAgo(RANGE_DAYS[range])
    return scheme.navs.filter((p) => p.date >= from).map((p) => ({ date: p.date, price: p.nav }))
  }
  if (ref.kind === 'crypto') return coinGeckoDaily(ref.symbol, RANGE_DAYS[range])
  const symbol = ref.kind === 'metal' ? METAL_FUTURES[ref.symbol] : ref.symbol
  if (!symbol) return []
  const { range: r, interval } = YAHOO_RANGE[range]
  return parseYahooHistory(await proxiedJson(yahooChartUrl(symbol, r, interval), YAHOO_HEADERS), symbol)
}

/** The Yahoo chart request for every daily close from `fromISO` to now. */
export function yahooDailyUrl(symbol: string, fromISO: string, now: number = Date.now()): string {
  // A few days of lead: an exchange east of Greenwich opens its day before midnight UTC.
  const from = Math.floor(Date.parse(`${fromISO}T00:00:00Z`) / 1000) - 5 * 86_400
  const to = Math.floor(now / 1000) + 86_400
  return `${YAHOO}/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${from}&period2=${to}&interval=1d`
}

/**
 * Every settled daily price from `fromISO` to now, oldest first: what a purchase on a past day
 * would have paid. Mutual funds and listed instruments reach back as far as they have
 * traded; a coin only `COINGECKO_MAX_DAYS`. Closes are adjusted for splits, not for
 * dividends. Metals use the matching futures contract.
 */
export async function fetchDailyHistory(ref: InstrumentRef, fromISO: string): Promise<PricePoint[]> {
  if (ref.kind === 'mf') {
    const scheme = await getScheme(Number(ref.symbol))
    return scheme.navs.filter((p) => p.date >= fromISO).map((p) => ({ date: p.date, price: p.nav }))
  }
  if (ref.kind === 'crypto') {
    const days = Math.ceil((Date.now() - Date.parse(`${fromISO}T00:00:00Z`)) / 86_400_000) + 2
    return (await coinGeckoDaily(ref.symbol, Math.max(days, 2), true)).filter((p) => p.date >= fromISO)
  }
  const symbol = ref.kind === 'metal' ? METAL_FUTURES[ref.symbol] : ref.symbol
  if (!symbol) return []
  // Without the lead-in days: a price from before the start is not one a purchase could have had.
  return parseYahooHistory(await proxiedJson(yahooDailyUrl(symbol, fromISO), YAHOO_HEADERS), symbol, Date.now()).filter((p) => p.date >= fromISO)
}
