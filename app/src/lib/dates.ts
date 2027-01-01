// Month-granular date math. Store dates are YYYY-MM-DD strings; month keys are YYYY-MM.

export interface DateRange {
  start: string // inclusive YYYY-MM-DD
  end: string // inclusive YYYY-MM-DD
}

export type PresetId =
  | 'this_month'
  | 'last_month'
  | 'last_3'
  | 'last_6'
  | 'ytd'
  | 'last_12'
  | 'all'
  | 'custom'

export const PRESETS: { id: PresetId; label: string }[] = [
  { id: 'this_month', label: 'This month' },
  { id: 'last_month', label: 'Last month' },
  { id: 'last_3', label: 'Last 3 months' },
  { id: 'last_6', label: 'Last 6 months' },
  { id: 'ytd', label: 'Year to date' },
  { id: 'last_12', label: 'Last 12 months' },
  { id: 'all', label: 'All time' },
  { id: 'custom', label: 'Custom' },
]

const pad = (n: number) => String(n).padStart(2, '0')

/**
 * The LOCAL calendar date of an instant, as YYYY-MM-DD. `toISOString().slice(0, 10)`
 * gives the UTC date instead, which is yesterday for the first hours of the day east
 * of Greenwich and tomorrow in the evening west of it.
 */
export function localISODate(d: Date): string {
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function todayISO(): string {
  return localISODate(new Date())
}

export const monthKey = (dateISO: string) => dateISO.slice(0, 7)

/** True for a real calendar date written YYYY-MM-DD with a four-digit year from 1900. */
export function isValidISODate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (y < 1900 || mo < 1 || mo > 12 || d < 1) return false
  return d <= new Date(y, mo, 0).getDate()
}

export const isValidMonth = (s: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(s) && Number(s.slice(0, 4)) >= 1900

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number)
  const total = y * 12 + (m - 1) + n
  const ny = Math.floor(total / 12)
  const nm = (((total % 12) + 12) % 12) + 1
  return `${String(ny).padStart(4, '0')}-${pad(nm)}`
}

export function monthDiff(a: string, b: string): number {
  const [ay, am] = a.split('-').map(Number)
  const [by, bm] = b.split('-').map(Number)
  return by * 12 + bm - (ay * 12 + am)
}

export const monthStartISO = (month: string) => `${month}-01`

export function monthEndISO(month: string): string {
  const [y, m] = month.split('-').map(Number)
  const last = new Date(y, m, 0).getDate() // day 0 of next month = last day of this
  return `${month}-${pad(last)}`
}

export function eachMonth(from: string, to: string): string[] {
  const out: string[] = []
  let cur = from
  while (cur <= to) {
    out.push(cur)
    cur = addMonths(cur, 1)
  }
  return out
}

export function rangeMonths(range: DateRange): string[] {
  return eachMonth(monthKey(range.start), monthKey(range.end))
}

export interface DataWindow {
  range: DateRange
  /** Length of the window in months. */
  months: number
}

/**
 * The part of `range` made of whole months that have ended and are not before the
 * first record (`dataStart`). "Average per month" and "per year" figures divide by
 * this, so a month still in progress and months with no data at all cannot drag the
 * figure down. Null when no whole month qualifies.
 */
export function completeMonths(range: DateRange, dataStart: string | undefined, today: string = todayISO()): DataWindow | null {
  if (!dataStart) return null
  const from = dataStart > range.start ? dataStart : range.start
  const first = monthKey(from)
  const lastEnded = addMonths(monthKey(today), -1)
  // A range that stops part-way through its final month does not complete that month.
  const rangeLast = range.end >= monthEndISO(monthKey(range.end)) ? monthKey(range.end) : addMonths(monthKey(range.end), -1)
  const last = rangeLast < lastEnded ? rangeLast : lastEnded
  if (first > last) return null
  return { range: { start: monthStartISO(first), end: monthEndISO(last) }, months: monthDiff(first, last) + 1 }
}

/**
 * The window an annual figure should be measured over: up to twelve whole months
 * ending last month. With less than one whole month of data it falls back to the
 * month in progress, weighted by the days elapsed, so a new user still gets an
 * estimate rather than a figure twelve times too small.
 */
export function trailingYear(dataStart: string | undefined, today: string = todayISO()): DataWindow | null {
  if (!dataStart) return null
  const thisMonth = monthKey(today)
  const year: DateRange = { start: monthStartISO(addMonths(thisMonth, -12)), end: monthEndISO(addMonths(thisMonth, -1)) }
  const whole = completeMonths(year, dataStart, today)
  if (whole) return whole
  const start = dataStart > monthStartISO(thisMonth) ? dataStart : monthStartISO(thisMonth)
  if (start > today) return null
  const days = Number(today.slice(8, 10)) - Number(start.slice(8, 10)) + 1
  return { range: { start, end: today }, months: days / Number(monthEndISO(thisMonth).slice(8, 10)) }
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function monthLabel(month: string, withYear = true): string {
  const [y, m] = month.split('-').map(Number)
  return withYear ? `${MONTHS_SHORT[m - 1]} ${y}` : MONTHS_SHORT[m - 1]
}

export function rangeLabel(range: DateRange): string {
  const a = monthKey(range.start)
  const b = monthKey(range.end)
  if (a === b) return monthLabel(a)
  const [ay] = a.split('-')
  const [by] = b.split('-')
  if (ay === by) return `${monthLabel(a, false)} - ${monthLabel(b)}`
  return `${monthLabel(a)} - ${monthLabel(b)}`
}

/** Resolve a preset to a concrete range. `minDate` bounds "All time". */
export function presetRange(preset: PresetId, minDate?: string): DateRange {
  const today = todayISO()
  const thisMonth = monthKey(today)
  switch (preset) {
    case 'this_month':
      return { start: monthStartISO(thisMonth), end: monthEndISO(thisMonth) }
    case 'last_month': {
      const m = addMonths(thisMonth, -1)
      return { start: monthStartISO(m), end: monthEndISO(m) }
    }
    case 'last_3':
      return { start: monthStartISO(addMonths(thisMonth, -2)), end: monthEndISO(thisMonth) }
    case 'last_6':
      return { start: monthStartISO(addMonths(thisMonth, -5)), end: monthEndISO(thisMonth) }
    case 'ytd':
      return { start: `${thisMonth.slice(0, 4)}-01-01`, end: monthEndISO(thisMonth) }
    case 'last_12':
      return { start: monthStartISO(addMonths(thisMonth, -11)), end: monthEndISO(thisMonth) }
    case 'all':
      // With nothing recorded yet there is no history to show: start at this year.
      return { start: minDate ?? `${thisMonth.slice(0, 4)}-01-01`, end: monthEndISO(thisMonth) }
    case 'custom':
      return { start: monthStartISO(addMonths(thisMonth, -11)), end: monthEndISO(thisMonth) }
  }
}

/** Shift a month-granular range backward/forward by its own length. */
export function shiftRange(range: DateRange, dir: -1 | 1): DateRange {
  const a = monthKey(range.start)
  const b = monthKey(range.end)
  const len = monthDiff(a, b) + 1
  const na = addMonths(a, dir * len)
  const nb = addMonths(b, dir * len)
  return { start: monthStartISO(na), end: monthEndISO(nb) }
}

/**
 * Keep a range usable: it may not run past the current month, and it may not be
 * inverted. Clamping only the end left "next period" on a current range with a start
 * after its end, which every page then read as an empty period.
 */
export function normalizeRange(range: DateRange, today: string = todayISO()): DateRange {
  const lastDay = monthEndISO(monthKey(today))
  const end = range.end > lastDay ? lastDay : range.end
  const start = range.start > end ? monthStartISO(monthKey(end)) : range.start
  return start === range.start && end === range.end ? range : { start, end }
}

/** False when stepping forward would land entirely in the future. */
export function canShiftForward(range: DateRange, today: string = todayISO()): boolean {
  return shiftRange(range, 1).start <= monthEndISO(monthKey(today))
}
