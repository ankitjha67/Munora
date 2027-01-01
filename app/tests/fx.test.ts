import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { fetchFxTable, fxConvert, fxRate, fxStale, hasRate, mergeFxTables, seedFxTable } from '../src/lib/fx'
import type { FxTable } from '../src/lib/types'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Answer by host. A host that is not listed behaves like a feed that cannot be reached. */
function stubFetch(answers: Record<string, () => Response>): string[] {
  const asked: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    asked.push(url)
    const host = Object.keys(answers).find((h) => url.includes(h))
    if (!host) throw new TypeError('Failed to fetch')
    return answers[host]()
  }) as typeof fetch
  return asked
}

const table = (rates: Record<string, number>, fetchedAt: number, source = 'test'): FxTable => ({ pivot: 'USD', rates, fetchedAt, source })

test('the main feed is used when it answers, and anything that is not a positive number is left out', async () => {
  const asked = stubFetch({
    'open.er-api.com': () => json({ result: 'success', rates: { USD: 1, INR: 93.77, AED: 3.6725, ZERO: 0, NEG: -2, TEXT: 'n/a', NONE: null } }),
  })
  const got = await fetchFxTable()
  assert.equal(got.source, 'open.er-api.com')
  assert.equal(got.pivot, 'USD')
  assert.deepEqual(got.rates, { USD: 1, INR: 93.77, AED: 3.6725 })
  assert.equal(asked.length, 1, 'the second feed is not asked when the first one answered')
  assert.equal(fxStale(got), false)
})

test('when the main feed fails or answers nonsense, the central-bank feed is read instead', async () => {
  const broken: Array<[string, () => Response]> = [
    ['a server error', () => json({}, 500)],
    ['an error reply', () => json({ result: 'error' })],
    ['a table that is not per dollar', () => json({ result: 'success', rates: { USD: 2, INR: 90 } })],
    ['a page that is not JSON', () => new Response('<html>busy</html>', { status: 200 })],
  ]
  for (const [what, primary] of broken) {
    const asked = stubFetch({ 'open.er-api.com': primary, frankfurter: () => json({ base: 'USD', rates: { EUR: 0.92, INR: 93.5 } }) })
    const got = await fetchFxTable()
    assert.equal(got.source, 'frankfurter.dev (ECB)', what)
    assert.deepEqual(got.rates, { EUR: 0.92, INR: 93.5, USD: 1 }, what)
    assert.equal(asked.length, 2, what)
  }
})

test('with both feeds out of reach the fetch fails, so the rates already held are not replaced', async () => {
  stubFetch({})
  await assert.rejects(fetchFxTable())
  stubFetch({ 'open.er-api.com': () => json({}, 503), frankfurter: () => json({ message: 'no rates here' }) })
  await assert.rejects(fetchFxTable())
})

test('a shorter table from the second feed does not drop the currencies it lacks', () => {
  const held = table({ USD: 1, INR: 90, AED: 3.67, EUR: 0.9 }, 1000, 'open.er-api.com')
  const shorter = table({ USD: 1, INR: 93.5, EUR: 0.92 }, 2000, 'frankfurter.dev (ECB)')
  const merged = mergeFxTables(held, shorter)
  assert.equal(merged.rates.AED, 3.67, 'a rate only the old table has is kept: dropping it would count that money one for one')
  assert.equal(merged.rates.INR, 93.5, 'a rate both have is the new one')
  assert.equal(merged.rates.EUR, 0.92)
  assert.equal(merged.fetchedAt, 2000)
  assert.equal(merged.source, 'frankfurter.dev (ECB)')
  assert.deepEqual(held.rates, { USD: 1, INR: 90, AED: 3.67, EUR: 0.9 }, 'the table that was held is not modified')
  assert.deepEqual(shorter.rates, { USD: 1, INR: 93.5, EUR: 0.92 })
  assert.equal(mergeFxTables(undefined, shorter), shorter, 'with nothing held, the new table is the table')
})

test('conversion goes through the dollar, and a missing rate leaves the amount alone and says so', () => {
  const fx = table({ USD: 1, INR: 100, EUR: 0.5 }, Date.now())
  assert.equal(fxConvert(1000, 'INR', 'USD', fx), 10)
  assert.equal(fxConvert(1000, 'INR', 'EUR', fx), 5)
  assert.equal(fxConvert(5, 'EUR', 'INR', fx), 1000)
  assert.equal(fxConvert(7, 'USD', 'USD', fx), 7)
  assert.equal(fxRate('INR', 'USD', fx), 0.01)
  assert.equal(fxRate('USD', 'INR', fx), 100)

  assert.equal(hasRate('AED', fx), false)
  assert.equal(fxConvert(7, 'AED', 'USD', fx), 7, 'no rate: the figure is left as it is, and hasRate is how a caller finds out')
  assert.equal(fxRate('AED', 'USD', fx), undefined)
  assert.equal(fxConvert(7, 'INR', 'USD', undefined), 7)
  assert.equal(fxRate('INR', 'USD', undefined), undefined)
  assert.equal(hasRate('INR', undefined), false)
})

test('rates are fetched again after twelve hours, and the built-in table counts as old from the start', () => {
  const hour = 3600 * 1000
  assert.equal(fxStale(undefined), true)
  assert.equal(fxStale(table({ USD: 1 }, Date.now() - 11 * hour)), false)
  assert.equal(fxStale(table({ USD: 1 }, Date.now() - 13 * hour)), true)
  // The demo household starts on this table. Stamped as old, it is replaced by live
  // rates the first time anything is held in another currency.
  const seed = seedFxTable(0)
  assert.equal(fxStale(seed), true)
  assert.equal(seed.rates.USD, 1)
  assert.ok(Object.values(seed.rates).every((r) => Number.isFinite(r) && r > 0))
})
