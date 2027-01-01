// Historical exchange rates for the currency converter. Frankfurter serves the
// European Central Bank's reference rates: keyless, CORS-open, business days only.

import { fetchJson, NetError } from './net'

export interface FxPoint {
  date: string // YYYY-MM-DD
  rate: number
}

/** The currencies the ECB publishes. History exists only between two of these. */
export const FX_HISTORY_CURRENCIES = new Set([
  'AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'ISK',
  'JPY', 'KRW', 'MXN', 'MYR', 'NOK', 'NZD', 'PHP', 'PLN', 'RON', 'SEK', 'SGD', 'THB', 'TRY', 'USD', 'ZAR',
])

export const hasFxHistory = (from: string, to: string) => FX_HISTORY_CURRENCIES.has(from) && FX_HISTORY_CURRENCIES.has(to)

export type FxRange = '1m' | '6m' | '1y' | '5y'
const RANGE_DAYS: Record<FxRange, number> = { '1m': 31, '6m': 183, '1y': 365, '5y': 1826 }

const CACHE_KEY = 'munora-fx-history-v1'
const TTL_MS = 12 * 3600 * 1000

type Cache = Record<string, { ts: number; points: FxPoint[] }>

function loadCache(): Cache {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as Cache
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveCache(c: Cache) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(c))
  } catch {
    /* over quota: it is only a cache */
  }
}

/** Forget every rate history that was kept. */
export function clearFxHistory() {
  try {
    localStorage.removeItem(CACHE_KEY)
  } catch {
    /* nothing was kept */
  }
}

function isoDaysAgo(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() - days)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Pull `{ date: { CUR: rate } }` into a sorted series, dropping anything malformed. */
export function parseFxSeries(json: unknown, to: string): FxPoint[] {
  const rates = (json as { rates?: Record<string, Record<string, number> | undefined> } | null)?.rates
  if (!rates || typeof rates !== 'object') return []
  const out: FxPoint[] = []
  for (const [date, row] of Object.entries(rates)) {
    const rate = row?.[to]
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && typeof rate === 'number' && Number.isFinite(rate) && rate > 0) out.push({ date, rate })
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1))
}

/** How many `to` one `from` bought on each business day over the range. */
export async function fetchFxHistory(from: string, to: string, range: FxRange): Promise<FxPoint[]> {
  if (from === to) return []
  if (!hasFxHistory(from, to)) throw new NetError(`Rate history is published for ${[...FX_HISTORY_CURRENCIES].length} major currencies only, and ${FX_HISTORY_CURRENCIES.has(from) ? to : from} is not one of them.`)
  const key = `${from}_${to}_${range}`
  const cache = loadCache()
  const hit = cache[key]
  if (hit && Date.now() - hit.ts < TTL_MS && Array.isArray(hit.points)) return hit.points
  const json = await fetchJson(`https://api.frankfurter.dev/v1/${isoDaysAgo(RANGE_DAYS[range])}..?base=${encodeURIComponent(from)}&symbols=${encodeURIComponent(to)}`)
  const points = parseFxSeries(json, to)
  if (points.length === 0) throw new NetError('No rate history came back for that pair.')
  cache[key] = { ts: Date.now(), points }
  // Keep the cache small: the dozen most recently fetched pairs.
  const keep = Object.entries(cache).sort((a, b) => b[1].ts - a[1].ts).slice(0, 12)
  saveCache(Object.fromEntries(keep))
  return points
}
