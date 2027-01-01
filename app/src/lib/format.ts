// All money/date formatting goes through here.
// Base currency is set once from settings; per-account currencies use fmtMoneyIn.

import { getRegion } from './terms'

let currencyCode = 'USD'
let locale: string | undefined = 'en-US'

/** Sensible locale per currency so symbols/grouping look native ("$" not "US$", ₹ lakh grouping). */
function localeFor(code: string): string {
  switch (code) {
    case 'INR':
      return 'en-IN'
    case 'EUR':
      return 'de-DE'
    case 'GBP':
      return 'en-GB'
    case 'JPY':
      return 'ja-JP'
    default:
      return 'en-US'
  }
}

// ---- formatter cache ----
const formatters = new Map<string, Intl.NumberFormat>()

/**
 * How many decimals a currency really has: 2 for dollars, 0 for yen or won. Asking
 * for "2 decimals" means "to the smallest unit", so yen never shows ".00".
 */
function nativeDigits(code: string): number {
  try {
    return Math.min(2, new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2)
  } catch {
    return 2
  }
}

function formatter(code: string, loc: string | undefined, min: number, max: number): Intl.NumberFormat {
  const key = `${code}|${loc ?? ''}|${min}|${max}`
  let f = formatters.get(key)
  if (!f) {
    try {
      f = new Intl.NumberFormat(loc, { style: 'currency', currency: code, minimumFractionDigits: min, maximumFractionDigits: max })
    } catch {
      // An unknown currency code in a hand-edited file must not take the page down.
      f = new Intl.NumberFormat(loc, { minimumFractionDigits: min, maximumFractionDigits: max })
    }
    formatters.set(key, f)
  }
  return f
}

/** Zero for anything that would print as zero, so "-$0.00" never appears. */
function settle(n: number, digits: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.abs(n) < 0.5 / 10 ** digits ? 0 : n
}

function formatIn(code: string, loc: string | undefined, n: number, decimals: 0 | 2): string {
  const digits = decimals === 0 ? 0 : nativeDigits(code)
  return formatter(code, loc, digits, digits).format(settle(n, digits))
}

export function setCurrency(code: string, loc?: string) {
  currencyCode = code || 'USD'
  locale = loc ?? localeFor(currencyCode)
}

/** "$75,063.32" (base currency) · negatives "-$125.91" */
export function fmtMoney(n: number, decimals: 0 | 2 = 2): string {
  return formatIn(currencyCode, locale, n, decimals)
}

/** "+$120,175.51" / "-$125.91" (base currency). An amount that rounds to zero carries no sign. */
export function fmtMoneySigned(n: number, decimals: 0 | 2 = 2): string {
  const digits = decimals === 0 ? 0 : nativeDigits(currencyCode)
  const v = settle(n, digits)
  const s = fmtMoney(Math.abs(v), decimals)
  return v === 0 ? s : (v > 0 ? '+' : '-') + s
}

/**
 * Optional display conversion. When the user turns on "show everything in my base
 * currency", the store installs a converter here. Routing it through this one hook
 * means every existing `fmtMoneyIn` call site honours the setting, rather than each
 * view needing to remember to convert.
 */
let displayConversion: ((code: string, n: number) => number | null) | null = null

export function setDisplayConversion(fn: ((code: string, n: number) => number | null) | null) {
  displayConversion = fn
}

/** Apply the display conversion, if one is installed and it knows a rate. */
function toDisplay(code: string | undefined, n: number): { code: string; n: number } {
  const c = code || currencyCode
  if (c !== currencyCode && displayConversion) {
    const converted = displayConversion(c, n)
    if (converted !== null) return { code: currencyCode, n: converted }
  }
  return { code: c, n }
}

/** Format in a SPECIFIC currency (an account's own currency), e.g. "₹12,50,000.00". */
export function fmtMoneyIn(code: string | undefined, n: number, decimals: 0 | 2 = 2): string {
  const d = toDisplay(code, n)
  return d.code === currencyCode ? fmtMoney(d.n, decimals) : formatIn(d.code, localeFor(d.code), d.n, decimals)
}

/**
 * A unit price. Like fmtMoneyIn, but prices below 1 keep enough decimals to mean
 * something: a coin worth $0.00001234 must not print as "$0.00".
 */
export function fmtPriceIn(code: string | undefined, n: number): string {
  const d = toDisplay(code, n)
  const native = nativeDigits(d.code)
  const a = Math.abs(d.n)
  const max = a === 0 || a >= 1 ? native : a >= 0.01 ? 4 : 8
  const loc = d.code === currencyCode ? locale : localeFor(d.code)
  return formatter(d.code, loc, Math.min(native, max), max).format(Number.isFinite(d.n) ? d.n : 0)
}

/** A plain number with grouping: quantities, index levels. */
/**
 * A stored fraction as the text of a percentage field: 0.07 becomes "7". Multiplying by
 * a hundred alone gives 7.000000000000001, which is what the field would then show.
 */
export function percentInput(fraction: number, decimals = 4): string {
  return String(Number((fraction * 100).toFixed(decimals)))
}

/** `minDecimals` pads with zeros, so a column of figures lines up on the decimal point. */
export function fmtNum(n: number, maxDecimals = 2, minDecimals = 0): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: Math.min(minDecimals, maxDecimals), maximumFractionDigits: maxDecimals }).format(Number.isFinite(n) ? n : 0)
}

// Each tier: the value it starts at and its suffix, largest first.
const TIERS_INDIAN: [number, string][] = [
  [1_00_00_000, 'Cr'],
  [1_00_000, 'L'],
  [1_000, 'k'],
]
const TIERS: [number, string][] = [
  [1_000_000_000_000, 'T'],
  [1_000_000_000, 'B'],
  [1_000_000, 'M'],
  [1_000, 'k'],
]

/** Compact for axes: "$660k", "$1.4M", or "₹1.2L" / "₹3.4Cr" for INR in the India region. */
export function fmtCompact(n: number): string {
  const sym = currencySymbol()
  const a = Number.isFinite(n) ? Math.abs(n) : 0
  const tiers = currencyCode === 'INR' && getRegion() === 'IN' ? TIERS_INDIAN : TIERS
  const text = compactText(a, tiers)
  return `${n < 0 && text !== '0' ? '-' : ''}${sym}${text}`
}

function compactText(a: number, tiers: [number, string][]): string {
  for (let i = 0; i < tiers.length; i++) {
    const [unit, suffix] = tiers[i]
    if (a < unit) continue
    const scaled = Math.round((a / unit) * 10) / 10
    // 999,950 rounds to 1000.0k, which belongs one tier up as 1M.
    const up = tiers[i - 1]
    if (up && scaled * unit >= up[0]) return `1${up[1]}`
    return `${scaled % 1 === 0 ? scaled.toFixed(0) : scaled.toFixed(1)}${suffix}`
  }
  const rounded = Math.round(a)
  const [smallestUnit, smallestSuffix] = tiers[tiers.length - 1]
  return rounded >= smallestUnit ? `1${smallestSuffix}` : String(rounded)
}

export function currencySymbol(): string {
  const parts = formatter(currencyCode, locale, 0, 0).formatToParts(1)
  return parts.find((p) => p.type === 'currency')?.value ?? '$'
}

/** "12.3%". Whole percentages drop the decimals when `trim` is set: "4%", but "3.5%". */
export function fmtPct(share: number, decimals = 1, trim = false): string {
  const v = (Number.isFinite(share) ? share : 0) * 100
  const text = v.toFixed(decimals)
  return `${trim ? String(Number(text)) : text}%`
}

/** "Sep 26, 2026" */
export function fmtDay(dateISO: string): string {
  const [y, m, d] = dateISO.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString(locale ?? 'en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

/** "Sep 26" */
export function fmtDayShort(dateISO: string): string {
  const [y, m, d] = dateISO.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString(locale ?? 'en-US', { month: 'short', day: 'numeric' })
}

/** "3:10 PM" */
export function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(locale ?? 'en-US', { hour: 'numeric', minute: '2-digit' })
}

/** "Sep 26, 2026 3:10 PM" in local time. The date and the time come from the same clock. */
export function fmtDateTime(ts: number): string {
  const d = new Date(ts)
  return `${d.toLocaleDateString(locale ?? 'en-US', { month: 'short', day: 'numeric', year: 'numeric' })} ${fmtTime(ts)}`
}

/** "3:10 PM" for a moment today, otherwise "Sep 26, 2026". */
export function fmtWhen(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? fmtTime(ts) : d.toLocaleDateString(locale ?? 'en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}
