// CSV parsing, plus the date and amount readers every import path shares
// (statement text, statement tables, emails and the CSV dialog).

import { isValidISODate, todayISO } from './dates'

// ---------- delimited text ----------

export type Delimiter = ',' | ';' | '\t' | '|'
// Order of preference when two candidates fit a file equally well. The comma is last
// because it also turns up inside amounts ("1,250.00", "12,50").
const DELIMITERS: Delimiter[] = ['\t', ';', '|', ',']

/** How often `d` separates cells on one line, ignoring delimiters inside quoted cells. */
function countDelimiter(line: string, d: string): number {
  let n = 0
  let inQuotes = false
  let cellStart = true
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') i++
        else inQuotes = false
      }
    } else if (c === '"' && cellStart) inQuotes = true
    else if (c === d) {
      n++
      cellStart = true
      continue
    }
    if (c !== ' ') cellStart = false
  }
  return n
}

/** The delimiter that splits the first lines of `text` into the most consistent columns. */
export function sniffDelimiter(text: string): Delimiter {
  const lines = text
    .split(/\r\n|\r|\n/)
    .filter((l) => l.trim() !== '')
    .slice(0, 30)
  let best: Delimiter = ','
  let bestLines = 0
  let bestCount = 0
  for (const d of DELIMITERS) {
    const tally = new Map<number, number>()
    for (const l of lines) {
      const c = countDelimiter(l, d)
      if (c > 0) tally.set(c, (tally.get(c) ?? 0) + 1)
    }
    let count = 0
    let agreeing = 0
    for (const [c, n] of tally) {
      if (n > agreeing || (n === agreeing && c > count)) {
        count = c
        agreeing = n
      }
    }
    if (agreeing > bestLines || (agreeing === bestLines && count > bestCount)) {
      best = d
      bestLines = agreeing
      bestCount = count
    }
  }
  return best
}

function parseOnce(src: string, d: string, literal: Set<number>): { rows: string[][]; openAt: number } {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let closed = false // this cell was quoted and its quote has closed
  let openAt = -1
  const pushCell = () => {
    row.push(cell)
    cell = ''
    closed = false
  }
  const pushRow = () => {
    if (row.length > 1 || (row.length === 1 && row[0].trim() !== '')) rows.push(row)
    row = []
  }
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          inQuotes = false
          closed = true
        }
      } else cell += c
    } else if (c === '"' && !closed && cell.trim() === '' && !literal.has(i)) {
      // A quote only opens a quoted cell at the start of the cell. Anywhere else it is
      // an ordinary character: SUBWAY 6" SUB.
      inQuotes = true
      openAt = i
      cell = ''
    } else if (c === d) pushCell()
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      pushCell()
      pushRow()
    } else cell += c
  }
  pushCell()
  pushRow()
  return { rows, openAt: inQuotes ? openAt : -1 }
}

/**
 * Split delimited text into rows of cells. The delimiter is detected when not given
 * (comma, semicolon, tab or pipe). A quote that is never closed is read as an ordinary
 * character instead of swallowing the rest of the file.
 */
export function parseCsv(text: string, delimiter?: Delimiter): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const d = delimiter ?? sniffDelimiter(src)
  const literal = new Set<number>()
  let res = parseOnce(src, d, literal)
  for (let attempt = 0; res.openAt >= 0 && attempt < 50; attempt++) {
    literal.add(res.openAt)
    res = parseOnce(src, d, literal)
  }
  return res.rows
}

// ---------- dates ----------

export type DateOrder = 'dmy' | 'mdy'
export type DateFormat = 'auto' | 'ymd' | DateOrder

export interface DateHit {
  iso: string
  /** Where the date starts and ends in the text that was read. */
  start: number
  end: number
  /** A numeric day and month that read as a real date either way round. */
  ambiguous?: boolean
  /** The same text read in the other order, when `ambiguous`. */
  alt?: string
  /** No year was written, so one was filled in. */
  yearGuessed?: boolean
}

export interface DateReadOptions {
  /** How to read 05/09/2026 when nothing in the value settles it. Default day first. */
  order?: DateOrder
  /** A date without a year is placed on or before this day. Default today. */
  anchor?: string
  /** Accept dates written without a year (27 Sep, 09/27). Default true. */
  yearless?: boolean
  /** Read "27 Sep 24" as the year 2024 and not as a date followed by "24". Default true. */
  shortYear?: boolean
}

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/** 1 to 12 for a month name, its three-letter form, or any longer abbreviation of it. */
function monthNumber(word: string): number | undefined {
  const w = word.toLowerCase()
  if (w.length < 3) return undefined
  if (w === 'sept') return 9
  const i = MONTH_NAMES.findIndex((m) => m.startsWith(w))
  return i < 0 ? undefined : i + 1
}

const pad = (n: number) => String(n).padStart(2, '0')

function isoOf(y: number, month: number, day: number): string | undefined {
  if (y < 1900 || y > 2100) return undefined
  const iso = `${y}-${pad(month)}-${pad(day)}`
  return isValidISODate(iso) ? iso : undefined
}

/** 26 is 2026. A two-digit year more than ten years ahead of now is in the last century. */
function expandYear(yy: number): number {
  const now = new Date().getFullYear()
  return 2000 + yy > now + 10 ? 1900 + yy : 2000 + yy
}

function shiftDays(iso: string, days: number): string {
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + days))
  return d.toISOString().slice(0, 10)
}

/** The latest year that puts this day and month on or before the anchor (a day of slack for time zones). */
function guessYear(month: number, day: number, anchor: string): string | undefined {
  const limit = shiftDays(anchor, 1)
  const top = +anchor.slice(0, 4)
  for (let y = top + 1; y >= top - 8; y--) {
    const iso = isoOf(y, month, day)
    if (iso && iso <= limit) return iso
  }
  return undefined
}

// A time of day after the date. The zone offset must not run into an amount (-4500.00).
const TIME = /(?:\s*,\s*|\s+|T)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s?[AaPp][Mm]\b)?(?:\s?(?:Z\b|[+-]\d{2}:?\d{2}\b(?![.,]?\d)))?/y
const ISO_DATE = /(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d)/y
const NUMERIC_DATE = /(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/y
const NUMERIC_NO_YEAR = /(\d{1,2})\/(\d{1,2})(?![\d/.,-])(?=\s|$)/y
const DAY_MONTH = /(\d{1,2})(?:st|nd|rd|th)?\s*[-/.]?\s*([A-Za-z]{3,9})\.?(?![A-Za-z])/y
const MONTH_DAY = /([A-Za-z]{3,9})\.?(?:\s*[-/.]\s*|\s+)(\d{1,2})(?:st|nd|rd|th)?(?![\dA-Za-z])/y
// A year after a month-name date. It must not run into an amount, a time or a percentage.
const YEAR_AFTER = /(\s*[-/.,'\u2019]\s*|\s+|)(\d{4}|\d{2})(?![\d.,:/]|\s?%)/y

function at(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i
  return re.exec(s)
}

function readDateAt(s: string, start: number, opts: DateReadOptions): DateHit | null {
  const order = opts.order ?? 'dmy'
  const anchor = opts.anchor ?? todayISO()
  const yearless = opts.yearless !== false
  const withTime = (end: number) => (at(TIME, s, end) ? TIME.lastIndex : end)

  let m = at(ISO_DATE, s, start)
  if (m) {
    const iso = isoOf(+m[1], +m[3], +m[4])
    return iso ? { iso, start, end: withTime(ISO_DATE.lastIndex) } : null
  }

  m = at(NUMERIC_DATE, s, start)
  if (m) {
    const end = withTime(NUMERIC_DATE.lastIndex)
    const a = +m[1]
    const b = +m[3]
    const y = m[4].length === 2 ? expandYear(+m[4]) : +m[4]
    const dayFirst = isoOf(y, b, a)
    const monthFirst = isoOf(y, a, b)
    const first = order === 'mdy' ? monthFirst : dayFirst
    const second = order === 'mdy' ? dayFirst : monthFirst
    if (first && second && first !== second) return { iso: first, start, end, ambiguous: true, alt: second }
    const iso = first ?? second
    return iso ? { iso, start, end } : null
  }

  if (yearless) {
    m = at(NUMERIC_NO_YEAR, s, start)
    if (m) {
      const end = NUMERIC_NO_YEAR.lastIndex
      const a = +m[1]
      const b = +m[2]
      const dayFirst = a <= 31 && b <= 12 ? guessYear(b, a, anchor) : undefined
      const monthFirst = a <= 12 && b <= 31 ? guessYear(a, b, anchor) : undefined
      const first = order === 'mdy' ? monthFirst : dayFirst
      const second = order === 'mdy' ? dayFirst : monthFirst
      if (first && second && first !== second) return { iso: first, start, end, ambiguous: true, alt: second, yearGuessed: true }
      const iso = first ?? second
      return iso ? { iso, start, end, yearGuessed: true } : null
    }
  }

  // 27 Sep 2026, 27-Sep-26, 27th September, then Sep 27, 2026 and September 27
  for (const dayFirst of [true, false]) {
    const re = dayFirst ? DAY_MONTH : MONTH_DAY
    m = at(re, s, start)
    if (!m) continue
    const month = monthNumber(dayFirst ? m[2] : m[1])
    const day = +(dayFirst ? m[1] : m[2])
    if (!month || day < 1 || day > 31) continue
    const baseEnd = re.lastIndex
    const ym = at(YEAR_AFTER, s, baseEnd)
    if (ym) {
      const spaced = /^\s+$/.test(ym[1])
      // "Sep 27 24 HOUR FITNESS": two digits after a bare space are not a year when the
      // month comes first, and only by the caller's choice when the day comes first.
      const accept = ym[2].length === 4 || !spaced || (dayFirst && opts.shortYear !== false)
      const y = ym[2].length === 4 ? +ym[2] : expandYear(+ym[2])
      const iso = accept ? isoOf(y, month, day) : undefined
      if (iso) return { iso, start, end: withTime(YEAR_AFTER.lastIndex) }
    }
    if (!yearless) continue
    const iso = guessYear(month, day, anchor)
    if (iso) return { iso, start, end: withTime(baseEnd), yearGuessed: true }
  }
  return null
}

const WEEKDAY = /^\s*(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i
// 20261201: a date with no separators, as some banks export it (ING in the Netherlands).
// Read only when it is the whole value, so a reference number inside a statement line
// is never taken for a date.
const COMPACT_DATE = /^\s*(\d{4})(\d{2})(\d{2})\s*$/

/**
 * Read a date at the start of `text` (leading spaces and a weekday name are allowed).
 * Anything after the date is left alone.
 */
export function readDate(text: string, opts: DateReadOptions = {}): DateHit | null {
  const compact = COMPACT_DATE.exec(text)
  if (compact) {
    const year = +compact[1]
    const iso = year >= 1990 ? isoOf(year, +compact[2], +compact[3]) : undefined
    if (iso) return { iso, start: text.length - text.trimStart().length, end: text.trimEnd().length }
  }
  const start = WEEKDAY.exec(text)?.[0].length ?? text.length - text.trimStart().length
  return readDateAt(text, start, opts)
}

/** The first date written anywhere in `text`. Dates without a year are skipped unless asked for. */
export function findDate(text: string, opts: DateReadOptions = {}): DateHit | null {
  const o = { ...opts, yearless: opts.yearless === true }
  const starts = /(?<![A-Za-z0-9])[A-Za-z0-9]/g
  let m: RegExpExecArray | null
  while ((m = starts.exec(text))) {
    const hit = readDateAt(text, m.index, o)
    if (hit) return hit
  }
  return null
}

export interface DateOrderGuess {
  order: DateOrder
  /** Some date in the samples can only be read one way (a part above 12). */
  decided: boolean
  /** Numeric dates were present and none of them settled the order. */
  ambiguous: boolean
}

/**
 * Decide once, for a whole file, whether 05/09/2026 means 5 September or May 9: one date
 * with a part above 12 settles it for every row. With no such date the fallback is used.
 */
export function detectDateOrder(samples: Iterable<string>, fallback: DateOrder, anchored = false): DateOrderGuess {
  let dayFirst = 0
  let monthFirst = 0
  let seen = 0
  const count = (a: number, b: number) => {
    if (a < 1 || b < 1 || a > 31 || b > 31 || (a > 12 && b > 12)) return
    seen++
    if (a > 12) dayFirst++
    else if (b > 12) monthFirst++
  }
  // `anchored` counts only a date that opens the sample, which keeps sort codes and
  // reference numbers elsewhere on a statement line out of the vote.
  const full = anchored ? /^\s*(\d{1,2})([-/.])(\d{1,2})\2(?:\d{4}|\d{2})(?![\d/-])/gm : /(?<![\d/.-])(\d{1,2})([-/.])(\d{1,2})\2(?:\d{4}|\d{2})(?![\d/-])/g
  const noYear = /^\s*(\d{1,2})\/(\d{1,2})(?![\d/.,-])(?=\s)/gm
  for (const s of samples) {
    let m: RegExpExecArray | null
    full.lastIndex = 0
    while ((m = full.exec(s))) count(+m[1], +m[3])
    noYear.lastIndex = 0
    while ((m = noYear.exec(s))) count(+m[1], +m[2])
  }
  if (dayFirst > monthFirst) return { order: 'dmy', decided: true, ambiguous: false }
  if (monthFirst > dayFirst) return { order: 'mdy', decided: true, ambiguous: false }
  return { order: fallback, decided: false, ambiguous: seen > 0 }
}

/**
 * Coerce a cell to YYYY-MM-DD, or null when it is not a date. "auto" reads each value on
 * its own and assumes day first; callers that hold the whole column should settle the
 * order with `detectDateOrder` and pass it instead.
 */
export function coerceDate(raw: string, format: DateFormat, anchor?: string): string | null {
  const s = raw.trim()
  if (!s) return null
  return readDate(s, { order: format === 'mdy' ? 'mdy' : 'dmy', anchor })?.iso ?? null
}

// ---------- amounts ----------

export type DecimalMark = '.' | ','

const digitsOnly = (raw: string) => raw.replace(/[^\d.,]/g, '')

/** Whether a file writes amounts as 1,234.56 or 1.234,56, judged from all of its values. */
export function sniffDecimalMark(samples: Iterable<string>): DecimalMark {
  let dot = 0
  let comma = 0
  for (const raw of samples) {
    const s = digitsOnly(raw)
    const lastDot = s.lastIndexOf('.')
    const lastComma = s.lastIndexOf(',')
    if (lastDot >= 0 && lastComma >= 0) {
      if (lastDot > lastComma) dot++
      else comma++
    } else if (/,\d{1,2}$/.test(s)) comma++
    else if (/\.\d{1,2}$/.test(s)) dot++
  }
  return comma > dot ? ',' : '.'
}

/**
 * Read a money cell: currency symbols and codes, thousands separators, a decimal comma,
 * (1,234.56) and 1,234.56- for negatives, and a Dr/Cr marker. `decimal` settles the one
 * shape that is ambiguous on its own, 1,234 against 1.234.
 */
export function coerceAmount(raw: string, decimal?: DecimalMark): number | null {
  let s = raw
    .replace(/[\u2212\u2012\u2013\u2014]/g, '-')
    .replace(/[\u00a0\u2009\u202f]/g, ' ')
    .trim()
  if (!s) return null
  let negative = false
  let marker: 'dr' | 'cr' | undefined
  const mk = /\s*\(?(?<![A-Za-z])(dr|cr|db)\.?\)?$/i.exec(s)
  if (mk) {
    marker = mk[1].toLowerCase() === 'cr' ? 'cr' : 'dr'
    s = s.slice(0, mk.index).trim()
  } else {
    // The same marker written in front of the figure: "Cr 500.00".
    const lead = /^(dr|cr|db)\.?\s*(?=[-+(\d.])/i.exec(s)
    if (lead) {
      marker = lead[1].toLowerCase() === 'cr' ? 'cr' : 'dr'
      s = s.slice(lead[0].length).trim()
    }
  }
  if (/^\(.*\)$/.test(s)) {
    negative = true
    s = s.slice(1, -1).trim()
  }
  // A currency written with the figure: a code (EUR, CHF), a lettered dollar (R$, A$,
  // US$), a short name (kr, zl, Fr.) or a symbol, before or after the number.
  s = s
    .replace(/^[A-Za-z]{1,3}\$\s*/, '')
    .replace(/^[A-Za-z]{2,3}\b\.?\s*/, '')
    .replace(/\s*\b[A-Za-z]{2,3}\.?$/, '')
    .replace(/Rs\.?/gi, '')
    .replace(/[₹$€£¥₩₪₺₽฿₫₱]/g, '')
    .trim()
  if (/^[-+]/.test(s)) {
    if (s[0] === '-') negative = true
    s = s.slice(1).trim()
  } else if (/-$/.test(s)) {
    negative = true
    s = s.slice(0, -1).trim()
  }
  s = s.replace(/[\s']/g, '')
  if (!/^[\d.,]*\d[\d.,]*$/.test(s)) return null

  const lastDot = s.lastIndexOf('.')
  const lastComma = s.lastIndexOf(',')
  let mark: DecimalMark | undefined
  if (lastDot >= 0 && lastComma >= 0) mark = lastDot > lastComma ? '.' : ','
  else if (lastComma >= 0) {
    if (/^\d+,\d{1,2}$/.test(s)) mark = ','
    else if (/^\d{1,3},\d{3}$/.test(s)) mark = decimal === ',' ? ',' : undefined
  } else if (lastDot >= 0) {
    if (s.indexOf('.') !== lastDot) mark = undefined // 1.234.567
    else if (/^\d{1,3}\.\d{3}$/.test(s)) mark = decimal === ',' ? undefined : '.'
    else mark = '.'
  }
  const plain = mark === ',' ? s.replace(/\./g, '').replace(',', '.') : mark === '.' ? s.replace(/,/g, '') : s.replace(/[.,]/g, '')
  const n = Number(plain)
  if (!Number.isFinite(n)) return null
  if (marker) return marker === 'cr' ? Math.abs(n) : -Math.abs(n)
  return negative ? -n : n
}

// ---------- rows by chosen columns ----------

/** The columns chosen for a CSV. With `credit` set, `amount` holds money out and `credit` money in. */
export interface CsvColumns {
  date: number
  merchant: number
  amount: number
  credit?: number
  /** A Dr/Cr style column that says which way each amount went (see `flagSign`). */
  direction?: number
  notes?: number
}

export interface CsvRow {
  date: string | null
  merchant: string
  /** Signed, negative for money out. Null when the cell is not a number. */
  amount: number | null
  notes: string
  /** Has a date, a merchant and an amount other than zero. */
  ok: boolean
}

/**
 * Read data rows by the columns chosen for them. The day and month order and the decimal
 * mark belong to the file, not to a row: the caller settles them once (`detectDateOrder`,
 * `sniffDecimalMark`) so every row is read the same way.
 */
export function readCsvRows(rows: string[][], cols: CsvColumns, opts: { order: DateOrder; decimal?: DecimalMark; flipSign?: boolean }): CsvRow[] {
  return rows.map((r) => {
    const date = coerceDate(r[cols.date] ?? '', opts.order)
    const merchant = (r[cols.merchant] ?? '').trim()
    let amount: number | null
    if (cols.credit !== undefined) {
      const out = coerceAmount(r[cols.amount] ?? '', opts.decimal)
      const into = coerceAmount(r[cols.credit] ?? '', opts.decimal)
      amount = out === null && into === null ? null : Math.abs(into ?? 0) - Math.abs(out ?? 0)
    } else {
      amount = coerceAmount(r[cols.amount] ?? '', opts.decimal)
      // A direction the file states outright outranks the sign as written and the flip
      // switch. A cell that says neither leaves the row to those two.
      const way = cols.direction !== undefined ? flagSign(r[cols.direction] ?? '') : undefined
      if (amount !== null && way !== undefined) amount = way * Math.abs(amount)
      else if (amount !== null && opts.flipSign) amount = -amount
    }
    const notes = cols.notes !== undefined ? (r[cols.notes] ?? '').trim() : ''
    return { date, merchant, amount, notes, ok: !!date && !!merchant && amount !== null && amount !== 0 }
  })
}

// ---------- column roles ----------

/** Which column of a statement table holds what, read from its header row. */
export interface ColumnMap {
  date: number
  /** Description columns, best first. A row uses the first one that is not empty. */
  description: number[]
  amount?: number
  debit?: number
  credit?: number
  balance?: number
  /** A Dr/Cr or Debit/Credit column that gives the direction of an unsigned amount. */
  indicator?: number
  fee?: number
  net?: number
  currency?: number
}

// Header names are matched in the form `headerKey` gives them: lower case and without
// accents. Besides English they cover the usual export headers of German, French,
// Spanish, Italian, Portuguese and Dutch banks. Within a list, the earlier pattern wins.
const DATE_HEADERS = [
  /^date$/,
  /^(transaction|txn|tran|trans) date( time)?$/,
  /^(booking|posting|posted|post) date$/,
  /^completed date$/,
  /^(started|created) date$/,
  /^(value|effective|settlement) date$/,
  // The day a payment was booked, before the day it counted for interest.
  /^(datum|buchungstag|buchungsdatum|buchung|fecha|data|boekdatum|transactiedatum)$/,
  /^(fecha|data|date) (de |da |di |d )?(l )?(operacion|operazione|operation|operacao|movimiento|movimento|transaccion|transacao|contable|contabile|comptable|lancamento)$/,
  /^(wertstellung|valutadatum|rentedatum|(fecha|data|date) (de |da |di )?(valor|valuta|valeur))\b/,
  /\bdate\b/,
  /^(timestamp|datetime|time)$/,
]
const DESCRIPTION_HEADERS = [
  /^(transaction )?description$/,
  /^narration$/,
  /^particulars$/,
  /^transaction (details|remarks|particulars)$/,
  /^details$/,
  /^remarks$/,
  /^merchant( name)?$/,
  /^payee( name)?$/,
  /^name$/,
  /^counter ?party$/,
  // German and Dutch exports name who was paid in a column of its own and keep
  // reference text in another, so the name comes first.
  /^(auftraggeber|empfanger|empfaenger|begunstigter|beguenstigter|zahlungsempfanger|zahlungsempfaenger|zahlungspflichtiger|name zahlungsbeteiligter|naam tegenpartij|tegenpartij|naam)\b/,
  /^(libelle|concepto|descripcion|descrizione|descricao|causale|historico|omschrijving|beschreibung|verwendungszweck|movimiento)\b/,
  /^(buchungstext|umsatztext|vorgang|mededelingen|detalle|dettagli|detail)\b/,
  /^memo$/,
  /^reference$/,
  /^notes?$/,
  /description|narration|particulars|merchant|payee|verwendungszweck|libelle|concepto|descrizione|omschrijving/,
]
const NOT_MONEY = /\b(card|number|no|date|type|id|code|limit|ref|reference|fecha|data|datum)\b|\//
const DEBIT_HEADER = /\b(debit|debits|withdrawal|withdrawals|withdrawn|paid out|money out|outflow|spent|dr|soll|lastschrift|ausgang|ausgaben|cargo|cargos|debe|debito|debitos|retiro|retiros|dare|uscite|addebito|addebiti|saida|saidas)\b/
const CREDIT_HEADER = /\b(credit|credits|deposit|deposits|paid in|money in|inflow|received|cr|haben|gutschrift|eingang|einnahmen|abono|abonos|haber|credito|creditos|deposito|depositos|avere|entrate|accredito|accrediti|entrada|entradas)\b/
const BALANCE_HEADER = /\bbalance\b|^bal$|\brunning bal\b|\bsaldo\b|\bsolde\b|\bkontostand\b/
const INDICATOR_HEADER =
  /^(dr ?\/ ?cr|cr ?\/ ?dr|debit ?\/ ?credit|credit ?\/ ?debit|d ?\/ ?c|c ?\/ ?d|(transaction |txn |tran )?type|details|af ?\/? ?bij|soll ?\/ ?haben|s ?\/ ?h)$/
const FLAG_VALUE = /^(dr|cr|db|d|c|debit|credit|deposit|withdrawal|af|bij|soll|haben|s|h)\.?$/i
const CURRENCY_HEADER = /^(currency|ccy|wahrung|waehrung|devise|divisa|moneda|moeda|valuta|munt|muntsoort)( code)?$/

/** +1 for a credit flag, -1 for a debit flag, undefined for anything else. */
export function flagSign(value: string): 1 | -1 | undefined {
  const v = value.trim().toLowerCase().replace(/\.$/, '')
  if (v === 'cr' || v === 'c' || v === 'credit' || v === 'deposit' || v === 'bij' || v === 'haben' || v === 'h') return 1
  if (v === 'dr' || v === 'db' || v === 'd' || v === 'debit' || v === 'withdrawal' || v === 'af' || v === 'soll' || v === 's') return -1
  return undefined
}

/** True when a column holds Dr/Cr style flags in at least half of its filled cells. */
function isFlagColumn(rows: string[][], col: number): boolean {
  let seen = 0
  let flags = 0
  for (const r of rows) {
    const v = (r[col] ?? '').trim()
    if (!v) continue
    seen++
    if (FLAG_VALUE.test(v)) flags++
  }
  return seen > 0 && flags * 2 >= seen
}
const AMOUNT_HEADERS = [
  /^(transaction |txn |tran )?(amount|amt)\b/,
  /^gross\b/,
  /^(betrag|umsatz|montant|importe|monto|importo|valor|montante|bedrag)\b/,
  /\bamount\b|\bamt\b/,
  /^(value|total|sum)$/,
]

/** A header as it is matched: lower case, accents dropped ("Débit" is "debit"), punctuation as spaces. */
const headerKey = (h: string) =>
  h
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, ' ')
    .trim()

/**
 * Work out which column is the date, the description, the amount (or the debit and
 * credit pair) and the running balance from a header row. Null when the row is not a
 * header we can read, so the caller can fall back to reading the lines as plain text.
 * `rows` are the data rows under the header; a column only counts as a Dr/Cr flag when
 * its cells say so.
 */
export function mapColumns(header: string[], rows: string[][] = []): ColumnMap | null {
  const keys = header.map(headerKey)
  const taken = new Set<number>()
  const first = (tests: RegExp[], ok: (k: string) => boolean = () => true): number | undefined => {
    for (const re of tests) {
      const i = keys.findIndex((k, idx) => !taken.has(idx) && k !== '' && re.test(k) && ok(k))
      if (i >= 0) {
        taken.add(i)
        return i
      }
    }
    return undefined
  }
  const date = first(DATE_HEADERS)
  if (date === undefined) return null

  const money = (k: string) => !NOT_MONEY.test(k)
  const balance = first([BALANCE_HEADER], money)
  const flagAt = keys.findIndex((k, idx) => !taken.has(idx) && INDICATOR_HEADER.test(k) && isFlagColumn(rows, idx))
  const indicator = flagAt >= 0 ? flagAt : undefined
  if (indicator !== undefined) taken.add(indicator)
  const debit = first([DEBIT_HEADER], (k) => money(k) && !CREDIT_HEADER.test(k))
  const credit = first([CREDIT_HEADER], (k) => money(k) && !DEBIT_HEADER.test(k))
  const fee = first([/^(fee|fees|charges|commission)\b/], money)
  const net = first([/^net\b/], money)
  const amount = first(AMOUNT_HEADERS, money)
  if (amount === undefined && debit === undefined && credit === undefined) return null
  const currency = first([CURRENCY_HEADER])

  const description: number[] = []
  for (;;) {
    const i = first(DESCRIPTION_HEADERS)
    if (i === undefined) break
    description.push(i)
  }
  return { date, description, amount, debit, credit, balance, indicator, fee, net, currency }
}

/**
 * The currency a table says it is in: the code its currency column names most often,
 * else a code written in the heading of a money column ("Bedrag (EUR)"). Undefined when
 * it names none of `known`, so a heading like "Amount (net)" is never taken for one.
 */
export function tableCurrency(header: string[], rows: string[][], map: ColumnMap, known: readonly string[]): string | undefined {
  const valid = new Set(known)
  if (map.currency !== undefined) {
    const counts = new Map<string, number>()
    for (const r of rows) {
      const code = (r[map.currency] ?? '').trim().toUpperCase()
      if (valid.has(code)) counts.set(code, (counts.get(code) ?? 0) + 1)
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
    if (top) return top[0]
  }
  for (const i of [map.amount, map.debit, map.credit, map.balance]) {
    if (i === undefined) continue
    for (const word of (header[i] ?? '').toUpperCase().match(/[A-Z]{3}(?![A-Z])/g) ?? []) if (valid.has(word)) return word
  }
  return undefined
}
