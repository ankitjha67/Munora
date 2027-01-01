import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { resetStorage } from './setup'
import { clearFeedCaches, clearPageStorage } from '../src/lib/caches'
import { loadWatchQuotes, saveWatchQuotes } from '../src/lib/markets'
import { armExplore, exploreArmed } from '../src/lib/mf'
import { quoteKey } from '../src/lib/quotes'
import type { Quote } from '../src/lib/quotes'

const STORE_KEY = 'munora-store-v1'
const keys = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) as string).sort()

/** Every storage key named anywhere in the app's source, so a cache added later is covered here too. */
function keysInSource(): string[] {
  const found = new Set<string>()
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.tsx?$/.test(entry.name)) for (const m of readFileSync(full, 'utf8').matchAll(/'(munora-[a-z0-9-]+)'/g)) found.add(m[1])
    }
  }
  walk(path.join(process.cwd(), 'src'))
  return [...found].sort()
}

beforeEach(() => resetStorage())

test('the source names the store key and at least the caches known today', () => {
  const named = keysInSource()
  assert.ok(named.includes(STORE_KEY))
  for (const key of ['munora-fx-history-v1', 'munora-macro-v2', 'munora-market-watch-v1', 'munora-mf-watch-sum-v1', 'munora-mf-explore-v2']) {
    assert.ok(named.includes(key), `${key} is named in the source`)
  }
})

test('clearing cached market data empties every cache and leaves the store alone', () => {
  const caches = keysInSource().filter((k) => k !== STORE_KEY)
  for (const key of caches) localStorage.setItem(key, '{}')
  localStorage.setItem(STORE_KEY, '{"the":"store"}')
  localStorage.setItem('unrelated', 'kept')

  clearFeedCaches()
  assert.deepEqual(keys(), [STORE_KEY, 'unrelated'].sort(), 'a cache that survives this is missing from clearFeedCaches')
  assert.equal(localStorage.getItem(STORE_KEY), '{"the":"store"}')
})

test('what the modules themselves saved is gone after a clear', () => {
  const quote: Quote = { kind: 'security', symbol: 'VWRL.L', price: 101.5, currency: 'GBP', at: Date.UTC(2026, 11, 30), source: 'test' }
  saveWatchQuotes(new Map([[quoteKey(quote), quote]]), [{ kind: 'security', symbol: 'VWRL.L', name: 'Vanguard FTSE All-World' }])
  armExplore()
  assert.equal(loadWatchQuotes().size, 1)
  assert.equal(exploreArmed(), true)

  clearFeedCaches()
  assert.equal(loadWatchQuotes().size, 0)
  assert.equal(exploreArmed(), false)
  assert.deepEqual(keys(), [])
})

test('erasing removes everything under the app prefix from the page storage, and nothing else', () => {
  for (const key of keysInSource()) localStorage.setItem(key, '{}')
  localStorage.setItem('munora-a-cache-added-later', '{}')
  localStorage.setItem(`${STORE_KEY}.set-aside-1700000000000`, '{}')
  localStorage.setItem('unrelated', 'kept')
  localStorage.setItem('another-app-munora-lookalike', 'kept')

  clearPageStorage()
  assert.deepEqual(keys(), ['another-app-munora-lookalike', 'unrelated'])
})
