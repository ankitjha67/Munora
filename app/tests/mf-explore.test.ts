import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { resetStorage } from './setup'
import {
  EXPLORE_CATEGORIES,
  EXPLORE_TTL_MS,
  MF_GATE,
  clearMfCaches,
  computeReturns,
  exploreCategory,
  exploreStale,
  isDirectGrowth,
  loadExploreCache,
  navFreshness,
  saveExploreCache,
  shiftMonths,
} from '../src/lib/mf'
import type { ExploreCategory, ExploreResult, MfScheme } from '../src/lib/mf'
import { NetError } from '../src/lib/net'

// These tests are about which funds are screened, what each is measured against and
// what is kept on the device. Pacing is covered in mf-gate.test.ts, so the gate is
// opened wide here, and it reopens quickly after the one test that makes it close.
MF_GATE.perSecond = 10_000
MF_GATE.burst = 10_000
MF_GATE.refusalPauseMs = 1
MF_GATE.closedMs = 30

/** One scheme as the stubbed API knows it. Dates are ISO here and written the feed's way on the wire. */
interface Fund {
  code: number
  name: string
  category: string
  house?: string
  /** Latest NAV and the day it is for. */
  nav?: number
  date?: string
  /** A true Growth option has a growth ISIN and no reinvestment ISIN. */
  isinGrowth?: string | null
  isinDiv?: string | null
  /** NAVs from about a year back, by date. */
  history?: Record<string, number>
}

const LATEST = 'https://api.mfapi.in/mf/latest'
const RANGE = /^https:\/\/api\.mfapi\.in\/mf\/(\d+)\?startDate=(\d{4}-\d{2}-\d{2})&endDate=(\d{4}-\d{2}-\d{2})$/
const PAST_KEY = 'munora-mf-past-v1'
const MID = 'Equity Scheme - Mid Cap Fund'

let funds: Fund[] = []
/** The newest NAV date most of the feed carries. */
let feedDate = '2026-12-24'
let calls: string[] = []
/** Answer one request in place of the stub, or return undefined to let the stub answer. */
let fault: (url: string) => Response | undefined = () => undefined
/** Answer a date-range request with every NAV the fund has, whatever days were asked for. */
let ignoreRange = false

const dmy = (iso: string) => iso.split('-').reverse().join('-')
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Two schemes no test screens, so the feed's newest date is always shared by more than one. */
const others = (): Fund[] => [
  { code: 990001, name: 'Other Gilt Fund - Regular Plan - Growth', category: 'Debt Scheme - Gilt Fund' },
  { code: 990002, name: 'Other Gilt Fund - Regular Plan - IDCW', category: 'Debt Scheme - Gilt Fund' },
]

/** A row of /mf/latest, shaped like the real ones: NAV as text, date as DD-MM-YYYY. */
const latestRow = (f: Fund) => ({
  schemeCode: f.code,
  schemeName: f.name,
  fundHouse: f.house ?? 'Test Mutual Fund',
  schemeType: 'Open Ended Schemes',
  schemeCategory: f.category,
  isinGrowth: f.isinGrowth === undefined ? `INF${f.code}` : f.isinGrowth,
  isinDivReinvestment: f.isinDiv ?? null,
  nav: (f.nav ?? 100).toFixed(5),
  date: dmy(f.date ?? feedDate),
})

function answer(url: string): Response {
  const instead = fault(url)
  if (instead) return instead
  if (url === LATEST) return json([...funds, ...others()].map(latestRow))
  const m = RANGE.exec(url)
  const fund = m ? funds.find((f) => f.code === Number(m[1])) : undefined
  if (!m || !fund) return json({ error: 'not stubbed' }, 404)
  const points = Object.entries(fund.history ?? {})
    .filter(([date]) => ignoreRange || (date >= m[2] && date <= m[3]))
    .sort(([a], [b]) => (a < b ? 1 : -1))
  return json({
    meta: { fund_house: fund.house ?? 'Test Mutual Fund', scheme_type: 'Open Ended Schemes', scheme_category: fund.category, scheme_code: fund.code, scheme_name: fund.name, isin_growth: null, isin_div_reinvestment: null },
    data: points.map(([date, nav]) => ({ date: dmy(date), nav: nav.toFixed(5) })),
    status: 'SUCCESS',
  })
}

/** The year-ago lookups sent so far, and the downloads of the whole fund list. */
const lookups = () => calls.filter((url) => RANGE.test(url))
const lookedUp = () => lookups().map((url) => Number(RANGE.exec(url)?.[1])).sort((a, b) => a - b)
const downloads = () => calls.filter((url) => url === LATEST).length

function category(key: string): ExploreCategory {
  const found = EXPLORE_CATEGORIES.find((c) => c.key === key)
  assert.ok(found, `no Explore category called ${key}`)
  return found
}

function near(actual: number | undefined, expected: number, what = 'value') {
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${what}: got ${actual}, expected ${expected}`)
}

/** A made-up mid-cap fund whose NAV was 100 a year before the feed's date, unless told otherwise. */
const mid = (code: number, label: string, extra: Partial<Fund> = {}): Fund => ({
  code,
  name: `${label} Mid Cap Fund - Direct Plan - Growth`,
  category: MID,
  history: { '2025-12-24': 100 },
  ...extra,
})

/** Close the app and open it again: what was in memory is gone, what is on the device stays. */
function relaunch() {
  const kept: [string, string][] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    const value = key === null ? null : localStorage.getItem(key)
    if (key !== null && value !== null) kept.push([key, value])
  }
  clearMfCaches()
  for (const [key, value] of kept) localStorage.setItem(key, value)
}

const realFetch = globalThis.fetch
beforeEach(() => {
  funds = []
  feedDate = '2026-12-24'
  calls = []
  fault = () => undefined
  ignoreRange = false
  resetStorage()
  clearMfCaches()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    return answer(url)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

// Scheme names, fund houses and categories in the next three tests are rows that
// api.mfapi.in/mf/latest carried on 2026-12-31. NAVs are made up to keep the sums plain.

test('only live Direct-Growth funds of the category are screened', async () => {
  const nippon = 'Nippon India Mutual Fund'
  funds = [
    { code: 118668, name: 'Nippon India Growth Mid Cap Fund - Direct Plan - Growth Option', category: MID, house: nippon, nav: 120, history: { '2025-12-24': 100 } },
    { code: 100377, name: 'Nippon India Growth Mid Cap Fund - Regular Plan - Growth Option', category: MID, house: nippon, nav: 118, history: { '2025-12-24': 100 } },
    // "Growth" is part of this fund's name, so its other options carry the word too.
    { code: 118666, name: 'Nippon India Growth Mid Cap Fund - Direct Plan - IDCW Option', category: MID, house: nippon, nav: 90, isinDiv: 'INF204K01E47', history: { '2025-12-24': 10 } },
    { code: 118665, name: 'Nippon India Growth Mid Cap Fund - Direct Plan - Bonus Option', category: MID, house: nippon, nav: 800, history: { '2025-12-24': 100 } },
    // Merged into another fund in November 2022. The feed still lists its last NAV,
    // and going by its own history it would come out on top.
    { code: 119807, name: 'L&T Mid Cap Fund-Direct Plan-Growth', category: MID, house: 'L&T Mutual Fund', nav: 229.3027, date: '2022-11-24', isinGrowth: null, history: { '2021-11-24': 100 } },
    { code: 118678, name: 'Nippon India Vision Large & Mid Cap Fund - Direct Plan - Growth Option', category: 'Equity Scheme - Large & Mid Cap Fund', house: nippon, nav: 300, history: { '2025-12-24': 100 } },
  ]
  const res = await exploreCategory(category('mid'))
  assert.equal(res.candidates, 1)
  assert.equal(res.ranked, 1)
  assert.equal(res.failed, 0)
  assert.equal(res.asOf, '2026-12-24')
  assert.equal(res.rows.length, 1)
  const [row] = res.rows
  assert.deepEqual({ ...row, returns: { ...row.returns, r1y: 0 } }, {
    code: 118668,
    name: 'Nippon India Growth Mid Cap Fund - Direct Plan - Growth Option',
    category: MID,
    fundHouse: nippon,
    returns: { latest: 120, latestDate: '2026-12-24', r1y: 0 },
  })
  near(row.returns.r1y, 0.2, '1-year return')
  assert.deepEqual(lookups(), ['https://api.mfapi.in/mf/118668?startDate=2025-12-14&endDate=2026-01-14'], 'no other fund had its history looked up')
})

test('each category takes the funds AMFI files under it, in the old wording and in the new', async () => {
  // The first column is the Explore category the scheme belongs to, or '' for none.
  const table: [key: string, code: number, category: string, name: string][] = [
    ['index', 118881, 'Other Scheme - Index Funds', 'Taurus Nifty 50 Index Fund - Direct Plan - Growth'],
    ['index', 149039, 'Index Funds - Equity Funds', 'Navi Nifty 50 Index Fund - Direct Plan - Growth'],
    ['index', 119827, 'Other Scheme - Index Funds', 'SBI NIFTY INDEX FUND - Direct Plan - Growth'],
    ['index', 118741, 'Other Scheme - Index Funds', 'Nippon India Index Fund - Nifty 50 Plan - Direct Plan - Growth Option'],
    ['index', 119065, 'Other Scheme - Index Funds', 'HDFC BSE Sensex Index Fund - Direct Plan - Growth Option'],
    ['index', 149832, 'Other Scheme - Index Funds', 'BANDHAN NIFTY 100 INDEX FUND - Direct Plan - Growth'],
    // Strategies built on those indices, other indices, and bond or mixed index funds.
    ['', 148962, 'Index Funds - Equity Funds', 'Aditya Birla Sun Life Nifty 50 Equal Weight index Fund - Direct Plan - GROWTH'],
    ['', 152713, 'Other Scheme - Index Funds', 'HDFC NIFTY100 Low Volatility 30 Index Fund - Direct Plan - Growth Option'],
    ['', 149254, 'Other Scheme - Index Funds', 'Edelweiss Nifty 100 Quality 30 Index Fund - Direct Plan - Growth'],
    ['', 143341, 'Index Funds - Equity Funds', 'UTI - Nifty Next 50 Index Fund - Direct Plan - Growth'],
    ['', 147625, 'Other Scheme - Index Funds', 'Motilal Oswal Nifty 500 Index Fund - Direct Plan - Growth'],
    ['', 148807, 'Index Funds - Equity Funds', 'Aditya Birla Sun Life Nifty Midcap 150 Index Fund - Direct Plan - GROWTH'],
    ['', 151165, 'Index Funds - Equity Funds', '360 ONE ELSS Tax Saver Nifty 50 Index Fund - Direct Plan - GROWTH Option'],
    ['', 150358, 'Index Funds - Debt Funds', 'Mirae Asset Nifty SDL Jun 2027 Index Fund - Direct Plan - Growth'],
    ['', 148795, 'Other Scheme - Index Funds', 'Edelweiss NIFTY PSU Bond Plus SDL Apr 2026 50:50 Index Fund - Direct Plan - Growth'],
    ['', 154793, 'Index Funds - Hybrid Fund', 'HDFC Nifty LargeMidcap250 Plus 8-13 yr G-sec 70:30 Index Fund - Direct Plan - Growth Option'],
    ['flexi', 118424, 'Equity Scheme - Flexi Cap Fund', 'BANDHAN Flexi Cap Fund - Direct Plan - Growth'],
    ['flexi', 118275, 'Equity Schemes - Flexi Cap Fund', 'Canara Robeco Flexi Cap Fund - Direct Plan - GROWTH OPTION'],
    ['large', 118531, 'Equity Scheme - Large Cap Fund', 'Franklin India Large Cap Fund - Direct Plan - Growth'],
    ['large', 118825, 'Equity Schemes - Large Cap Fund', 'Mirae Asset Large Cap Fund - Direct Plan - Growth'],
    ['', 118419, 'Equity Scheme - Large & Mid Cap Fund', 'Bandhan Large & Mid Cap Fund - Direct Plan - Growth'],
    ['mid', 118533, 'Equity Scheme - Mid Cap Fund', 'Franklin India Mid Cap Fund - Direct Plan - Growth'],
    ['mid', 119775, 'Equity Schemes - Mid Cap Fund', 'Kotak Mid Cap Fund - Direct Plan - Growth'],
    ['small', 118778, 'Equity Scheme - Small Cap Fund', 'Nippon India Small Cap Fund - Direct Plan - Growth Option'],
    ['small', 125354, 'Equity Schemes - Small Cap Fund', 'Axis Small Cap Fund - Direct Plan - Growth Option'],
    ['elss', 111549, 'Equity Scheme - ELSS', 'Quantum ELSS Tax Saver Fund - Direct Plan - Growth Option'],
    ['elss', 118285, 'Equity Schemes - ELSS- Tax Saver Fund', 'Canara Robeco ELSS - Tax Saver Fund - Direct Plan - GROWTH OPTION'],
    // A closed series from before 2018, still filed under the bare old category.
    ['', 140487, 'ELSS', 'SBI Long Term Advantage Fund - Series IV - Direct Plan - Growth'],
    ['hybrid', 118546, 'Hybrid Scheme - Aggressive Hybrid Fund', 'Franklin India Aggressive Hybrid Fund - Direct Plan - Growth'],
    ['hybrid', 118272, 'Hybrid Schemes - Aggressive Hybrid Fund', 'Canara Robeco Aggressive Hybrid Fund - Direct Plan - GROWTH OPTION'],
    ['hybrid', 118794, 'Hybrid Schemes - Aggressive Hybrid Fund', 'Nippon India Aggressive Hybrid Fund (Existing Number of Segregated Portfolios - 2) - Direct Plan - Growth Option'],
    ['', 118485, 'Other Scheme - FoF Domestic', 'Bandhan Aggressive Hybrid Passive FOF - Direct Plan - Growth'],
    ['liquid', 118364, 'Debt Scheme - Liquid Fund', 'BANDHAN LIQUID Fund - Direct Plan - Growth'],
    ['liquid', 118859, 'Income/Debt Oriented Schemes - Liquid Fund', 'Mirae Asset Liquid Fund - Direct Plan - Growth'],
    ['liquid', 118384, 'Debt Scheme - Money Market Fund', 'Bandhan Money  Market Fund - Direct Plan - Growth'],
    ['liquid', 119746, 'Income/Debt Oriented Schemes - Money Market Fund', 'Kotak Money Market Fund - Direct Plan - (Growth)'],
    ['', 119110, 'Debt Scheme - Overnight Fund', 'HDFC Overnight Fund - Direct Plan - Growth Option'],
    // Money nobody has claimed, parked in a plan of its own.
    ['', 139235, 'Income/Debt Oriented Schemes - Liquid Fund', 'Canara Robeco Liquid Fund - Direct Plan - Unclaimed Redemption and Dividend Plan-Growth Option'],
    ['gold', 119132, 'Other Scheme - FoF Domestic', 'HDFC Gold ETF Fund of Fund - Direct Plan - Growth Option'],
    ['gold', 120473, 'Fund of Funds Scheme (Domestic) - Fund of Funds Scheme (Domestic)', 'Axis Gold Fund - Direct Plan - Growth option'],
    ['gold', 119788, 'Other Scheme - FoF Domestic', 'SBI GOLD FUND - Direct Plan - Growth'],
    // "Asset" is part of this fund house's name. It is not a multi-asset fund.
    ['gold', 153007, 'Fund of Funds Scheme (Domestic) - Fund of Funds Scheme (Domestic)', 'Mirae Asset Gold ETF Fund of Fund - Direct Plan - Growth'],
    ['', 153812, 'Fund of Funds Scheme (Domestic) - Fund of Funds Scheme (Domestic)', 'Mirae Asset Gold Silver Passive FoF - Direct Plan - Growth'],
    ['', 150581, 'Other Scheme - FoF Domestic', 'Edelweiss Gold and Silver ETF FOF - Direct Plan - Growth'],
    ['', 149760, 'Other Scheme - FoF Domestic', 'Nippon India Silver ETF FOF - Direct Plan - Growth Option'],
    ['', 117608, 'Other Scheme - FoF Domestic', 'Quantum Multi Asset Active FOF - Direct Plan - Growth Option'],
    ['', 119277, 'Other Scheme - FoF Overseas', 'DSP World Gold Mining Overseas Equity Omni FoF - Direct Plan - Growth'],
  ]
  funds = table.map(([, code, cat, name], i) => ({ code, name, category: cat, nav: 110 + i, history: { '2025-12-24': 100 } }))
  const byCode = (a: number, b: number) => a - b

  assert.deepEqual(EXPLORE_CATEGORIES.map((c) => c.key), ['index', 'flexi', 'large', 'mid', 'small', 'elss', 'hybrid', 'liquid', 'gold'])
  const results = await Promise.all(EXPLORE_CATEGORIES.map((c) => exploreCategory(c, 50)))
  assert.equal(downloads(), 1, 'all nine screens share one download of the fund list')
  EXPLORE_CATEGORIES.forEach((c, i) => {
    const expected = table.filter(([key]) => key === c.key).map(([, code]) => code).sort(byCode)
    assert.ok(expected.length > 0, `the table has no rows for ${c.key}`)
    assert.deepEqual(results[i].rows.map((r) => r.code).sort(byCode), expected, c.title)
    assert.equal(results[i].candidates, expected.length, c.title)
  })
  assert.deepEqual(lookedUp(), table.filter(([key]) => key !== '').map(([, code]) => code).sort(byCode), 'history is only looked up for funds that belong somewhere')
})

test('a scheme that only borrows the Growth name loses to the real Growth plan', async () => {
  const small = 'Equity Scheme - Small Cap Fund'
  const liquid = 'Income/Debt Oriented Schemes - Liquid Fund'
  funds = [
    // Two schemes with one name. The lower code is the IDCW option: it has a
    // reinvestment ISIN as well, and its NAV is an eighth of the other's.
    { code: 119588, name: 'Sundaram Small Cap Fund - Direct Plan - GROWTH', category: small, house: 'Sundaram Mutual Fund', nav: 39.3973, isinGrowth: 'INF903J01NI3', isinDiv: 'INF903J01NJ1', history: { '2025-12-24': 10 } },
    { code: 119589, name: 'Sundaram Small Cap Fund - Direct Plan - GROWTH', category: small, house: 'Sundaram Mutual Fund', nav: 319.6726, isinGrowth: 'INF903J01NK9', history: { '2025-12-24': 290.6115 } },
    // Five schemes with one name. Four hold unclaimed money and have no ISIN at all.
    { code: 139387, name: 'Invesco India Liquid Fund - Direct Plan - Growth', category: liquid, house: 'Invesco Mutual Fund', nav: 1881.4961, isinGrowth: null, history: { '2025-12-24': 100 } },
    { code: 139388, name: 'Invesco India Liquid Fund - Direct Plan - Growth', category: liquid, house: 'Invesco Mutual Fund', nav: 1000, isinGrowth: null, history: { '2025-12-24': 100 } },
    { code: 120537, name: 'Invesco India Liquid Fund - Direct Plan - Growth', category: liquid, house: 'Invesco Mutual Fund', nav: 3970.4674, isinGrowth: 'INF205K01MF9', history: { '2025-12-24': 3720.3091 } },
    { code: 139389, name: 'Invesco India Liquid Fund - Direct Plan - Growth', category: liquid, house: 'Invesco Mutual Fund', nav: 1881.9195, isinGrowth: null, history: { '2025-12-24': 100 } },
    { code: 139390, name: 'Invesco India Liquid Fund - Direct Plan - Growth', category: liquid, house: 'Invesco Mutual Fund', nav: 1000, isinGrowth: null, history: { '2025-12-24': 100 } },
    // The same name from another fund house is another fund (this pair is made up).
    { code: 500001, name: 'Sundaram Small Cap Fund - Direct Plan - GROWTH', category: small, house: 'Another Mutual Fund', nav: 105, history: { '2025-12-24': 100 } },
    // Nothing to tell these two apart, so the older scheme (the lower code) is taken.
    { code: 500003, name: 'Twin Small Cap Fund - Direct Plan - Growth', category: small, nav: 104, history: { '2025-12-24': 100 } },
    { code: 500002, name: 'Twin Small Cap Fund - Direct Plan - Growth', category: small, nav: 103, history: { '2025-12-24': 100 } },
  ]
  const smallCaps = await exploreCategory(category('small'))
  assert.equal(smallCaps.candidates, 3)
  assert.deepEqual(smallCaps.rows.map((r) => r.code), [119589, 500001, 500002])
  near(smallCaps.rows[0].returns.r1y, 319.6726 / 290.6115 - 1, 'Sundaram Small Cap')

  const liquids = await exploreCategory(category('liquid'))
  assert.equal(liquids.candidates, 1)
  assert.deepEqual(liquids.rows.map((r) => r.code), [120537])
  assert.deepEqual(lookedUp(), [119589, 120537, 500001, 500002], 'the look-alikes were never looked up')
})

test('the list is the best five by one-year return, and says how many funds it was picked from', async () => {
  funds = [
    mid(1, 'Alpha', { nav: 110 }),
    mid(2, 'Beta', { nav: 150 }),
    mid(3, 'Gamma', { nav: 90 }),
    mid(4, 'Delta', { nav: 130 }),
    mid(5, 'Epsilon', { nav: 140 }),
    mid(6, 'Zeta', { nav: 120 }),
    // Level with Delta: the name decides, so the order does not change between loads.
    mid(7, 'Cobalt', { nav: 130 }),
  ]
  const res = await exploreCategory(category('mid'))
  assert.deepEqual(res.rows.map((r) => r.code), [2, 5, 7, 4, 6])
  assert.equal(res.candidates, 7)
  assert.equal(res.ranked, 7)
  assert.deepEqual((await exploreCategory(category('mid'), 2)).rows.map((r) => r.code), [2, 5])
  assert.deepEqual((await exploreCategory(category('mid'), 50)).rows.map((r) => r.code), [2, 5, 7, 4, 6, 1, 3])
})

test('a fund younger than a year is counted but not ranked', async () => {
  funds = [
    mid(1, 'Alpha', { nav: 120 }),
    // Launched in March 2026: it has no NAV from a year back.
    mid(2, 'Newcomer', { nav: 500, history: {} }),
    // Its first NAV came two days after the day a year back. That is not a year.
    mid(3, 'Almost', { nav: 300, history: { '2025-12-26': 100, '2025-12-29': 101 } }),
  ]
  const res = await exploreCategory(category('mid'))
  assert.equal(res.candidates, 3)
  assert.equal(res.ranked, 1)
  assert.equal(res.failed, 0)
  assert.deepEqual(res.rows.map((r) => r.code), [1])
})

test('each fund is measured over the year up to its own latest NAV', async () => {
  const history = { '2025-12-22': 90, '2025-12-23': 95, '2025-12-24': 100 }
  funds = [
    mid(1, 'Alpha', { nav: 120, history }),
    // Publishes two days late, as funds that invest abroad do.
    mid(2, 'Beta', { nav: 120, date: '2026-12-22', history }),
  ]
  const res = await exploreCategory(category('mid'))
  assert.equal(res.asOf, '2026-12-24')
  assert.deepEqual(res.rows.map((r) => [r.code, r.returns.latestDate]), [
    [2, '2026-12-22'],
    [1, '2026-12-24'],
  ])
  near(res.rows[0].returns.r1y, 120 / 90 - 1, 'the fund that is two days behind')
  near(res.rows[1].returns.r1y, 0.2, 'the fund that is up to date')
  assert.deepEqual(lookups().sort(), [
    'https://api.mfapi.in/mf/1?startDate=2025-12-14&endDate=2026-01-14',
    'https://api.mfapi.in/mf/2?startDate=2025-12-12&endDate=2026-01-12',
  ])
})

test('a year-ago NAV may be a few days early, but not weeks', async () => {
  // The API is told to send everything it has, so it is the app that has to choose.
  ignoreRange = true
  funds = [
    // No NAV on the day itself: the one from five days before stands in.
    mid(1, 'Alpha', { nav: 110, history: { '2025-12-19': 100, '2025-12-26': 104 } }),
    // Ten days before is the furthest a NAV may be.
    mid(2, 'Beta', { nav: 120, history: { '2025-12-14': 100 } }),
    // Eleven days before would be a different period called by this one's name.
    mid(3, 'Gamma', { nav: 400, history: { '2025-12-13': 100 } }),
    // Published nothing for months around then.
    mid(4, 'Delta', { nav: 900, history: { '2025-09-01': 100, '2026-03-02': 800 } }),
  ]
  const res = await exploreCategory(category('mid'))
  assert.deepEqual(res.rows.map((r) => r.code), [2, 1])
  near(res.rows[0].returns.r1y, 0.2)
  near(res.rows[1].returns.r1y, 0.1)
  assert.equal(res.candidates, 4)
  assert.equal(res.ranked, 2)
})

test('a reply wider than the days asked for is neither used nor kept', async () => {
  ignoreRange = true
  funds = [mid(1, 'Alpha', { nav: 150, history: { '2025-11-01': 50, '2025-12-20': 100, '2026-02-01': 140 } })]
  const res = await exploreCategory(category('mid'))
  near(res.rows[0].returns.r1y, 0.5)
  // Kept as the stretch that was asked for, holding only the NAV that falls inside it.
  assert.deepEqual(JSON.parse(localStorage.getItem(PAST_KEY) ?? 'null'), { '1': { f: '2025-12-14', t: '2026-01-14', n: [6, 100] } })
})

test('the feed can lag the calendar, and one mistyped date does not make every fund look dead', async () => {
  funds = [
    mid(1, 'Alpha', { nav: 120 }),
    mid(2, 'Beta', { nav: 110 }),
    // One scheme with next year typed in by mistake.
    mid(3, 'Typo', { nav: 999, date: '2027-12-24', history: { '2026-12-24': 1 } }),
  ]
  const res = await exploreCategory(category('mid'))
  assert.equal(res.asOf, '2026-12-24', 'the date most of the feed carries, not the newest one in it')
  assert.deepEqual(res.rows.map((r) => r.code), [1, 2])
  assert.equal(res.candidates, 2, 'the mistyped scheme is not screened either')
})

test('a lookup that fails once is asked again and the fund is ranked', async () => {
  let failures = 1
  fault = (url) => (RANGE.test(url) && url.includes('/mf/2?') && failures-- > 0 ? json({ error: 'bad gateway' }, 502) : undefined)
  funds = [mid(1, 'Alpha', { nav: 120 }), mid(2, 'Beta', { nav: 130 })]
  const res = await exploreCategory(category('mid'))
  assert.deepEqual(res.rows.map((r) => r.code), [2, 1])
  assert.equal(res.failed, 0)
  assert.deepEqual(lookedUp(), [1, 2, 2])
})

test('a fund that cannot be checked is counted, and only it is asked for next time', async () => {
  let down = true
  fault = (url) => (down && url.includes('/mf/3?') ? json({ error: 'bad gateway' }, 502) : undefined)
  // One in five unchecked is the most a screen may be missing.
  funds = [mid(1, 'Alpha', { nav: 110 }), mid(2, 'Beta', { nav: 120 }), mid(3, 'Gamma', { nav: 190 }), mid(4, 'Delta', { nav: 130 }), mid(5, 'Epsilon', { nav: 140 })]
  const progress: [number, number][] = []
  const first = await exploreCategory(category('mid'), 5, false, (checked, total) => progress.push([checked, total]))
  assert.deepEqual([first.candidates, first.ranked, first.failed], [5, 4, 1])
  assert.deepEqual(first.rows.map((r) => r.code), [5, 4, 2, 1])
  assert.deepEqual(lookedUp(), [1, 2, 3, 3, 4, 5], 'the failing lookup was tried twice')
  assert.deepEqual(progress, [[0, 5], [1, 5], [2, 5], [3, 5], [4, 5], [5, 5]], 'progress counts every fund, checked or not')

  down = false
  calls = []
  const second = await exploreCategory(category('mid'))
  assert.deepEqual(lookups(), ['https://api.mfapi.in/mf/3?startDate=2025-12-14&endDate=2026-01-14'])
  assert.equal(downloads(), 0, 'the fund list is kept for an hour')
  assert.deepEqual([second.candidates, second.ranked, second.failed], [5, 5, 0])
  assert.deepEqual(second.rows.map((r) => r.code), [3, 5, 4, 2, 1])
})

test('with more than a fifth of the funds unchecked there is no list at all', async () => {
  fault = (url) => (url.includes('/mf/3?') ? json({ error: 'bad gateway' }, 502) : undefined)
  funds = [mid(1, 'Alpha', { nav: 110 }), mid(2, 'Beta', { nav: 120 }), mid(3, 'Gamma', { nav: 190 }), mid(4, 'Delta', { nav: 130 })]
  await assert.rejects(exploreCategory(category('mid')), (e: unknown) => e instanceof NetError && /Could not load enough fund history/.test(e.message))
})

test('a fund list that cannot be read is an error, not an empty screen', async () => {
  funds = [mid(1, 'Alpha', { nav: 120 })]
  for (const body of [{}, [], [{ schemeCode: 1 }], 'maintenance', null]) {
    fault = (url) => (url === LATEST ? json(body) : undefined)
    await assert.rejects(exploreCategory(category('mid')), (e: unknown) => e instanceof NetError && /could not be read/.test(e.message), JSON.stringify(body))
  }
  fault = (url) => (url === LATEST ? new Response('<html>502 Bad Gateway</html>', { status: 200 }) : undefined)
  await assert.rejects(exploreCategory(category('mid')), (e: unknown) => e instanceof NetError && /could not be read/.test(e.message))
  // Nothing bad was kept: once the list is back, the screen works.
  fault = () => undefined
  assert.equal((await exploreCategory(category('mid'))).ranked, 1)
})

test('the fund list is downloaded once for every screen, and again when a refresh is forced', async () => {
  funds = [mid(1, 'Alpha', { nav: 120 }), { code: 2, name: 'Alpha Large Cap Fund - Direct Plan - Growth', category: 'Equity Scheme - Large Cap Fund', nav: 115, history: { '2025-12-24': 100 } }]
  await exploreCategory(category('mid'))
  await exploreCategory(category('large'))
  assert.equal(downloads(), 1)
  assert.equal(lookups().length, 2)

  // The fund's NAV moved on the same day's feed: a forced refresh has to show it.
  funds[0].nav = 126
  const again = await exploreCategory(category('mid'), 5, true)
  assert.equal(downloads(), 2)
  assert.equal(lookups().length, 2, 'the year-ago NAVs are still good and are not asked for again')
  near(again.rows[0].returns.r1y, 0.26)
})

test('the next day, the same screen needs no lookups at all', async () => {
  funds = [
    mid(1, 'Alpha', { nav: 120, history: { '2025-12-24': 100, '2025-12-25': 96, '2025-12-26': 99 } }),
    // Its only NAV from back then is ten days before the first day's date: just close enough.
    mid(2, 'Beta', { nav: 150, history: { '2025-12-14': 100 } }),
  ]
  const first = await exploreCategory(category('mid'))
  assert.deepEqual(first.rows.map((r) => r.code), [2, 1])
  near(first.rows[1].returns.r1y, 0.2)
  assert.equal(lookups().length, 2)

  relaunch()
  calls = []
  feedDate = '2026-12-25'
  const nextDay = await exploreCategory(category('mid'))
  assert.equal(downloads(), 1)
  assert.deepEqual(lookups(), [], 'the year-ago NAVs for the new day were already on the device')
  // A day on, Beta's old NAV is eleven days before the date, and that is too far.
  assert.deepEqual(nextDay.rows.map((r) => r.code), [1])
  assert.deepEqual([nextDay.candidates, nextDay.ranked, nextDay.failed], [2, 1, 0])
  assert.equal(nextDay.rows[0].returns.latestDate, '2026-12-25')
  near(nextDay.rows[0].returns.r1y, 120 / 96 - 1)

  // Three weeks on the stretches have run out, and one lookup per fund starts the next.
  relaunch()
  calls = []
  feedDate = '2027-01-16'
  funds[0].history = { '2026-01-15': 80, '2026-01-16': 75 }
  const later = await exploreCategory(category('mid'))
  assert.deepEqual(lookups().sort(), [
    'https://api.mfapi.in/mf/1?startDate=2026-01-06&endDate=2026-02-06',
    'https://api.mfapi.in/mf/2?startDate=2026-01-06&endDate=2026-02-06',
  ])
  near(later.rows[0].returns.r1y, 120 / 75 - 1)
})

test('past NAVs kept on the device are used when sound and ignored when damaged', async () => {
  const screen = async (stored: string) => {
    clearMfCaches()
    localStorage.setItem(PAST_KEY, stored)
    calls = []
    funds = [mid(1, 'Alpha', { nav: 120 })]
    const res = await exploreCategory(category('mid'))
    return { r1y: res.rows[0]?.returns.r1y, lookups: lookups().length }
  }
  // A sound entry is trusted: no lookup, and its NAV of 60 is what the fund is measured from.
  const sound = await screen('{"1":{"f":"2025-12-14","t":"2026-01-14","n":[10,60]}}')
  near(sound.r1y, 1, 'from the device')
  assert.equal(sound.lookups, 0)

  const damaged = [
    'not json',
    '[]',
    '"text"',
    '{"1":null}',
    '{"1":[10,60]}',
    '{"x":{"f":"2025-12-14","t":"2026-01-14","n":[10,60]}}',
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":"10,60"}}',
    // A day without its NAV.
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":[10]}}',
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":[10,-60]}}',
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":[10,null]}}',
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":["10",60]}}',
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":[10.5,60]}}',
    // A day outside the stretch, and days out of order.
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":[40,60]}}',
    '{"1":{"f":"2025-12-14","t":"2026-01-14","n":[10,60,10,61]}}',
    // A stretch that ends before it starts, and dates written another way.
    '{"1":{"f":"2026-01-14","t":"2025-12-14","n":[]}}',
    '{"1":{"f":"14-12-2025","t":"14-01-2026","n":[10,60]}}',
  ]
  for (const stored of damaged) {
    const got = await screen(stored)
    near(got.r1y, 0.2, stored)
    assert.equal(got.lookups, 1, stored)
    assert.deepEqual(JSON.parse(localStorage.getItem(PAST_KEY) ?? 'null'), { '1': { f: '2025-12-14', t: '2026-01-14', n: [10, 100] } }, `what replaced ${stored}`)
  }
})

test('past NAVs that can no longer be of use are dropped from the device', async () => {
  localStorage.setItem(
    PAST_KEY,
    JSON.stringify({
      // Looked up months ago for a fund that has since left: it will never be wanted again.
      '77': { f: '2025-08-01', t: '2025-09-01', n: [3, 10] },
      // Looked up five weeks ago: a fund that publishes late could still need it.
      '78': { f: '2025-11-10', t: '2025-12-11', n: [3, 10] },
    }),
  )
  funds = [mid(1, 'Alpha', { nav: 120 })]
  await exploreCategory(category('mid'))
  assert.deepEqual(Object.keys(JSON.parse(localStorage.getItem(PAST_KEY) ?? '{}') as object).sort(), ['1', '78'])
})

test('saved screens are kept for a week, are due again after a day, and are checked before use', () => {
  const HOUR = 3600 * 1000
  const now = Date.now()
  const screen = (fetchedAt: number): ExploreResult => ({
    rows: [{ code: 1, name: 'Alpha Mid Cap Fund - Direct Plan - Growth', category: MID, fundHouse: 'Test Mutual Fund', returns: { latest: 120, latestDate: '2026-12-24', r1y: 0.2 } }],
    candidates: 3,
    ranked: 1,
    failed: 0,
    asOf: '2026-12-24',
    fetchedAt,
  })
  localStorage.setItem('munora-mf-explore-v1', '{"mid":[]}')
  saveExploreCache({ fresh: screen(now - HOUR), due: screen(now - 25 * HOUR), old: screen(now - 8 * 24 * HOUR) })
  assert.equal(localStorage.getItem('munora-mf-explore-v1'), null, 'the cache in the old format is removed')

  const loaded = loadExploreCache()
  assert.deepEqual(Object.keys(loaded).sort(), ['due', 'fresh'])
  assert.deepEqual(loaded.fresh, screen(now - HOUR))
  assert.equal(exploreStale(loaded.fresh), false)
  assert.equal(exploreStale(loaded.due), true)
  assert.equal(EXPLORE_TTL_MS, 24 * HOUR)

  // Anything that is not a screen is left out, and the rest is still returned.
  localStorage.setItem(
    'munora-mf-explore-v2',
    JSON.stringify({
      ok: screen(now),
      rowsMissing: { ...screen(now), rows: 'none' },
      badRow: { ...screen(now), rows: [{ code: 'x', name: 'Alpha' }] },
      noReturns: { ...screen(now), rows: [{ code: 1, name: 'Alpha', fundHouse: 'Test Mutual Fund', returns: { latest: '120' } }] },
      noCounts: { rows: [], asOf: '2026-12-24', fetchedAt: now },
      oldShape: [{ code: 1, name: 'Alpha' }],
      text: 'hello',
      nothing: null,
    }),
  )
  assert.deepEqual(Object.keys(loadExploreCache()), ['ok'])
  for (const junk of ['not json', '[]', '"text"', 'null', '42']) {
    localStorage.setItem('munora-mf-explore-v2', junk)
    assert.deepEqual(loadExploreCache(), {}, junk)
  }
})

test('a NAV date is current, a few days behind, or so old that the fund has stopped', () => {
  assert.equal(navFreshness('2026-12-24', '2026-12-24', '2026-12-31'), 'current')
  assert.equal(navFreshness('2026-12-22', '2026-12-24', '2026-12-31'), 'behind')
  assert.equal(navFreshness('2026-12-14', '2026-12-24', '2026-12-31'), 'behind', 'ten days behind the list is still alive')
  assert.equal(navFreshness('2026-12-13', '2026-12-24', '2026-12-31'), 'stopped')
  assert.equal(navFreshness('2022-11-24', '2026-12-24', '2026-12-31'), 'stopped')
  assert.equal(navFreshness('', '2026-12-24', '2026-12-31'), 'stopped')
  // When every fund on a list stopped long ago, being level with the newest is not enough.
  assert.equal(navFreshness('2026-12-01', '2026-12-01', '2026-12-31'), 'current', 'thirty days old')
  assert.equal(navFreshness('2026-11-30', '2026-11-30', '2026-12-31'), 'stopped', 'thirty-one days old')
})

const scheme = (navs: [date: string, nav: number][]): MfScheme => ({
  meta: { fund_house: 'Test Mutual Fund', scheme_type: 'Open Ended Schemes', scheme_category: MID, scheme_code: 1, scheme_name: 'Alpha Mid Cap Fund - Direct Plan - Growth' },
  navs: navs.map(([date, nav]) => ({ date, nav })),
})

test('returns are simple under a year and yearly growth rates beyond it', () => {
  // 10% a year for five years: 100, then 121 after two, 146.41 after four, 161.051 after five.
  const r = computeReturns(
    scheme([
      ['2021-12-24', 100],
      ['2023-12-22', 121],
      ['2025-12-24', 146.41],
      ['2026-06-24', 155],
      ['2026-11-24', 160],
      ['2026-12-24', 161.051],
    ]),
  )
  assert.equal(r.latest, 161.051)
  assert.equal(r.latestDate, '2026-12-24')
  near(r.r1m, 161.051 / 160 - 1, '1 month')
  near(r.r6m, 161.051 / 155 - 1, '6 months')
  near(r.r1y, 0.1, '1 year')
  // The NAV two days before the date three years back stands in for it.
  near(r.r3y, 0.1, '3 years')
  near(r.r5y, 0.1, '5 years')
})

test('a return is left out when there is no NAV close to where its period starts', () => {
  // Nothing was published between November 2025 and now, so the old NAV is not "a year ago".
  const gap = computeReturns(scheme([['2021-01-04', 40], ['2021-12-20', 60], ['2025-11-20', 100], ['2026-12-24', 120]]))
  assert.equal(gap.r1m, undefined)
  assert.equal(gap.r6m, undefined)
  assert.equal(gap.r1y, undefined)
  assert.equal(gap.r3y, undefined)
  // Five years back there is a NAV four days before the date, and that one counts.
  near(gap.r5y, Math.pow(2, 1 / 5) - 1, '5 years')

  // A fund launched in March has a month behind it, but not six and not twelve.
  const young = computeReturns(scheme([['2026-03-02', 100], ['2026-11-23', 125], ['2026-12-24', 130]]))
  near(young.r1m, 0.04, '1 month')
  assert.equal(young.r6m, undefined)
  assert.equal(young.r1y, undefined)

  assert.deepEqual(computeReturns(scheme([])), { latest: 0, latestDate: '' })
})

test('a month back from the end of a month is the end of the month before', () => {
  assert.equal(shiftMonths('2026-03-31', -1), '2026-02-28')
  assert.equal(shiftMonths('2024-03-31', -1), '2024-02-29')
  assert.equal(shiftMonths('2024-02-29', -12), '2023-02-28')
  assert.equal(shiftMonths('2026-12-24', -12), '2025-12-24')
  assert.equal(shiftMonths('2026-01-15', -1), '2025-12-15')
  assert.equal(shiftMonths('2026-11-30', 3), '2027-02-28')
  assert.equal(shiftMonths('2026-12-31', -60), '2021-12-31')
  // So a fund whose latest NAV is on 31 March is measured from the last day of February.
  near(computeReturns(scheme([['2026-02-27', 100], ['2026-03-31', 103]])).r1m, 0.03)
})

test('the Direct plan with the Growth option is told apart by its name', () => {
  // All of these are scheme names from api.mfapi.in/mf/latest on 2026-12-31.
  const growth = [
    'Franklin India Mid Cap Fund - Direct Plan - Growth',
    'Canara Robeco Flexi Cap Fund - Direct Plan - GROWTH OPTION',
    'Kotak Money Market Fund - Direct Plan - (Growth)',
    'L&T Mid Cap Fund-Direct Plan-Growth',
    'IDBI Midcap Fund Growth Direct',
    'Baroda Mid-cap Fund- Plan B (Direct) - Growth Option',
    'Franklin India Liquid Fund - Direct Plan - Super Institutional Growth',
    // "Growth" and "Dividend Yield" in the fund's own name are not its option.
    'Nippon India Growth Mid Cap Fund - Direct Plan - Growth Option',
    'Franklin India Dividend Yield Fund - Direct Plan - Growth',
    'UTI - Dividend Yield Fund - Direct Plan - Growth',
    // The main fund, which says how many side pockets it has had.
    'Nippon India Aggressive Hybrid Fund (Existing Number of Segregated Portfolios - 2) - Direct Plan - Growth Option',
  ]
  const other = [
    'Nippon India Growth Mid Cap Fund - Regular Plan - Growth Option',
    'Nippon India Growth Mid Cap Fund - Direct Plan - IDCW Option',
    'Nippon India Growth Mid Cap Fund - Direct Plan - Bonus Option',
    'Taurus Large Cap Fund - Direct Plan - Income Distribution cum Capital Withdrawal',
    'Tata Multi Asset Allocation Fund - Direct Plan - Dividend Reinvestment Option',
    'Canara Robeco Large Cap Fund - Direct Plan - IDCW (Payout/Reinvestment)',
    'Sundaram Multi Cap Fund (Formerly Known as Principal Multi Cap Growth Fund) - Direct Plan - IDCW (Income Distribution CUM Capital Withdrawal)',
    'HSBC Aggressive Hybrid Active FOF (erstwhile HSBC Managed Solutions India - Growth fund) - Direct Plan - IDCW',
    'Canara Robeco Liquid Fund - Direct Plan - Unclaimed Redemption and Dividend Plan-Growth Option',
    'JM Liquid Fund - Direct Plan - Unclaimed Brokerage I.E.F - Growth Plan',
    // A side pocket holding one defaulted bond.
    'Nippon India Equity Savings Fund - Segregated Portfolio 1 - Direct Plan - Growth Plan - Growth Option',
    'HDFC Gold ETF',
  ]
  for (const name of growth) assert.equal(isDirectGrowth(name), true, name)
  for (const name of other) assert.equal(isDirectGrowth(name), false, name)
})

// Keep this test last: it makes the gate close, and the tests above expect it open.
test('when the API itself is refusing, the screen says so and stops asking', async () => {
  let refusing = true
  fault = (url) => (refusing && RANGE.test(url) ? json({ error: 'Too many requests' }, 429) : undefined)
  funds = [mid(1, 'Alpha', { nav: 110 }), mid(2, 'Beta', { nav: 120 }), mid(3, 'Gamma', { nav: 130 })]
  await assert.rejects(exploreCategory(category('mid')), (e: unknown) => e instanceof NetError && e.status === 429 && /limiting requests/.test(e.message))
  const sent = lookups().length
  assert.ok(sent >= 8 && sent <= 12, `${sent} lookups were sent before giving up`)
  // While the gate is closed nothing more goes out, and the answer is the same.
  await assert.rejects(exploreCategory(category('mid')), (e: unknown) => e instanceof NetError && /limiting requests/.test(e.message))
  assert.equal(lookups().length, sent)

  // It opens again by itself, and then the screen loads.
  refusing = false
  await sleep(MF_GATE.closedMs + 30)
  const res = await exploreCategory(category('mid'))
  assert.deepEqual([res.candidates, res.ranked, res.failed], [3, 3, 0])
  assert.deepEqual(res.rows.map((r) => r.code), [3, 2, 1])
})
