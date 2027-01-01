// Macro-economic context for planning: inflation, growth and interest rates for the
// economy behind the user's base currency, plus the live FX rate (lib/fx.ts).
//
// Source: the World Bank open data API, which is keyless, CORS-open and free. Its
// series are ANNUAL and publish with a lag, so every figure carries the year it is
// for and the UI shows it. Cached for 30 days because the data only changes yearly.

import { NetError, fetchJson, withTimeout } from './net'

export type MacroKey = 'inflation' | 'gdpGrowth' | 'lendingRate' | 'depositRate' | 'realRate'

export interface MacroPoint {
  /** Calendar year of the observation. */
  year: number
  /** Percent, e.g. 6.4 means 6.4%. */
  value: number
}

export interface MacroSeries {
  key: MacroKey
  label: string
  note: string
  latest?: MacroPoint
  history: MacroPoint[]
}

export interface MacroSnapshot {
  currency: string
  country: string
  countryName: string
  series: Record<MacroKey, MacroSeries>
  fetchedAt: number
  source: string
  /**
   * Indicators that could not be loaded this time. Any figures shown for them come
   * from an earlier load. A snapshot that has this set is never saved.
   */
  incomplete?: MacroKey[]
}

const INDICATORS: { key: MacroKey; code: string; label: string; note: string }[] = [
  { key: 'inflation', code: 'FP.CPI.TOTL.ZG', label: 'Inflation (CPI)', note: 'Annual consumer price change' },
  { key: 'gdpGrowth', code: 'NY.GDP.MKTP.KD.ZG', label: 'GDP growth', note: 'Real annual growth' },
  { key: 'lendingRate', code: 'FR.INR.LEND', label: 'Lending rate', note: 'Typical bank lending rate' },
  { key: 'depositRate', code: 'FR.INR.DPST', label: 'Deposit rate', note: 'Typical bank deposit rate' },
  { key: 'realRate', code: 'FR.INR.RINR', label: 'Real interest rate', note: 'Lending rate less inflation' },
]

/** The label shown for an indicator. */
export const macroLabel = (key: MacroKey): string => INDICATORS.find((i) => i.key === key)?.label ?? key

/**
 * Currency to the economy that issues it, for looking up national statistics.
 * Taiwan (TWD) is left out: the World Bank publishes no series for it at all, so
 * there would be nothing to show.
 */
const CURRENCY_COUNTRY: Record<string, [iso3: string, name: string]> = {
  USD: ['USA', 'United States'], EUR: ['EMU', 'Euro area'], GBP: ['GBR', 'United Kingdom'],
  INR: ['IND', 'India'], JPY: ['JPN', 'Japan'], CNY: ['CHN', 'China'], AUD: ['AUS', 'Australia'],
  CAD: ['CAN', 'Canada'], CHF: ['CHE', 'Switzerland'], SGD: ['SGP', 'Singapore'],
  HKD: ['HKG', 'Hong Kong'], NZD: ['NZL', 'New Zealand'], AED: ['ARE', 'United Arab Emirates'],
  SAR: ['SAU', 'Saudi Arabia'], QAR: ['QAT', 'Qatar'], KWD: ['KWT', 'Kuwait'], BHD: ['BHR', 'Bahrain'],
  OMR: ['OMN', 'Oman'], ILS: ['ISR', 'Israel'], TRY: ['TUR', 'Turkiye'], SEK: ['SWE', 'Sweden'],
  NOK: ['NOR', 'Norway'], DKK: ['DNK', 'Denmark'], PLN: ['POL', 'Poland'], CZK: ['CZE', 'Czechia'],
  HUF: ['HUN', 'Hungary'], RON: ['ROU', 'Romania'], BGN: ['BGR', 'Bulgaria'], ISK: ['ISL', 'Iceland'],
  UAH: ['UKR', 'Ukraine'], BRL: ['BRA', 'Brazil'], MXN: ['MEX', 'Mexico'], ARS: ['ARG', 'Argentina'],
  CLP: ['CHL', 'Chile'], COP: ['COL', 'Colombia'], PEN: ['PER', 'Peru'], UYU: ['URY', 'Uruguay'],
  ZAR: ['ZAF', 'South Africa'], NGN: ['NGA', 'Nigeria'], KES: ['KEN', 'Kenya'], EGP: ['EGY', 'Egypt'],
  GHS: ['GHA', 'Ghana'], TZS: ['TZA', 'Tanzania'], UGX: ['UGA', 'Uganda'], MAD: ['MAR', 'Morocco'],
  DZD: ['DZA', 'Algeria'], TND: ['TUN', 'Tunisia'], KRW: ['KOR', 'South Korea'],
  THB: ['THA', 'Thailand'], MYR: ['MYS', 'Malaysia'], IDR: ['IDN', 'Indonesia'], PHP: ['PHL', 'Philippines'],
  VND: ['VNM', 'Vietnam'], BDT: ['BGD', 'Bangladesh'], PKR: ['PAK', 'Pakistan'], LKR: ['LKA', 'Sri Lanka'],
  NPR: ['NPL', 'Nepal'], MMK: ['MMR', 'Myanmar'], KHR: ['KHM', 'Cambodia'], RUB: ['RUS', 'Russia'],
  KZT: ['KAZ', 'Kazakhstan'], GEL: ['GEO', 'Georgia'], AMD: ['ARM', 'Armenia'], AZN: ['AZE', 'Azerbaijan'],
  UZS: ['UZB', 'Uzbekistan'],
}

export const macroCountry = (currency: string): [iso3: string, name: string] | undefined => CURRENCY_COUNTRY[currency]

const CACHE_KEY = 'munora-macro-v2'
/**
 * The cache from before partial loads stopped being saved. A snapshot in it may hold
 * an indicator that failed to load as if it had no data, so it is dropped unread.
 */
const CACHE_KEY_OLD = 'munora-macro-v1'
export const MACRO_TTL_MS = 30 * 24 * 3600 * 1000
/** A snapshot without a single figure is checked again much sooner. */
const EMPTY_TTL_MS = 24 * 3600 * 1000
const REQUEST_TIMEOUT_MS = 20_000

type Cache = Record<string, MacroSnapshot>

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isPoint = (v: unknown): v is MacroPoint => isRecord(v) && isNum(v.year) && isNum(v.value)

function isSeries(v: unknown): v is MacroSeries {
  return isRecord(v) && Array.isArray(v.history) && v.history.every(isPoint) && (v.latest === undefined || isPoint(v.latest))
}

function isSnapshot(v: unknown): v is MacroSnapshot {
  if (!isRecord(v) || typeof v.currency !== 'string' || typeof v.country !== 'string' || typeof v.countryName !== 'string') return false
  if (!isNum(v.fetchedAt) || typeof v.source !== 'string') return false
  const series = v.series
  return isRecord(series) && INDICATORS.every((i) => isSeries(series[i.key]))
}

/** Stored snapshots that still have the expected shape. Anything else is ignored. */
function loadCache(): Cache {
  const out: Cache = {}
  try {
    const stored = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as unknown
    if (!isRecord(stored)) return out
    for (const [currency, snap] of Object.entries(stored)) if (isSnapshot(snap)) out[currency] = snap
  } catch {
    /* unreadable: start empty */
  }
  return out
}

/** True when at least one indicator has a figure. */
export function macroHasData(snap: MacroSnapshot): boolean {
  return INDICATORS.some((i) => snap.series[i.key].latest !== undefined)
}

export function cachedMacro(currency: string): MacroSnapshot | null {
  const hit = loadCache()[currency]
  if (!hit) return null
  const ttl = macroHasData(hit) ? MACRO_TTL_MS : EMPTY_TTL_MS
  return Date.now() - hit.fetchedAt > ttl ? null : hit
}

function saveCache(snap: MacroSnapshot) {
  try {
    const all = loadCache()
    all[snap.currency] = snap
    localStorage.setItem(CACHE_KEY, JSON.stringify(all))
    localStorage.removeItem(CACHE_KEY_OLD)
  } catch {
    /* quota: it is only a cache */
  }
}

const UNREADABLE = 'The World Bank data service sent a reply that could not be read. Try again in a minute.'

/** GET a JSON document. Always settles, with an error a person can read. */
function getJson(url: string, timeoutMs: number): Promise<unknown> {
  return withTimeout(fetchJson<unknown>(url, timeoutMs), timeoutMs + 2_000).catch((err: unknown) => {
    if (err instanceof NetError) throw err
    // A download that stalls part-way through its body is reported as a bare abort.
    const name = (err as { name?: string } | null)?.name
    throw new NetError(
      name === 'TimeoutError' || name === 'AbortError'
        ? `No response after ${Math.round(timeoutMs / 1000)}s. Check your connection and try again.`
        : 'Could not reach the server. Check your connection and try again.',
    )
  })
}

/**
 * One indicator for one economy, oldest year first. An empty list means the World
 * Bank publishes nothing for it, which is an answer. A reply that is not in the
 * API's shape, or its own error message, is a failure.
 */
async function fetchIndicator(iso3: string, code: string, timeoutMs: number): Promise<MacroPoint[]> {
  const url = `https://api.worldbank.org/v2/country/${iso3}/indicator/${code}?format=json&per_page=100&date=2010:${new Date().getFullYear()}`
  const raw = await getJson(url, timeoutMs)
  // A good reply is [paging, rows], with rows null when there is no data. A request
  // the API rejects comes back, still with HTTP 200, as [{ message: [...] }].
  if (!Array.isArray(raw) || raw.length < 2 || !isRecord(raw[0]) || 'message' in raw[0]) throw new NetError(UNREADABLE)
  const rows: unknown = raw[1]
  if (rows === null) return []
  if (!Array.isArray(rows)) throw new NetError(UNREADABLE)
  const points: MacroPoint[] = []
  for (const row of rows as ({ date?: unknown; value?: unknown } | null)[]) {
    const year = Number(row?.date)
    const value = row?.value
    if (Number.isInteger(year) && isNum(value)) points.push({ year, value: Math.round(value * 100) / 100 })
  }
  return points.sort((a, b) => a.year - b.year)
}

// A load already on its way is shared, so two callers do not send ten requests.
const inFlight = new Map<string, Promise<MacroSnapshot>>()

async function loadMacro(currency: string, iso3: string, countryName: string, timeoutMs: number): Promise<MacroSnapshot> {
  const settled = await Promise.allSettled(INDICATORS.map((i) => fetchIndicator(iso3, i.code, timeoutMs)))
  const firstFailure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (firstFailure && settled.every((r) => r.status === 'rejected')) {
    throw firstFailure.reason instanceof Error ? firstFailure.reason : new NetError('Could not reach the server. Check your connection and try again.')
  }

  // Whatever was stored before, of any age: better an older figure than a gap.
  const previous = loadCache()[currency]
  const series = {} as Record<MacroKey, MacroSeries>
  const incomplete: MacroKey[] = []
  INDICATORS.forEach((ind, i) => {
    const r = settled[i]
    let history: MacroPoint[] = []
    if (r.status === 'fulfilled') history = r.value
    else {
      incomplete.push(ind.key)
      history = previous?.series[ind.key].history ?? []
    }
    series[ind.key] = { key: ind.key, label: ind.label, note: ind.note, latest: history[history.length - 1], history }
  })

  const snap: MacroSnapshot = { currency, country: iso3, countryName, series, fetchedAt: Date.now(), source: 'World Bank open data' }
  if (incomplete.length > 0) {
    // Not saved: a gap must not be remembered for a month as if it were the answer,
    // and the complete snapshot stored earlier stays as it is.
    snap.incomplete = incomplete
    return snap
  }
  saveCache(snap)
  return snap
}

/**
 * The macro snapshot for a currency's economy. Served from the cache while fresh;
 * `force` asks the World Bank again. Rejects only when nothing could be loaded.
 */
export function getMacro(currency: string, force = false, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<MacroSnapshot> {
  if (!force) {
    const hit = cachedMacro(currency)
    if (hit) return Promise.resolve(hit)
  }
  const country = CURRENCY_COUNTRY[currency]
  if (!country) return Promise.reject(new Error(`No national statistics are mapped for ${currency}.`))
  const pending = inFlight.get(currency)
  if (pending) return pending
  const p = loadMacro(currency, country[0], country[1], timeoutMs).finally(() => {
    if (inFlight.get(currency) === p) inFlight.delete(currency)
  })
  inFlight.set(currency, p)
  return p
}

export function clearMacroCache() {
  try {
    localStorage.removeItem(CACHE_KEY)
    localStorage.removeItem(CACHE_KEY_OLD)
  } catch {
    /* ignore */
  }
}

/** Latest inflation as a fraction (0.064), for planning maths. */
export function inflationFraction(snap?: MacroSnapshot | null): number | undefined {
  const v = snap?.series.inflation.latest?.value
  return v === undefined ? undefined : v / 100
}

/** Value of `amount` after `years` of `rate` inflation, i.e. what it will cost then. */
export function inflateBy(amount: number, rate: number, years: number): number {
  return amount * Math.pow(1 + rate, years)
}

/** A nominal return net of inflation, compounded properly rather than subtracted. */
export function realReturn(nominal: number, inflation: number): number {
  return (1 + nominal) / (1 + inflation) - 1
}
