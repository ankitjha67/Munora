// The live-feed checks themselves: one real answer from every keyless data feed the
// app uses, read through the app's own fetchers and parsers. Two runners share this
// file: check-feeds.entry.ts under Node, and check-feeds.desktop.entry.ts inside the
// real desktop app. Nothing here may depend on Node or on a browser.

import { fetchDailyHistory, fetchHistory, fetchQuotes, quoteKey, searchInstruments } from '../src/lib/quotes'
import type { InstrumentRef } from '../src/lib/quotes'
import { addDays, simulate } from '../src/lib/recurring'
import { todayISO } from '../src/lib/dates'
import { fetchFxTable } from '../src/lib/fx'
import { fetchFxHistory } from '../src/lib/fxHistory'
import { EXPLORE_CATEGORIES, exploreCategory, getAllSchemes, getScheme, searchSchemes } from '../src/lib/mf'
import { getMacro, macroHasData } from '../src/lib/macro'
import { fetchLatestRelease } from '../src/lib/updates'

interface Check {
  feed: string
  what: string
  run: () => Promise<string>
}

function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

const money = (n: number, currency: string) => `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`

/** One instrument through the batch fetcher, as the app does it. */
async function quote(ref: InstrumentRef, currency?: string): Promise<string> {
  const batch = await fetchQuotes([ref], 0)
  const q = batch.quotes.get(quoteKey(ref))
  need(q, batch.errors.get(quoteKey(ref)) ?? 'no quote came back')
  need(q.price > 0, `price is ${q.price}`)
  if (currency) need(q.currency === currency, `quoted in ${q.currency}, expected ${currency}`)
  // A price stamped more than ten days ago means the feed has stopped updating.
  need(Date.now() - q.at < 10 * 86_400_000, `price is from ${new Date(q.at).toISOString().slice(0, 10)}`)
  // Every kind of instrument has a change for the day: a metal takes it from its
  // futures contract, so a missing one there means that second feed has gone quiet.
  need(q.changePct !== undefined && Number.isFinite(q.changePct), 'no change for the day came back')
  need(q.prevClose !== undefined && q.prevClose > 0, 'no previous close came back')
  return `${q.name ?? ref.symbol}: ${money(q.price, q.currency)} (${q.changePct >= 0 ? '+' : ''}${q.changePct.toFixed(2)}% today)`
}

async function history(ref: InstrumentRef, range: '1m' | '1y' | '5y', atLeast: number): Promise<string> {
  const points = await fetchHistory(ref, range)
  need(points.length >= atLeast, `only ${points.length} points came back`)
  need(points.every((p, i) => p.price > 0 && (i === 0 || p.date > points[i - 1].date)), 'points are not positive and in date order')
  return `${points.length} points, ${points[0].date} to ${points[points.length - 1].date}`
}

/**
 * The settled daily prices a recurring investment is priced from, and a year or so of
 * monthly instalments run through them the way the app does it.
 */
async function instalments(ref: InstrumentRef, daysBack: number, atLeast: number): Promise<string> {
  const today = todayISO()
  const from = addDays(today, -daysBack)
  const points = await fetchDailyHistory(ref, from)
  need(points.length >= atLeast, `only ${points.length} daily prices came back`)
  need(points.every((p, i) => p.price > 0 && p.date >= from && (i === 0 || p.date > points[i - 1].date)), 'prices are not positive, in date order and inside the window asked for')
  const sim = simulate({ kind: ref.kind, amount: 100, amountAsOf: from, frequency: 'monthly', startDate: from }, points, from, today, today)
  need(sim.unpriced.length === 0, `${sim.unpriced.length} instalments had no price within reach: ${sim.unpriced.slice(0, 3).join(', ')}`)
  const due = Math.floor(daysBack / 31)
  need(sim.instalments.length >= due - 1, `only ${sim.instalments.length} of about ${due} monthly instalments were priced`)
  need(sim.instalments.every((i) => i.pricedOn >= i.date && i.pricedOn < today && i.units > 0), 'an instalment was priced before its day, or at a price not yet settled')
  return `${points.length} daily prices from ${points[0].date} to ${points[points.length - 1].date}; ${sim.instalments.length} monthly instalments priced, ${sim.waiting.length} waiting`
}

const CHECKS: Check[] = [
  { feed: 'Yahoo Finance', what: 'US share price', run: () => quote({ kind: 'security', symbol: 'AAPL' }, 'USD') },
  { feed: 'Yahoo Finance', what: 'index level', run: () => quote({ kind: 'security', symbol: '^GSPC' }) },
  { feed: 'Yahoo Finance', what: 'Indian share price', run: () => quote({ kind: 'security', symbol: 'RELIANCE.NS' }, 'INR') },
  // London quotes arrive in pence; the app turns them into pounds.
  { feed: 'Yahoo Finance', what: 'London share price in pounds', run: () => quote({ kind: 'security', symbol: 'VOD.L' }, 'GBP') },
  { feed: 'Yahoo Finance', what: 'five years of history', run: () => history({ kind: 'security', symbol: 'VTI' }, '5y', 200) },
  { feed: 'Yahoo Finance', what: 'three years of daily closes, for pricing instalments', run: () => instalments({ kind: 'security', symbol: 'VTI' }, 1100, 700) },
  { feed: 'Yahoo Finance', what: 'a year of daily closes of an Indian share, for pricing instalments', run: () => instalments({ kind: 'security', symbol: 'RELIANCE.NS' }, 370, 220) },
  {
    feed: 'Yahoo Finance',
    what: 'search by name',
    run: async () => {
      const hits = await searchInstruments('security', 'apple')
      need(hits.some((h) => h.symbol === 'AAPL'), `AAPL is not among ${hits.length} results`)
      return `${hits.length} results, including AAPL`
    },
  },
  { feed: 'CoinGecko', what: 'coin price', run: () => quote({ kind: 'crypto', symbol: 'bitcoin' }, 'USD') },
  { feed: 'CoinGecko', what: 'a year of history', run: () => history({ kind: 'crypto', symbol: 'bitcoin' }, '1y', 300) },
  { feed: 'CoinGecko', what: 'ten months of daily prices, for pricing instalments', run: () => instalments({ kind: 'crypto', symbol: 'bitcoin' }, 300, 290) },
  {
    feed: 'CoinGecko',
    what: 'search by name',
    run: async () => {
      const hits = await searchInstruments('crypto', 'ethereum')
      need(hits.some((h) => h.symbol === 'ethereum'), 'ethereum is not among the results')
      return `${hits.length} results, including ethereum`
    },
  },
  { feed: 'gold-api.com', what: 'gold spot price, day change from the futures contract', run: () => quote({ kind: 'metal', symbol: 'XAU' }, 'USD') },
  { feed: 'gold-api.com', what: 'silver spot price, day change from the futures contract', run: () => quote({ kind: 'metal', symbol: 'XAG' }, 'USD') },
  { feed: 'Yahoo Finance', what: 'gold history from the futures contract', run: () => history({ kind: 'metal', symbol: 'XAU' }, '1y', 200) },
  { feed: 'Yahoo Finance', what: 'two years of daily gold closes, for pricing instalments', run: () => instalments({ kind: 'metal', symbol: 'XAU' }, 740, 450) },
  {
    feed: 'AMFI (mfapi.in)',
    what: 'fund search',
    run: async () => {
      const hits = await searchSchemes('parag parikh flexi cap')
      need(hits.length > 0, 'no schemes came back')
      return `${hits.length} schemes, first: ${hits[0].schemeName}`
    },
  },
  {
    feed: 'AMFI (mfapi.in)',
    what: 'NAV history of one scheme',
    run: async () => {
      const scheme = await getScheme(122639, 0)
      need(scheme.navs.length > 500, `only ${scheme.navs.length} NAVs came back`)
      const last = scheme.navs[scheme.navs.length - 1]
      need(last.nav > 0, `latest NAV is ${last.nav}`)
      return `${scheme.meta.scheme_name}: ${money(last.nav, 'INR')} on ${last.date}, ${scheme.navs.length} NAVs`
    },
  },
  { feed: 'AMFI (mfapi.in)', what: 'a fund priced as a holding', run: () => quote({ kind: 'mf', symbol: '122639' }, 'INR') },
  { feed: 'AMFI (mfapi.in)', what: 'five years of NAVs, for pricing SIP instalments', run: () => instalments({ kind: 'mf', symbol: '122639' }, 1830, 1100) },
  {
    feed: 'AMFI (mfapi.in)',
    what: 'the full scheme list, for the new-fund scan',
    run: async () => {
      const all = await getAllSchemes()
      need(all.length > 10_000, `only ${all.length} schemes came back`)
      need(all.some((r) => r.schemeCode === 122639), 'scheme 122639 is not in the list')
      return `${all.length.toLocaleString('en-US')} schemes`
    },
  },
  {
    feed: 'AMFI (mfapi.in)',
    what: 'a category ranked by one-year return',
    run: async () => {
      // Gold funds are the smallest category, so this is the cheapest full run of the
      // explorer: the latest NAV of every live scheme, then one year-ago lookup a fund.
      const gold = EXPLORE_CATEGORIES.find((c) => c.key === 'gold')
      need(gold, 'the gold category is gone')
      const result = await exploreCategory(gold, 3, true)
      need(result.rows.length > 0, `none of ${result.candidates} funds could be ranked`)
      const top = result.rows[0]
      need(top.returns.r1y !== undefined && Number.isFinite(top.returns.r1y), 'the top fund has no one-year return')
      return `${result.ranked} of ${result.candidates} funds ranked as of ${result.asOf}; best: ${top.name} at ${(top.returns.r1y * 100).toFixed(1)}%`
    },
  },
  {
    feed: 'open.er-api.com',
    what: 'exchange rates',
    run: async () => {
      const fx = await fetchFxTable()
      need(fx.rates.USD === 1, 'the dollar is not the pivot')
      for (const code of ['EUR', 'GBP', 'INR', 'JPY', 'AED']) need(fx.rates[code] > 0, `no rate for ${code}`)
      return `${Object.keys(fx.rates).length} currencies from ${fx.source}; 1 USD = ${fx.rates.INR.toFixed(2)} INR`
    },
  },
  {
    feed: 'Frankfurter (ECB)',
    what: 'a year of dollar to rupee rates',
    run: async () => {
      const points = await fetchFxHistory('USD', 'INR', '1y')
      need(points.length > 200, `only ${points.length} days came back`)
      need(points.every((p) => p.rate > 0), 'a rate is not positive')
      return `${points.length} business days, ${points[0].date} to ${points[points.length - 1].date}`
    },
  },
  {
    feed: 'World Bank',
    what: 'inflation and growth for India',
    run: async () => {
      const snap = await getMacro('INR', true)
      need(macroHasData(snap), 'no indicator has data')
      const latest = snap.series.inflation?.latest
      need(latest, 'no inflation figure')
      need(snap.series.inflation.history.length > 3, 'no inflation history')
      return `${snap.countryName}: inflation ${latest.value.toFixed(1)}% in ${latest.year}, from ${snap.source}`
    },
  },
  {
    feed: 'GitHub',
    what: 'latest release of this app',
    run: async () => {
      const release = await fetchLatestRelease('ankitjha67/Munora')
      need(release.version, 'no version on the latest release')
      return `v${release.version} with ${release.assets.length} files`
    },
  },
]

export interface FeedCheckResult {
  total: number
  failed: number
}

/**
 * Run every check whose name contains one of `only` (all of them when `only` is empty),
 * one after another so no feed sees a burst, and report each on a line of its own.
 */
export async function runFeedChecks(only: readonly string[], log: (line: string) => void): Promise<FeedCheckResult> {
  const wanted = only.map((o) => o.toLowerCase())
  const selected = CHECKS.filter((c) => wanted.length === 0 || wanted.some((o) => `${c.feed} ${c.what}`.toLowerCase().includes(o)))
  let failed = 0
  for (const c of selected) {
    const label = `${c.feed.padEnd(18)} ${c.what}`
    try {
      log(`ok    ${label}: ${await c.run()}`)
    } catch (err) {
      failed++
      log(`FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { total: selected.length, failed }
}
