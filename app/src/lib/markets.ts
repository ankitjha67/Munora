// The markets strip: a short, user-editable list of indices, metals and coins shown
// with live prices. Its quotes are display-only, so they are cached beside the store
// (localStorage) rather than written into the data file.

import type { Store, WatchItem } from './types'
import type { Quote } from './quotes'
import { quoteKey } from './quotes'
import { fxConvert, hasRate } from './fx'
import { GRAMS_PER_TROY_OUNCE } from './holdings'

const GOLD: WatchItem = { kind: 'metal', symbol: 'XAU', name: 'Gold' }
const BITCOIN: WatchItem = { kind: 'crypto', symbol: 'bitcoin', name: 'Bitcoin', ticker: 'BTC' }
const index = (symbol: string, name: string): WatchItem => ({ kind: 'security', symbol, name })

const DEFAULTS: Record<string, WatchItem[]> = {
  US: [index('^GSPC', 'S&P 500'), index('^IXIC', 'Nasdaq'), index('^DJI', 'Dow Jones'), GOLD, BITCOIN],
  IN: [index('^NSEI', 'Nifty 50'), index('^BSESN', 'Sensex'), index('^NSEBANK', 'Nifty Bank'), GOLD, BITCOIN],
  UK: [index('^FTSE', 'FTSE 100'), index('^FTMC', 'FTSE 250'), index('^GSPC', 'S&P 500'), GOLD, BITCOIN],
  INTL: [index('^GSPC', 'S&P 500'), index('^STOXX50E', 'Euro Stoxx 50'), index('^N225', 'Nikkei 225'), GOLD, BITCOIN],
}

export const MAX_WATCH_ITEMS = 12

export function defaultWatch(region?: string): WatchItem[] {
  return DEFAULTS[region ?? 'US'] ?? DEFAULTS.US
}

/** The list to show: the user's own once they have edited it, else the regional default. */
export function watchItems(s: Store): WatchItem[] {
  return s.settings.marketWatch ?? defaultWatch(s.settings.region)
}

// ---------- last-seen quotes, for instant paint ----------
const CACHE_KEY = 'munora-market-watch-v1'

export function loadWatchQuotes(): Map<string, Quote> {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as Record<string, Quote>
    const out = new Map<string, Quote>()
    for (const [key, q] of Object.entries(parsed ?? {})) {
      if (q && typeof q.price === 'number' && Number.isFinite(q.price) && typeof q.currency === 'string') out.set(key, q)
    }
    return out
  } catch {
    return new Map()
  }
}

export function saveWatchQuotes(quotes: ReadonlyMap<string, Quote>, items: WatchItem[]) {
  try {
    const keep: Record<string, Quote> = {}
    for (const it of items) {
      const q = quotes.get(quoteKey(it))
      if (q) keep[quoteKey(it)] = q
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(keep))
  } catch {
    /* over quota: it is only a cache */
  }
}

/** Forget the last-seen quotes. */
export function clearWatchQuotes() {
  try {
    localStorage.removeItem(CACHE_KEY)
  } catch {
    /* nothing was kept */
  }
}

// ---------- presentation ----------
export interface WatchDisplay {
  /** Number to show: index points, or a price in `currency`. */
  value: number
  /** Undefined for indices, which are quoted in points. */
  currency?: string
  /** What the value is per, when not obvious ("10 g", "oz"). */
  per?: string
}

/**
 * How a quote should read on a tile. Indices are points. Metals are quoted per troy
 * ounce in USD, which few households think in, so they are shown in the base currency
 * when a rate is known, and per 10 grams in India where that is the market convention.
 */
export function watchDisplay(q: Quote, s: Store): WatchDisplay {
  if (q.type === 'INDEX') return { value: q.price }
  if (q.kind !== 'metal') return { value: q.price, currency: q.currency }
  const base = s.settings.currencyCode
  const canConvert = q.currency === base || (hasRate(q.currency, s.fx) && hasRate(base, s.fx))
  const perOunce = canConvert ? fxConvert(q.price, q.currency, base, s.fx) : q.price
  const currency = canConvert ? base : q.currency
  if (s.settings.region === 'IN') return { value: (perOunce / GRAMS_PER_TROY_OUNCE) * 10, currency, per: '10 g' }
  return { value: perOunce, currency, per: 'oz' }
}
