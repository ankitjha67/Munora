// Mutual fund data client. AMFI data through the free, keyless mfapi.in API.
// NAVs are in rupees and independent of the app's display currency.

import { NetError, proxiedJson, withTimeout } from './net'

export interface MfSearchResult {
  schemeCode: number
  schemeName: string
}

export interface MfMeta {
  fund_house: string
  scheme_type: string
  scheme_category: string
  scheme_code: number
  scheme_name: string
  isin_growth?: string | null
  isin_div_reinvestment?: string | null
}

export interface MfNavPoint {
  date: string // ISO
  nav: number
}

export interface MfScheme {
  meta: MfMeta
  navs: MfNavPoint[] // ascending by date
}

const BASE = 'https://api.mfapi.in/mf'

/** AMFI publishes NAVs once per business day, treat cached NAV history stale after 6h. */
export const SCHEME_TTL_MS = 6 * 3600 * 1000

// How long the first try of each kind of request may take. The API is usually quick:
// a search or a year-ago lookup answers within two seconds. But it leaves about one
// request in twenty with no reply at all (seen on 2026-12-31 on every route, through
// the page and through the app's own transport, at 4 requests a second and at 20),
// and the same request sent again is nearly always answered at once. So every read
// gives up early and asks once more, with more patience, instead of sitting on a
// dead request and then reporting an error.
const SEARCH_TIMEOUT_MS = 6_000
const SCHEME_TIMEOUT_MS = 8_000
/** The two whole-list downloads: 0.5 MB and 0.8 MB on the wire. */
const BULK_TIMEOUT_MS = 30_000
/** A year-ago lookup is about a kilobyte. */
const LOOKUP_TIMEOUT_MS = 5_000
/** The second try may take this many times as long as the first. */
const RETRY_PATIENCE = 3

const UNREADABLE = 'The fund data service sent a reply that could not be read. Try again in a minute.'
const BUSY = 'The fund data service is limiting requests just now. Try again in a minute.'

// ---------- one gate for every request ----------
// The API answers about ten requests a second from one address, slows down beyond
// that, and then refuses with HTTP 429. Measured on 2026-12-31: 615 requests in ten
// seconds got 104 answers and 511 refusals, while 130 at four a second and 72 at twelve
// a second were all answered, the faster run with growing delays. Everything this
// module sends therefore passes through one gate: a few requests at once after a quiet
// spell, then a steady pace well under the limit, so no page, alone or together with
// another, can get the app refused. A full Explore screen (about 350 lookups) through
// this gate drew no refusal.

/** The gate's pace. An object so tests can run without waiting; nothing else changes it. */
export const MF_GATE = {
  /** Requests started per second once the first few have gone. */
  perSecond: 6,
  /** Requests that may start at once after a quiet spell. */
  burst: 6,
  /** How long every request waits after the API refuses one. */
  refusalPauseMs: 2_000,
  /** How long nothing is sent after the API has refused again and again. */
  closedMs: 60_000,
}
/** Requests in flight at once. */
const GATE_CONCURRENCY = 6
/** How often one request is sent again after a refusal before it gives up. */
const MAX_REFUSALS = 3
/** Refusals in a row, with no answer in between, after which the gate closes for a while. */
const CLOSE_AFTER_REFUSALS = 8
/** A refusal halves the pace, down to a quarter; this many answers in a row restore a step. */
const MAX_SLOWDOWN = 4
const RECOVER_AFTER = 60

interface Waiting {
  start: () => void
  fail: (err: Error) => void
}
const urgentQueue: Waiting[] = []
const backgroundQueue: Waiting[] = []
let gateTokens: number | null = null
let gateActive = 0
let gateSlowdown = 1
let answersInARow = 0
let refusalsInARow = 0
let refillTimer: ReturnType<typeof setTimeout> | null = null
let pauseTimer: ReturnType<typeof setTimeout> | null = null
let closedTimer: ReturnType<typeof setTimeout> | null = null

const isRefusal = (err: unknown): boolean => err instanceof NetError && err.status === 429

function pump() {
  if (gateTokens === null) gateTokens = MF_GATE.burst
  while (!pauseTimer && gateActive < GATE_CONCURRENCY && gateTokens >= 1) {
    // Something a person is waiting for goes before the background lookups.
    const next = urgentQueue.shift() ?? backgroundQueue.shift()
    if (!next) break
    gateTokens -= 1
    gateActive++
    next.start()
  }
  if (!refillTimer && gateTokens < MF_GATE.burst) {
    refillTimer = setTimeout(
      () => {
        refillTimer = null
        gateTokens = Math.min(MF_GATE.burst, (gateTokens ?? 0) + 1)
        pump()
      },
      (1000 * gateSlowdown) / MF_GATE.perSecond,
    )
  }
}

function answered() {
  refusalsInARow = 0
  if (gateSlowdown > 1 && ++answersInARow >= RECOVER_AFTER) {
    gateSlowdown /= 2
    answersInARow = 0
  }
}

/** The API refused a request. Returns false when the gate has had enough and is closed. */
function refused(): boolean {
  if (closedTimer) return false
  answersInARow = 0
  if (++refusalsInARow >= CLOSE_AFTER_REFUSALS) {
    // It keeps refusing: stop asking altogether for a while instead of piling on.
    refusalsInARow = 0
    const waiting = [...urgentQueue.splice(0), ...backgroundQueue.splice(0)]
    closedTimer = setTimeout(() => {
      closedTimer = null
    }, MF_GATE.closedMs)
    // Nothing waits on this timer, so it must not keep a Node process alive.
    ;(closedTimer as { unref?: () => void }).unref?.()
    for (const w of waiting) w.fail(new NetError(BUSY, 429))
    return false
  }
  if (!pauseTimer) {
    // Everyone waits, and the pace drops: the limit is lower than assumed, or shared.
    gateSlowdown = Math.min(MAX_SLOWDOWN, gateSlowdown * 2)
    pauseTimer = setTimeout(() => {
      pauseTimer = null
      pump()
    }, MF_GATE.refusalPauseMs)
  }
  return true
}

/** Run `task` when the gate allows. A refused task waits with everyone else and goes again. */
function gated<T>(task: () => Promise<T>, urgent: boolean): Promise<T> {
  if (closedTimer) return Promise.reject(new NetError(BUSY, 429))
  return new Promise<T>((resolve, reject) => {
    const queue = urgent ? urgentQueue : backgroundQueue
    let refusals = 0
    const entry: Waiting = {
      fail: reject,
      start: () => {
        Promise.resolve()
          .then(task)
          .then(
            (value) => {
              gateActive--
              answered()
              resolve(value)
              pump()
            },
            (err: unknown) => {
              gateActive--
              if (!isRefusal(err)) reject(err)
              else if (!refused() || ++refusals > MAX_REFUSALS) reject(err)
              else queue.unshift(entry)
              pump()
            },
          )
      },
    }
    queue.push(entry)
    pump()
  })
}

/**
 * One try at a JSON document. Always settles, with an error a person can read.
 *
 * Every request goes through the app's own transport (the desktop main process, the
 * dev server, the native HTTP stack on a phone) and never through the page's fetch.
 * mfapi.in cannot be relied on to send a CORS header on any route: on 2026-12-31 the
 * scheme, latest and whole-list routes never carried one, and search and date-range
 * replies carried it on one request and not on the next. A page cannot read a reply
 * without it, and a reply the browser withholds has still been counted against the
 * rate limit, so asking the page first and falling back would spend two requests.
 */
function getOnce(url: string, timeoutMs: number, urgent: boolean): Promise<unknown> {
  return gated(() => withTimeout(proxiedJson<unknown>(url, {}, timeoutMs), timeoutMs + 2_000), urgent).catch((err: unknown) => {
    if (isRefusal(err)) throw new NetError(BUSY, 429)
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

/** An answer that asking again will not change: the API refused, or said there is no such thing. */
const isFinal = (err: unknown): boolean => err instanceof NetError && err.status >= 400 && err.status < 500

/**
 * GET a JSON document, asking a second time when the first try fails in a way that
 * may pass: no reply within `timeoutMs`, a broken connection, a server error, a reply
 * that is not JSON. Not after a refusal, which the gate has already spaced out and
 * sent again, and not after any other plain "no" from the API. `urgent` is for
 * anything a person is waiting on; background work queues behind it. `abandoned`
 * tells it that nobody is waiting for the answer any more.
 */
function getJson(url: string, timeoutMs: number, urgent = true, abandoned?: AbortSignal): Promise<unknown> {
  return getOnce(url, timeoutMs, urgent).catch((err: unknown) => {
    if (isFinal(err)) throw err
    // The search box has moved on to other text. Asking again would spend one of the
    // few requests the API allows on a reply that would be thrown away.
    if (abandoned?.aborted) throw err
    return getOnce(url, timeoutMs * RETRY_PATIENCE, urgent)
  })
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Keep the entries that really are scheme references; the rest of each row is dropped. */
function toResults(raw: unknown): MfSearchResult[] {
  if (!Array.isArray(raw)) throw new NetError(UNREADABLE)
  const out: MfSearchResult[] = []
  for (const row of raw as ({ schemeCode?: unknown; schemeName?: unknown } | null)[]) {
    const schemeCode = Number(row?.schemeCode)
    const schemeName = text(row?.schemeName)
    if (Number.isInteger(schemeCode) && schemeCode > 0 && schemeName) out.push({ schemeCode, schemeName })
  }
  return out
}

/**
 * Schemes whose name matches `q`. Like every read here, `timeoutMs` is how long the
 * first try may take; if it fails in a way that may pass, one more try follows,
 * unless `abandoned` says the text being searched for has changed in the meantime.
 */
export async function searchSchemes(q: string, timeoutMs: number = SEARCH_TIMEOUT_MS, abandoned?: AbortSignal): Promise<MfSearchResult[]> {
  return toResults(await getJson(`${BASE}/search?q=${encodeURIComponent(q.trim())}`, timeoutMs, true, abandoned))
}

/** `searchSchemes` in the shape a search box wants: the text, and the signal that it has changed. */
export const searchFunds = (q: string, abandoned?: AbortSignal): Promise<MfSearchResult[]> => searchSchemes(q, SEARCH_TIMEOUT_MS, abandoned)

// ---------- dates (plain calendar arithmetic, no time zones involved) ----------
const DAY_MS = 86_400_000
const DMY = /^(\d{2})-(\d{2})-(\d{4})$/

/** "27-09-2026" to "2026-09-27"; undefined for anything else. */
function isoFromDmy(d: unknown): string | undefined {
  const m = DMY.exec(text(d))
  return m ? `${m[3]}-${m[2]}-${m[1]}` : undefined
}

function utcDay(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

/** Whole days from one ISO date to another; negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((utcDay(to) - utcDay(from)) / DAY_MS)
}

function addDays(iso: string, days: number): string {
  return new Date(utcDay(iso) + days * DAY_MS).toISOString().slice(0, 10)
}

/** The same day of the month `months` away, clamped to the month's last day. */
export function shiftMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const total = y * 12 + (m - 1) + months
  const ny = Math.floor(total / 12)
  const nm = (total % 12) + 1
  const last = new Date(ny, nm, 0).getDate()
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`
}

// ---------- one scheme ----------
function parseNavs(data: unknown): MfNavPoint[] {
  if (!Array.isArray(data)) throw new NetError(UNREADABLE)
  const navs: MfNavPoint[] = []
  for (const row of data as ({ date?: unknown; nav?: unknown } | null)[]) {
    const date = isoFromDmy(row?.date)
    const nav = Number(row?.nav)
    if (date && Number.isFinite(nav) && nav > 0) navs.push({ date, nav })
  }
  return navs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

function parseScheme(code: number, raw: unknown): MfScheme {
  const body = raw as { meta?: Partial<Record<keyof MfMeta, unknown>> | null; data?: unknown } | null
  const meta = body && typeof body === 'object' ? body.meta : null
  if (!meta || typeof meta !== 'object') throw new NetError(UNREADABLE)
  const name = text(meta.scheme_name)
  // A code the API does not know is answered with HTTP 200 and a blank scheme (code
  // 0, no name, no NAVs). That is "not found", not a fund with nothing to show.
  if (Number(meta.scheme_code) !== code || !name) throw new NetError(`No fund found with scheme code ${code}.`, 404)
  return {
    meta: {
      fund_house: text(meta.fund_house),
      scheme_type: text(meta.scheme_type),
      scheme_category: text(meta.scheme_category),
      scheme_code: code,
      scheme_name: name,
      isin_growth: text(meta.isin_growth) || null,
      isin_div_reinvestment: text(meta.isin_div_reinvestment) || null,
    },
    navs: parseNavs(body?.data),
  }
}

// Only schemes that loaded are remembered. A request still on its way is shared by
// everyone who asks meanwhile, and a failure or a hang is forgotten the moment it ends,
// so the next caller always gets a fresh attempt.
const schemeCache = new Map<number, { scheme: MfScheme; at: number }>()
const schemeInFlight = new Map<number, Promise<MfScheme>>()
/** Bumped by clearMfCaches so work that started before a clear cannot refill it. */
let cacheEpoch = 0

/**
 * A scheme with its full NAV history. Served from memory until it is older than
 * `maxAgeMs` (pass 0 to force a fresh copy). If a forced refresh fails, the copy
 * already in memory is kept for later callers.
 */
export function getScheme(code: number, maxAgeMs: number = SCHEME_TTL_MS, timeoutMs: number = SCHEME_TIMEOUT_MS): Promise<MfScheme> {
  const hit = schemeCache.get(code)
  if (hit && maxAgeMs > 0 && Date.now() - hit.at < maxAgeMs) return Promise.resolve(hit.scheme)
  const pending = schemeInFlight.get(code)
  if (pending) return pending
  const epoch = cacheEpoch
  const p = getJson(`${BASE}/${code}`, timeoutMs)
    .then((raw) => {
      const scheme = parseScheme(code, raw)
      if (epoch === cacheEpoch) schemeCache.set(code, { scheme, at: Date.now() })
      return scheme
    })
    .finally(() => {
      if (schemeInFlight.get(code) === p) schemeInFlight.delete(code)
    })
  schemeInFlight.set(code, p)
  return p
}

// ---------- returns ----------
export interface MfReturns {
  latest: number
  latestDate: string
  r1m?: number
  r6m?: number
  r1y?: number
  r3y?: number
  r5y?: number
}

/**
 * How far before the wanted date a NAV may be and still stand in for it. Covers long
 * holiday weekends; anything older means the fund was not publishing then.
 */
const NAV_GAP_DAYS = 10

/** Latest NAV on or before the target date (binary search). */
function navOnOrBefore(navs: MfNavPoint[], iso: string): MfNavPoint | undefined {
  let lo = 0
  let hi = navs.length - 1
  let best: MfNavPoint | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (navs[mid].date <= iso) {
      best = navs[mid]
      lo = mid + 1
    } else hi = mid - 1
  }
  return best
}

export function computeReturns(s: MfScheme): MfReturns {
  const navs = s.navs
  const last = navs[navs.length - 1]
  const out: MfReturns = { latest: last?.nav ?? 0, latestDate: last?.date ?? '' }
  if (!last) return out
  const calc = (months: number): number | undefined => {
    const target = shiftMonths(last.date, -months)
    if (navs[0].date > target) return undefined // fund too young
    const p = navOnOrBefore(navs, target)
    if (!p || p.nav <= 0) return undefined
    // A NAV from weeks earlier would measure a different period and call it this one.
    if (daysBetween(p.date, target) > NAV_GAP_DAYS) return undefined
    const growth = last.nav / p.nav
    const years = months / 12
    return years >= 1 ? Math.pow(growth, 1 / years) - 1 : growth - 1
  }
  out.r1m = calc(1)
  out.r6m = calc(6)
  out.r1y = calc(12)
  out.r3y = calc(36)
  out.r5y = calc(60)
  return out
}

/** How a fund's latest NAV date compares with the newest one around it. */
export type NavFreshness = 'current' | 'behind' | 'stopped'

/** A fund with no NAV for this long has stopped publishing: merged, matured or wound up. */
const STOPPED_AFTER_DAYS = 30

/**
 * Is a fund's latest NAV as new as the rest of the list (`newest`), a few days behind
 * it (funds that invest abroad publish late), or so old that the fund has stopped?
 * `today` catches the case where every fund on the list has stopped.
 */
export function navFreshness(date: string, newest: string, today: string): NavFreshness {
  if (!date) return 'stopped'
  if (daysBetween(date, newest) > NAV_GAP_DAYS || daysBetween(date, today) > STOPPED_AFTER_DAYS) return 'stopped'
  return date < newest ? 'behind' : 'current'
}

/** Downsample NAV history for charting (~maxPoints evenly spaced + always the last). */
export function sampleNavs(navs: MfNavPoint[], fromISO: string, maxPoints = 320): MfNavPoint[] {
  const window = navs.filter((p) => p.date >= fromISO)
  if (window.length <= maxPoints) return window
  const step = window.length / maxPoints
  const out: MfNavPoint[] = []
  for (let i = 0; i < maxPoints; i++) out.push(window[Math.floor(i * step)])
  if (out[out.length - 1] !== window[window.length - 1]) out.push(window[window.length - 1])
  return out
}

// Words that name an income-paying or special option. "Dividend Yield" is a kind of
// fund, not an option, so it does not count.
const NOT_GROWTH = /\b(idcw|bonus|pay-?out|re-?invest\w*|income distribution|unclaimed|segregated portfolio \d+)\b|\bdividend\b(?!\s+yield)/i

/** A Direct plan with the Growth option, going by the scheme name. */
export function isDirectGrowth(name: string): boolean {
  return /\bdirect\b/i.test(name) && /\bgrowth\b/i.test(name) && !NOT_GROWTH.test(name)
}

// ---------- the fund universe (every scheme's latest NAV, one request) ----------
interface UniverseRow {
  code: number
  name: string
  category: string
  fundHouse: string
  nav: number
  date: string // ISO
  /** Category and name in lower case with single spaces, for matching. */
  categoryKey: string
  nameKey: string
  /** How surely this is the Growth option, going by its ISINs: 2, 1 or 0. */
  growthRank: number
}

interface Universe {
  rows: UniverseRow[]
  /** The feed's own "today": the newest NAV date a meaningful number of schemes report. */
  newest: string
  at: number
}

/**
 * A scheme counts as live when its latest NAV is within this many days of the feed's
 * newest date. Schemes that merged, matured or wound up stop publishing and fall out.
 * Measured against the feed, not the clock, because the feed itself can lag by days.
 */
const LIVE_WINDOW_DAYS = 10
const UNIVERSE_TTL_MS = 3600 * 1000

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

function parseUniverse(raw: unknown): Universe {
  if (!Array.isArray(raw)) throw new NetError(UNREADABLE)
  const all: UniverseRow[] = []
  const perDate = new Map<string, number>()
  for (const row of raw as (Record<string, unknown> | null)[]) {
    const code = Number(row?.schemeCode)
    const name = text(row?.schemeName)
    const date = isoFromDmy(row?.date)
    const nav = Number(row?.nav)
    if (!Number.isInteger(code) || code <= 0 || !name || !date || !Number.isFinite(nav) || nav <= 0) continue
    const category = text(row?.schemeCategory)
    // A Growth option has a growth ISIN and no reinvestment ISIN. An IDCW twin filed
    // under the Growth name has both, and an unclaimed-money plan has neither.
    const growthRank = !text(row?.isinGrowth) ? 0 : text(row?.isinDivReinvestment) ? 1 : 2
    all.push({ code, name, category, fundHouse: text(row?.fundHouse), nav, date, categoryKey: squash(category), nameKey: squash(name), growthRank })
    perDate.set(date, (perDate.get(date) ?? 0) + 1)
  }
  if (all.length === 0) throw new NetError(UNREADABLE)
  // One scheme with a mistyped date must not make every real fund look out of date,
  // so the newest date has to be shared by a meaningful number of schemes.
  const quorum = Math.max(2, Math.ceil(all.length / 1000))
  let newest = ''
  let max = ''
  for (const [date, count] of perDate) {
    if (date > max) max = date
    if (count >= quorum && date > newest) newest = date
  }
  newest = newest || max
  return { rows: all.filter((r) => Math.abs(daysBetween(r.date, newest)) <= LIVE_WINDOW_DAYS), newest, at: Date.now() }
}

let universe: Universe | null = null
let universeInFlight: Promise<Universe> | null = null

/** Every live scheme with its latest NAV. About 0.8 MB on the wire, kept for an hour. */
function getUniverse(maxAgeMs: number = UNIVERSE_TTL_MS, timeoutMs: number = BULK_TIMEOUT_MS): Promise<Universe> {
  if (universe && maxAgeMs > 0 && Date.now() - universe.at < maxAgeMs) return Promise.resolve(universe)
  if (universeInFlight) return universeInFlight
  const epoch = cacheEpoch
  const p = getJson(`${BASE}/latest`, timeoutMs)
    .then((raw) => {
      const next = parseUniverse(raw)
      if (epoch === cacheEpoch) universe = next
      return next
    })
    .finally(() => {
      if (universeInFlight === p) universeInFlight = null
    })
  universeInFlight = p
  return p
}

// ---------- Explore: every live Direct-Growth fund of a category, ranked by 1Y ----------
export interface ExploreCategory {
  key: string
  title: string
  note: string
  /** Does a scheme belong here? Both arguments are lower case with single spaces. */
  match: (category: string, name: string) => boolean
}

// AMFI is part-way through renaming its categories, so live data carries two wordings
// for the same thing ("Equity Scheme - Mid Cap Fund" and "Equity Schemes - Mid Cap
// Fund", "Other Scheme - Index Funds" and "Index Funds - Equity Funds"). Each matcher
// below accepts both.
const endsWith = (suffix: string) => (category: string) => category.endsWith(`- ${suffix}`)
const isIndexFund = (category: string) => /index funds?\b/.test(category) && !/debt|hybrid/.test(category)
const isDomesticFof = (category: string) => /fof domestic|fund of funds scheme \(domestic\)/.test(category)
/**
 * A plain tracker of one of the three broad large-cap indices, not a strategy built on
 * them. Older funds call the Nifty 50 just "Nifty" ("Nifty Index Fund").
 */
const PLAIN_LARGE_INDEX = /(nifty\s*50|nifty\s*100|sensex)(?![\d:])(?!\s*(equal|value|quality|low|momentum|alpha|next|arbitrage|shariah|dividend))|\bnifty index\b/

export const EXPLORE_CATEGORIES: ExploreCategory[] = [
  {
    key: 'index',
    title: 'Index funds',
    note: 'Nifty 50, Nifty 100 and Sensex trackers',
    match: (c, n) => isIndexFund(c) && PLAIN_LARGE_INDEX.test(n) && !/bond|sdl|gilt|g-?sec|elss|tax saver/.test(n),
  },
  { key: 'flexi', title: 'Flexi cap', note: 'Go-anywhere equity', match: endsWith('flexi cap fund') },
  { key: 'large', title: 'Large cap', note: 'Blue-chip equity', match: endsWith('large cap fund') },
  { key: 'mid', title: 'Mid cap', note: 'Higher growth, higher risk', match: endsWith('mid cap fund') },
  { key: 'small', title: 'Small cap', note: 'Aggressive equity', match: endsWith('small cap fund') },
  { key: 'elss', title: 'ELSS (tax saver)', note: '80C-eligible, 3y lock-in', match: (c) => /- elss\b/.test(c) },
  { key: 'hybrid', title: 'Aggressive hybrid', note: 'Equity + debt mix', match: endsWith('aggressive hybrid fund') },
  { key: 'liquid', title: 'Liquid / money market', note: 'Parking cash', match: (c) => /- (liquid|money market) fund$/.test(c) },
  // A fund house can have "asset" in its own name (Mirae Asset), so only the words for
  // a mix rule a fund out, not "asset" by itself.
  { key: 'gold', title: 'Gold funds', note: 'Funds that hold gold ETFs', match: (c, n) => isDomesticFof(c) && /\bgold\b/.test(n) && !/silver|multi\s*-?\s*asset|asset allocat/.test(n) },
]

export interface ExploreRow {
  code: number
  name: string
  category: string
  fundHouse: string
  /** Latest NAV, the date it is for, and the return over the year before that date. */
  returns: MfReturns
}

export interface ExploreResult {
  /** The best funds by 1-year return, best first. */
  rows: ExploreRow[]
  /** Live Direct-Growth funds found in the category. */
  candidates: number
  /** How many of those have a NAV from a year earlier, and so could be ranked. */
  ranked: number
  /** How many could not be checked because their history did not load. */
  failed: number
  /** Newest NAV date in the feed when the screen ran. */
  asOf: string
  fetchedAt: number
}

/**
 * One scheme per name. The feed carries a few schemes under a Growth name that are not
 * the Growth option (an IDCW twin, plans holding unclaimed money), each with its own
 * code and NAV, and they would fill a ranking with the same fund several times.
 */
function oneOfEach(rows: UniverseRow[]): UniverseRow[] {
  const best = new Map<string, UniverseRow>()
  for (const row of rows) {
    const key = `${row.fundHouse}|${row.nameKey}`
    const cur = best.get(key)
    if (!cur || row.growthRank > cur.growthRank || (row.growthRank === cur.growthRank && row.code < cur.code)) best.set(key, row)
  }
  return [...best.values()]
}

// ---------- NAVs from about a year ago ----------
/**
 * The NAVs of one scheme over a stretch of days about a year back. A past NAV never
 * changes, and tomorrow's year-ago date is only one day further on, so each lookup also
 * asks for the three weeks that follow and the answer is kept on the device. The daily
 * refresh then needs no lookups at all until a stretch runs out.
 */
interface PastStretch {
  from: string
  to: string
  /** Oldest first, all dated from..to. */
  navs: MfNavPoint[]
}

const PAST_KEY = 'munora-mf-past-v1'
/** How far past the wanted date a lookup reaches, in days. */
const PAST_AHEAD_DAYS = 21
/** A stretch that ends this long before the newest one can no longer be of use. */
const PAST_KEEP_DAYS = 45
/** New stretches are written to the device in batches of this many. */
const PAST_SAVE_EVERY = 25
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

let pastStretches: Map<number, PastStretch> | null = null
let pastUnsaved = 0
const pastInFlight = new Map<string, Promise<MfNavPoint | undefined>>()

/** Stored as { f, t, n: [day offset, NAV, day offset, NAV, ...] } per scheme code, to stay small. */
function readStretches(): Map<number, PastStretch> {
  const out = new Map<number, PastStretch>()
  const stored = readJson(PAST_KEY)
  if (!isRecord(stored)) return out
  for (const [key, value] of Object.entries(stored)) {
    const code = Number(key)
    if (!Number.isInteger(code) || code <= 0 || !isRecord(value)) continue
    const { f, t, n } = value
    if (typeof f !== 'string' || typeof t !== 'string' || !ISO_DATE.test(f) || !ISO_DATE.test(t) || f > t || !Array.isArray(n) || n.length % 2 !== 0) continue
    const span = daysBetween(f, t)
    const navs: MfNavPoint[] = []
    let sound = true
    for (let i = 0; i < n.length && sound; i += 2) {
      const offset: unknown = n[i]
      const nav: unknown = n[i + 1]
      const last = navs[navs.length - 1]
      if (!isNum(offset) || !Number.isInteger(offset) || offset < 0 || offset > span || !isNum(nav) || nav <= 0) sound = false
      else {
        const date = addDays(f, offset)
        if (last && date <= last.date) sound = false
        else navs.push({ date, nav })
      }
    }
    if (sound) out.set(code, { from: f, to: t, navs })
  }
  return out
}

function stretches(): Map<number, PastStretch> {
  if (!pastStretches) pastStretches = readStretches()
  return pastStretches
}

function saveStretches() {
  if (pastUnsaved === 0 || !pastStretches) return
  pastUnsaved = 0
  let newest = ''
  for (const s of pastStretches.values()) if (s.to > newest) newest = s.to
  const cutoff = newest ? addDays(newest, -PAST_KEEP_DAYS) : ''
  const out: Record<string, { f: string; t: string; n: number[] }> = {}
  for (const [code, s] of pastStretches) {
    if (s.to < cutoff) pastStretches.delete(code)
    else out[code] = { f: s.from, t: s.to, n: s.navs.flatMap((p) => [daysBetween(s.from, p.date), p.nav]) }
  }
  writeJson(PAST_KEY, out)
}

/** The last NAV dated from..iso. */
function lastWithin(navs: MfNavPoint[], from: string, iso: string): MfNavPoint | undefined {
  let best: MfNavPoint | undefined
  for (const p of navs) if (p.date >= from && p.date <= iso) best = p
  return best
}

/** The NAV on `iso`, or the last one in the days just before it. */
function navNear(code: number, iso: string): Promise<MfNavPoint | undefined> {
  const from = addDays(iso, -NAV_GAP_DAYS)
  const have = stretches().get(code)
  if (have && have.from <= from && iso <= have.to) return Promise.resolve(lastWithin(have.navs, from, iso))
  const key = `${code}|${iso}`
  const pending = pastInFlight.get(key)
  if (pending) return pending
  const to = addDays(iso, PAST_AHEAD_DAYS)
  const epoch = cacheEpoch
  const p = getJson(`${BASE}/${code}?startDate=${from}&endDate=${to}`, LOOKUP_TIMEOUT_MS, false)
    .then((raw) => {
      const body = raw as { data?: unknown } | null
      if (!body || typeof body !== 'object') throw new NetError(UNREADABLE)
      // Trust the dates, not the request: a reply wider than the stretch asked for
      // must not slip in a NAV from another time.
      const navs = parseNavs(body.data).filter((point) => point.date >= from && point.date <= to)
      if (epoch === cacheEpoch) {
        stretches().set(code, { from, to, navs })
        if (++pastUnsaved >= PAST_SAVE_EVERY) saveStretches()
      }
      return lastWithin(navs, from, iso)
    })
    .finally(() => {
      if (pastInFlight.get(key) === p) pastInFlight.delete(key)
    })
  pastInFlight.set(key, p)
  return p
}

/**
 * The best funds of a category: every live Direct-Growth fund AMFI files under it,
 * ranked by the return over the year up to each fund's latest NAV. Candidates come
 * from the universe snapshot, so a fund that stopped publishing or sits in another
 * category cannot appear, and a fund younger than a year is counted but not ranked.
 */
export async function exploreCategory(
  cat: ExploreCategory,
  take = 5,
  fresh = false,
  onProgress?: (checked: number, total: number) => void,
): Promise<ExploreResult> {
  const uni = await getUniverse(fresh ? 0 : UNIVERSE_TTL_MS)
  const candidates = oneOfEach(uni.rows.filter((r) => isDirectGrowth(r.name) && cat.match(r.categoryKey, r.nameKey)))
  let checked = 0
  const tick = () => onProgress?.(++checked, candidates.length)
  onProgress?.(0, candidates.length)

  interface Outcome {
    row: UniverseRow
    base?: MfNavPoint
    error?: unknown
  }
  const attempt = (row: UniverseRow): Promise<Outcome> =>
    navNear(row.code, shiftMonths(row.date, -12))
      .then(
        (base): Outcome => ({ row, base }),
        (error: unknown): Outcome => ({ row, error: error ?? new NetError(UNREADABLE) }),
      )
      .finally(tick)
  const outcomes = await Promise.all(candidates.map(attempt))
  saveStretches()

  const errors = outcomes.filter((o) => o.error !== undefined).map((o) => o.error)
  const failed = errors.length
  // With many funds unchecked the top of the list could be wrong, so say it failed,
  // and say so in the API's own words when it was the one refusing.
  if (failed * 5 > candidates.length) {
    throw errors.find(isRefusal) ?? new NetError('Could not load enough fund history to rank this category. Check your connection and try again.')
  }

  const rows: ExploreRow[] = []
  for (const { row, base } of outcomes) {
    if (!base) continue
    rows.push({
      code: row.code,
      name: row.name,
      category: row.category,
      fundHouse: row.fundHouse,
      returns: { latest: row.nav, latestDate: row.date, r1y: row.nav / base.nav - 1 },
    })
  }
  rows.sort((a, b) => (b.returns.r1y ?? 0) - (a.returns.r1y ?? 0) || a.name.localeCompare(b.name))
  return { rows: rows.slice(0, take), candidates: candidates.length, ranked: rows.length, failed, asOf: uni.newest, fetchedAt: Date.now() }
}

// ---------- persistence helpers ----------
function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as unknown) : null
  } catch {
    return null
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* quota: these are caches, losing one only costs a refetch */
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function isReturns(v: unknown): v is MfReturns {
  return isRecord(v) && isNum(v.latest) && typeof v.latestDate === 'string'
}

// ---------- Explore results, kept per category for a day ----------
const EXPLORE_CACHE_KEY = 'munora-mf-explore-v2'
/** The same cache before results carried counts and dates; removed when seen. */
const EXPLORE_CACHE_KEY_OLD = 'munora-mf-explore-v1'
const EXPLORE_ARMED_KEY = 'munora-mf-explore-armed'
/** A screen older than this is run again. */
export const EXPLORE_TTL_MS = 24 * 3600 * 1000
/** A screen is kept this long, so the last one can be shown while a new one loads. */
const EXPLORE_KEEP_MS = 7 * 24 * 3600 * 1000

function isExploreRow(v: unknown): v is ExploreRow {
  return isRecord(v) && isNum(v.code) && typeof v.name === 'string' && typeof v.fundHouse === 'string' && isReturns(v.returns)
}

function isExploreResult(v: unknown): v is ExploreResult {
  return isRecord(v) && Array.isArray(v.rows) && v.rows.every(isExploreRow) && isNum(v.candidates) && isNum(v.ranked) && isNum(v.failed) && typeof v.asOf === 'string' && isNum(v.fetchedAt)
}

/** Category screens kept on this device, by category key. Check each with exploreStale. */
export function loadExploreCache(): Record<string, ExploreResult> {
  const stored = readJson(EXPLORE_CACHE_KEY)
  const out: Record<string, ExploreResult> = {}
  if (!isRecord(stored)) return out
  for (const [key, value] of Object.entries(stored)) {
    if (isExploreResult(value) && Date.now() - value.fetchedAt < EXPLORE_KEEP_MS) out[key] = value
  }
  return out
}

/** True when a screen is more than a day old and should be run again. */
export function exploreStale(result: ExploreResult): boolean {
  return Date.now() - result.fetchedAt >= EXPLORE_TTL_MS
}

export function saveExploreCache(results: Record<string, ExploreResult>) {
  writeJson(EXPLORE_CACHE_KEY, results)
  try {
    localStorage.removeItem(EXPLORE_CACHE_KEY_OLD)
  } catch {
    /* ignore */
  }
}

/** True once Explore has been loaded on this device, so it may refresh itself later. */
export function exploreArmed(): boolean {
  try {
    return localStorage.getItem(EXPLORE_ARMED_KEY) === '1'
  } catch {
    return false
  }
}

export function armExplore() {
  try {
    localStorage.setItem(EXPLORE_ARMED_KEY, '1')
  } catch {
    /* ignore */
  }
}

// ---------- watchlist summary cache (instant paint, then revalidate) ----------
const WATCH_SUM_KEY = 'munora-mf-watch-sum-v1'
export const WATCH_TTL_MS = 6 * 3600 * 1000

export interface WatchSummary {
  code: number
  name: string
  fundHouse: string
  category: string
  returns: MfReturns
  fetchedAt: number
}

function isWatchSummary(v: unknown): v is WatchSummary {
  return isRecord(v) && isNum(v.code) && typeof v.name === 'string' && typeof v.fundHouse === 'string' && typeof v.category === 'string' && isReturns(v.returns) && isNum(v.fetchedAt)
}

export function loadWatchSummaries(): Record<number, WatchSummary> {
  const stored = readJson(WATCH_SUM_KEY)
  const out: Record<number, WatchSummary> = {}
  if (!isRecord(stored)) return out
  for (const value of Object.values(stored)) if (isWatchSummary(value)) out[value.code] = value
  return out
}

export function saveWatchSummary(s: WatchSummary) {
  const all = loadWatchSummaries()
  all[s.code] = s
  writeJson(WATCH_SUM_KEY, all)
}

// ---------- new-listing discovery (diff the full AMFI scheme list) ----------
const KNOWN_KEY = 'munora-mf-known-v1'
const NEW_SCAN_KEY = 'munora-mf-newscan-v1'
export const NEW_SCAN_TTL_MS = 7 * 24 * 3600 * 1000

export interface NewScanResult {
  baseline: boolean
  newSchemes: MfSearchResult[]
  total: number
  prevTotal: number
  scannedAt: number
  /** Highest scheme codes in the universe. AMFI issues codes roughly in order, so
   * these are the most recently listed schemes. Shown when nothing is new since the
   * last scan, so the tab is still useful instead of empty. */
  recent?: MfSearchResult[]
}

/**
 * The full AMFI scheme list: about 38,000 entries, 0.5 MB on the wire and 6 MB
 * unpacked. Only fetched by an explicit or weekly scan.
 */
export async function getAllSchemes(timeoutMs: number = BULK_TIMEOUT_MS): Promise<MfSearchResult[]> {
  const all = toResults(await getJson(BASE, timeoutMs))
  if (all.length === 0) throw new NetError(UNREADABLE)
  return all
}

export function loadLastScan(): NewScanResult | null {
  const v = readJson(NEW_SCAN_KEY)
  if (!isRecord(v) || !isNum(v.scannedAt) || !isNum(v.total)) return null
  try {
    return {
      baseline: v.baseline === true,
      newSchemes: toResults(v.newSchemes ?? []),
      total: v.total,
      prevTotal: isNum(v.prevTotal) ? v.prevTotal : 0,
      scannedAt: v.scannedAt,
      recent: v.recent === undefined ? undefined : toResults(v.recent),
    }
  } catch {
    return null
  }
}

export function newScanStale(): boolean {
  const last = loadLastScan()
  return !last || Date.now() - last.scannedAt > NEW_SCAN_TTL_MS
}

function knownCodes(): number[] | null {
  const stored = readJson(KNOWN_KEY)
  if (!isRecord(stored) || !Array.isArray(stored.codes)) return null
  const codes = stored.codes.filter((c): c is number => Number.isInteger(c))
  return codes.length > 0 ? codes : null
}

async function runScan(): Promise<NewScanResult> {
  const epoch = cacheEpoch
  const all = await getAllSchemes()
  const known = knownCodes()
  const recent = [...all].sort((a, b) => b.schemeCode - a.schemeCode).slice(0, 60)

  let result: NewScanResult
  if (!known) {
    result = { baseline: true, newSchemes: [], total: all.length, prevTotal: 0, scannedAt: Date.now(), recent }
  } else {
    const seen = new Set(known)
    const fresh = all.filter((r) => !seen.has(r.schemeCode))
    result = { baseline: false, newSchemes: fresh.slice(0, 200), total: all.length, prevTotal: known.length, scannedAt: Date.now(), recent }
  }
  // If the caches were cleared while the list was downloading, leave them cleared.
  if (epoch === cacheEpoch) {
    writeJson(KNOWN_KEY, { ts: Date.now(), codes: all.map((r) => r.schemeCode) })
    writeJson(NEW_SCAN_KEY, result)
  }
  return result
}

let scanInFlight: Promise<NewScanResult> | null = null

/**
 * Download the current scheme universe, diff against the saved baseline and
 * return schemes AMFI started tracking since the last scan. First run only
 * records the baseline.
 *
 * A scan that is already running is shared. Two running side by side would each
 * download the list, and the second would compare against the baseline the first had
 * just written, find nothing new, and save that over the real result.
 */
export function scanNewSchemes(): Promise<NewScanResult> {
  if (scanInFlight) return scanInFlight
  const p = runScan().finally(() => {
    if (scanInFlight === p) scanInFlight = null
  })
  scanInFlight = p
  return p
}

/** True while a scan is downloading, so a page opened meanwhile can wait for it. */
export function scanRunning(): boolean {
  return scanInFlight !== null
}

/** Forget everything fetched or saved by this module, including work still in flight. */
export function clearMfCaches() {
  cacheEpoch++
  schemeCache.clear()
  schemeInFlight.clear()
  universe = null
  universeInFlight = null
  // Read again from the device on next use, where the key below has just been removed.
  pastStretches = null
  pastUnsaved = 0
  pastInFlight.clear()
  scanInFlight = null
  try {
    for (const key of [EXPLORE_CACHE_KEY, EXPLORE_CACHE_KEY_OLD, EXPLORE_ARMED_KEY, PAST_KEY, WATCH_SUM_KEY, KNOWN_KEY, NEW_SCAN_KEY]) localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
}

// ---------- INR formatting (independent of app currency) ----------
const inr2 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const fmtInr = (n: number) => inr2.format(n)
export const fmtRet = (r?: number) => (r === undefined ? 'n/a' : `${r >= 0 ? '+' : ''}${(r * 100).toFixed(1)}%`)
