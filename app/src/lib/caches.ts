import { clearQuoteCache } from './quotes'
import { clearMfCaches } from './mf'
import { clearMacroCache } from './macro'
import { clearWatchQuotes } from './markets'
import { clearFxHistory } from './fxHistory'

/** Every key this app writes to the page's own storage starts with this. */
const KEY_PREFIX = 'munora-'

/**
 * Forget everything fetched from a feed and kept for speed: prices, the markets strip,
 * fund data, national statistics and rate histories. The data store is not touched,
 * and the next look at any of them fetches it again.
 */
export function clearFeedCaches(): void {
  clearQuoteCache()
  clearMfCaches()
  clearMacroCache()
  clearWatchQuotes()
  clearFxHistory()
}

/**
 * The page's side of "Erase all data". The caches say which funds, tickers and
 * currencies were looked at, so they go with the data: first each module's own, then
 * anything else under this app's prefix, so a cache added later cannot be forgotten
 * here. Where the store itself lives in the page's storage, the storage adapter has
 * already removed it.
 */
export function clearPageStorage(): void {
  clearFeedCaches()
  try {
    const doomed: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key !== null && key.startsWith(KEY_PREFIX)) doomed.push(key)
    }
    for (const key of doomed) localStorage.removeItem(key)
  } catch {
    /* no storage: nothing was kept there */
  }
}
