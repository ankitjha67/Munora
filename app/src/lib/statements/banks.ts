// Bank-format detection and the two row extractors: one for statement text (PDF, OCR,
// pasted lines) and one for tables with a header row (CSV, TSV). Both end in the same
// sign logic, most reliable evidence first: a Dr/Cr marker or separate debit and credit
// columns, then the running balance, then a written minus sign, then keywords.

import type { DetectedFormat, ParsedRow, Region } from './types'
import { coerceAmount, detectDateOrder, findDate, flagSign, readDate, sniffDecimalMark } from '../csv'
import type { ColumnMap, DateOrder, DateReadOptions } from '../csv'
import { localISODate, todayISO } from '../dates'
import { newId } from '../ids'

// ---------- format detection ----------

// Word-bounded, so "PURCHASE" is not Chase and "citizen" is not Citi.
// `global` issuers bill in the local currency of each country they operate in.
const BANK_HINTS: { kw: RegExp; bank: string; region: Region; currency?: string; global?: boolean }[] = [
  { kw: /\bhdfc\b/i, bank: 'HDFC Bank', region: 'IN', currency: 'INR' },
  { kw: /\bicici\b/i, bank: 'ICICI Bank', region: 'IN', currency: 'INR' },
  { kw: /\bstate bank of india\b|\bsbi\b/i, bank: 'State Bank of India', region: 'IN', currency: 'INR' },
  { kw: /\baxis bank\b/i, bank: 'Axis Bank', region: 'IN', currency: 'INR' },
  { kw: /\bkotak\b/i, bank: 'Kotak', region: 'IN', currency: 'INR' },
  { kw: /\bchase\b|\bjpmorgan\b/i, bank: 'Chase', region: 'US', currency: 'USD' },
  { kw: /\bbank of america\b|\bbofa\b/i, bank: 'Bank of America', region: 'US', currency: 'USD' },
  { kw: /\bwells fargo\b/i, bank: 'Wells Fargo', region: 'US', currency: 'USD' },
  { kw: /\bamerican express\b|\bamex\b/i, bank: 'American Express', region: 'US', currency: 'USD', global: true },
  { kw: /\bcapital one\b/i, bank: 'Capital One', region: 'US', currency: 'USD' },
  { kw: /\bciti(?:bank)?\b/i, bank: 'Citi', region: 'US', currency: 'USD', global: true },
  { kw: /\bbarclays\b|\bbarclaycard\b/i, bank: 'Barclays', region: 'UK', currency: 'GBP' },
  { kw: /\bhsbc\b/i, bank: 'HSBC', region: 'UK', currency: 'GBP', global: true },
  { kw: /\blloyds\b/i, bank: 'Lloyds', region: 'UK', currency: 'GBP' },
  { kw: /\bmonzo\b/i, bank: 'Monzo', region: 'UK', currency: 'GBP' },
  { kw: /\brevolut\b/i, bank: 'Revolut', region: 'INTL' },
]

const CURRENCY_MARKS: { code: string; region: Region; re: RegExp }[] = [
  { code: 'INR', region: 'IN', re: /₹|\bINR\b|\b[Rr][Ss]\.?\s?\d/g },
  { code: 'GBP', region: 'UK', re: /£|\bGBP\b/g },
  { code: 'EUR', region: 'INTL', re: /€|\bEUR\b/g },
  { code: 'USD', region: 'US', re: /\bUSD\b|\bUS\$/g },
  { code: 'AUD', region: 'INTL', re: /\bAUD\b|(?<![A-Za-z])AU?\$/g },
  { code: 'CAD', region: 'INTL', re: /\bCAD\b|(?<![A-Za-z])CA?\$/g },
  { code: 'NZD', region: 'INTL', re: /\bNZD\b|(?<![A-Za-z])NZ\$/g },
  { code: 'SGD', region: 'INTL', re: /\bSGD\b|(?<![A-Za-z])S\$/g },
  { code: 'HKD', region: 'INTL', re: /\bHKD\b|(?<![A-Za-z])HK\$/g },
  { code: 'BRL', region: 'INTL', re: /\bBRL\b|(?<![A-Za-z])R\$/g },
  { code: 'MXN', region: 'INTL', re: /\bMXN\b|(?<![A-Za-z])MX\$/g },
  { code: 'CHF', region: 'INTL', re: /\bCHF\b/g },
  { code: 'JPY', region: 'INTL', re: /\bJPY\b/g },
  { code: 'CNY', region: 'INTL', re: /\bCNY\b|\bRMB\b/g },
  { code: 'SEK', region: 'INTL', re: /\bSEK\b/g },
  { code: 'NOK', region: 'INTL', re: /\bNOK\b/g },
  { code: 'DKK', region: 'INTL', re: /\bDKK\b/g },
  { code: 'PLN', region: 'INTL', re: /\bPLN\b/g },
  { code: 'ZAR', region: 'INTL', re: /\bZAR\b/g },
  { code: 'AED', region: 'INTL', re: /\bAED\b/g },
  { code: 'SAR', region: 'INTL', re: /\bSAR\b/g },
]
// Currencies written with a bare "$".
const DOLLARS = new Set(['USD', 'AUD', 'CAD', 'NZD', 'SGD', 'HKD', 'MXN', 'TWD', 'ARS', 'CLP', 'COP'])
const REGION_LABEL: Record<Region, string> = { IN: 'India', UK: 'UK', US: 'US', INTL: '' }
const orderFor = (region: Region): DateOrder => (region === 'US' ? 'mdy' : 'dmy')

export interface DetectOptions {
  /** The region chosen in Settings, used when the text gives no clue of its own. */
  region?: Region
  /** Currency of the account being imported into: tells one "$" from another. */
  currency?: string
  /**
   * Where to look for the bank's name. Leave unset for statement text, where every line
   * that is not a transaction is searched. Tables pass the lines above their header, so
   * a payee called "Amex" in a row is never mistaken for the issuer.
   */
  issuerText?: string
}

interface CurrencyGuess {
  code: string
  region: Region
  /** Named outright (a code or an unmistakable symbol), not inferred from a bare "$". */
  named: boolean
}

/** The currency a statement is written in, from the marks it uses most. */
export function sniffCurrency(text: string, accountCurrency?: string): CurrencyGuess | undefined {
  let best: CurrencyGuess | undefined
  let bestCount = 0
  for (const c of CURRENCY_MARKS) {
    const n = text.match(c.re)?.length ?? 0
    if (n > bestCount) {
      best = { code: c.code, region: c.region, named: true }
      bestCount = n
    }
  }
  if (best) return best
  if (!text.includes('$')) return undefined
  // A bare "$" is the user's own dollar when they hold one, and the US dollar otherwise.
  const code = accountCurrency && DOLLARS.has(accountCurrency) ? accountCurrency : 'USD'
  return { code, region: code === 'USD' ? 'US' : 'INTL', named: false }
}

const LINE_BREAK = /\r\n|\r|\n/

/**
 * Work out who issued a statement, its currency, and how its numeric dates are written.
 * The date order is decided once for the whole text: a single date with a part above 12
 * settles it for every row. Without one, the bank, then the currency, then the region in
 * Settings decide, and `dateAmbiguous` is set so the review step can offer to swap.
 */
export function detectFormat(text: string, opts: DetectOptions = {}): DetectedFormat {
  const lines = text.split(LINE_BREAK)
  const issuerText = opts.issuerText ?? lines.filter((l) => !readDate(l)).join('\n')
  let hint: (typeof BANK_HINTS)[number] | undefined
  let hintAt = Infinity
  for (const h of BANK_HINTS) {
    const at = issuerText.search(h.kw)
    if (at >= 0 && at < hintAt) {
      hint = h
      hintAt = at
    }
  }
  const sniffed = sniffCurrency(text, opts.currency)
  // A global issuer (Amex, Citi, HSBC) bills in the local currency: the currency the
  // statement names beats the country its name suggests.
  const local = hint?.global && sniffed?.named && sniffed.code !== hint.currency ? sniffed : undefined
  const region: Region = local?.region ?? hint?.region ?? sniffed?.region ?? opts.region ?? 'INTL'
  const currency = local?.code ?? hint?.currency ?? sniffed?.code
  const bank = hint?.bank ?? (sniffed ? `Unknown (${REGION_LABEL[sniffed.region] || sniffed.code})` : 'Unknown')
  const guess = detectDateOrder(lines, orderFor(region), true)
  return { bank, region, dateOrder: guess.order, dateAmbiguous: guess.ambiguous || undefined, currency }
}

// ---------- money tokens ----------

interface MoneyTok {
  /** Absolute value. */
  value: number
  /** Written with a minus sign or in parentheses. */
  neg: boolean
  drcr?: 'dr' | 'cr'
  index: number
  length: number
}

// An amount needs a decimal part or a thousands comma, so reference numbers are left
// alone. Ungrouped amounts of any size are read whole (1850.00). The Dr/Cr marker must
// be a word of its own, so "45.00 Crate & Barrel" carries no marker.
const MONEY =
  /(?<![A-Za-z0-9.,])(\()?([-\u2212])?(?:(?:[₹$£€]|[Rr][Ss]\.?|INR|USD|GBP|EUR|AUD|CAD)\s?)?([-\u2212])?(\d{1,3}(?:,\d{2,3})*,\d{3}(?:\.\d{1,2})?|\d+\.\d{1,2})(?!\d|[.,]\d|\s?%)(-(?=[\s)]|$))?(\))?(?:\s{0,2}\(?(Dr|Cr|DR|CR|dr|cr)\b\.?\)?)?/g

function moneyTokens(s: string): MoneyTok[] {
  const out: MoneyTok[] = []
  MONEY.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = MONEY.exec(s))) {
    const value = Number(m[4].replace(/,/g, ''))
    if (!Number.isFinite(value)) continue
    out.push({
      value,
      neg: !!m[2] || !!m[3] || !!m[5] || (!!m[1] && !!m[6]),
      drcr: m[7] ? (m[7].toLowerCase() as 'dr' | 'cr') : undefined,
      index: m.index,
      length: m[0].length,
    })
  }
  return out
}

const signed = (t: MoneyTok) => (t.neg || t.drcr === 'dr' ? -t.value : t.value)

// Statements from much of Europe write 1.234,56. Rewritten to 1234.56 before reading.
const COMMA_AMOUNT = /(?<![\d.,])(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}(?![\d.,])/g
const DOT_AMOUNT = /(?<![\d.,])(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2}(?![\d.,])/g

function withDotDecimals(text: string): string {
  const comma = text.match(COMMA_AMOUNT)?.length ?? 0
  if (comma === 0 || comma <= (text.match(DOT_AMOUNT)?.length ?? 0)) return text
  return text.replace(COMMA_AMOUNT, (m) => m.replace(/\./g, '').replace(',', '.'))
}

// ---------- sign evidence ----------

const STRONG_CREDIT = /\b(?:refund(?:ed|s)?|reversal|reversed|cash\s?back|thank you|payment received|credit adjustment|(?:atm|cash|cheque|check|cdm|mobile|remote) deposit)\b/i
const DEBIT_HINT =
  /\b(?:purchase|withdrawal|withdrawn|wdl|debited|debit card|direct debit|standing order|(?:payment|paid|sent|transfer|trf|tfr|zelle) to|to transfer|interest (?:charged?|debit(?:ed)?|on (?:loan|od|overdraft|cash|purchases))|finance charge|late (?:fee|payment)|annual fee|fees?|charges?|emi|(?:neft|imps|rtgs|upi|ach)[ /-]?dr|atm|pos)\b/i
const CREDIT_HINT =
  /\b(?:salary|payroll|dividend|(?<!fixed |recurring |term |security )deposit(?:ed)?|received|credited|interest (?:paid|earned|credit(?:ed)?|received)|(?:credit|savings) interest|int\.?\s?(?:pd|paid)|(?:ach|giro|wire|misc) credit|(?:neft|imps|rtgs|upi|ach)[ /-]?cr|by (?:transfer|cash|clg|neft|imps)|(?:payment|transfer|trf|tfr|zelle|remittance) from|direct dep)\b/i

/**
 * +1 when the description reads as money in, -1 as money out, 0 when it says neither.
 * Words that mean opposite things on a bank statement and a card statement ("payment",
 * "autopay", a bare "interest" or "credit") are left out on purpose.
 */
export function directionHint(description: string): 1 | -1 | 0 {
  if (STRONG_CREDIT.test(description)) return 1
  if (DEBIT_HINT.test(description)) return -1
  if (CREDIT_HINT.test(description)) return 1
  return 0
}

/** The same hint with a weight: a refund or a "thank you" is surer than the rest. */
function hintWeight(description: string): number {
  return STRONG_CREDIT.test(description) ? 2 : directionHint(description)
}

// "Balance brought forward", "Opening balance", "B/F": a balance, not a transaction.
// The second pattern is the same line as other languages print it (Anfangssaldo,
// Solde precedent, Saldo anterior, Saldo iniziale, Vorig saldo).
const BALANCE_LINE_EN =
  /\b(?:opening|closing|previous|starting|ending)\s+balance\b|\bbalance\s+(?:brought|carried)\s+(?:forward|down|over)\b|\bbalance\s+[bc]\/[fd]\b|^\s*[bc]\/[fd]\b|\bbrought\s+forward\b|\bcarried\s+forward\b/i
const BALANCE_LINE_OTHER =
  /\b(?:anfangs|end|schluss|abschluss)saldo\b|\bsaldovortrag\b|\b(?:alter|neuer)\s+(?:konto)?saldo\b|\bsaldo\s+(?:anterior|inicial|final|iniziale|finale|precedente|disponible|contabile)\b|\b(?:ancien|nouveau)\s+solde\b|\bsolde\s+(?:pr[eé]c[eé]dent|initial|final|ant[eé]rieur|nouveau|au\b)|\b(?:vorig|nieuw|begin|eind)\s?saldo\b/i
const BALANCE_LINE = { test: (s: string) => BALANCE_LINE_EN.test(s) || BALANCE_LINE_OTHER.test(s) }

interface Option {
  value: number
  neg: boolean
  drcr?: 'dr' | 'cr'
}

interface Draft {
  date: string
  altDate?: string
  description: string
  raw: string
  /** A balance line: it anchors the running balance and is never imported. */
  balanceOnly?: boolean
  /** Numbers on the row that could be its amount, and the one in use. */
  options: Option[]
  chosen: number
  /** Direction stated outright: a debit or credit column, or a Dr/Cr flag column. */
  strong?: 1 | -1
  /** Direction from which of two side-by-side columns holds the amount. */
  position?: 1 | -1
  /** Running balance after the row, negative when overdrawn. */
  balance?: number
  /** Direction the running balance moved. */
  chained?: 1 | -1
  sign?: 1 | -1
}

const near = (a: number, b: number) => Math.abs(a - b) <= 0.011
const amountOf = (d: Draft) => d.options[d.chosen]
const written = (d: Draft): 1 | -1 => (amountOf(d).neg ? -1 : 1)
function stated(d: Draft): 1 | -1 | undefined {
  if (d.strong) return d.strong
  const marker = amountOf(d).drcr
  return marker ? (marker === 'cr' ? 1 : -1) : undefined
}

// ---------- the running balance ----------

type ListOrder = 'forward' | 'backward'

/** The rows between one printed balance and the next, and the change they add up to. */
interface Run {
  rows: Draft[]
  delta: number
}

// Longest run whose directions are worked out from its total. Past this, two different
// readings of the same rows start to add up to the same figure by chance.
const MAX_RUN = 8

/**
 * Split the rows into runs between printed balances. A statement listed oldest first
 * prints the balance after the last row of a run (many print it once per day); one
 * listed newest first prints it on the first.
 */
function balanceRuns(drafts: Draft[], order: ListOrder): Run[] {
  const runs: Run[] = []
  let anchor: Draft | undefined
  let rows: Draft[] = []
  for (const d of drafts) {
    if (order === 'forward' && !d.balanceOnly) rows.push(d)
    if (d.balance !== undefined) {
      if (anchor && rows.length > 0 && rows.length <= MAX_RUN) {
        runs.push({ rows, delta: order === 'forward' ? d.balance - anchor.balance! : anchor.balance! - d.balance })
      }
      anchor = d
      rows = []
    }
    if (order === 'backward' && !d.balanceOnly) rows.push(d)
  }
  return runs
}

/** Which amount each row of a run moved and which way, when that adds up to the run's change. */
function explain(run: Run): { picks: number[]; signs: (1 | -1)[] } | null {
  const { rows, delta } = run
  if (rows.length === 1) {
    if (Math.abs(delta) < 0.005) return null
    const pick = rows[0].options.findIndex((o) => near(o.value, Math.abs(delta)))
    return pick < 0 ? null : { picks: [pick], signs: [delta > 0 ? 1 : -1] }
  }
  // Several rows share one balance: try each mix of in and out, keeping what the rows
  // state outright. When more than one mix fits, the one with the fewest credits wins.
  const fixed = rows.map(stated)
  let best: (1 | -1)[] | null = null
  let fewestIn = Infinity
  for (let mask = 0; mask < 1 << rows.length; mask++) {
    const signs = rows.map((_, i): 1 | -1 => (mask & (1 << i) ? 1 : -1))
    if (signs.some((sg, i) => fixed[i] !== undefined && fixed[i] !== sg)) continue
    const moneyIn = signs.filter((sg) => sg > 0).length
    if (moneyIn >= fewestIn) continue
    const sum = rows.reduce((acc, d, i) => acc + signs[i] * amountOf(d).value, 0)
    if (near(sum, delta)) {
      best = signs
      fewestIn = moneyIn
    }
  }
  return best ? { picks: rows.map((d) => d.chosen), signs: best } : null
}

const explainedRuns = (drafts: Draft[], order: ListOrder) => balanceRuns(drafts, order).filter((r) => explain(r)).length

/** Oldest first or newest first: whichever way the balances follow the amounts, then the dates. */
function listOrder(drafts: Draft[]): ListOrder {
  const forward = explainedRuns(drafts, 'forward')
  const backward = explainedRuns(drafts, 'backward')
  if (forward !== backward) return forward > backward ? 'forward' : 'backward'
  return drafts.length > 1 && drafts[0].date > drafts[drafts.length - 1].date ? 'backward' : 'forward'
}

/** Give every draft a sign. Returns true when positive amounts were read as money out. */
function resolveSigns(drafts: Draft[]): boolean {
  for (const run of balanceRuns(drafts, listOrder(drafts))) {
    const found = explain(run)
    if (!found) continue
    run.rows.forEach((d, i) => {
      d.chosen = found.picks[i]
      d.chained = found.signs[i]
    })
  }
  const rows = drafts.filter((d) => !d.balanceOnly)

  // A card's running balance is what is owed, so it rises with every purchase. The rows'
  // own markers and wording tell that apart from a bank balance.
  const chained = rows.filter((d) => d.chained !== undefined)
  let agree = 0
  let disagree = 0
  for (const d of chained) {
    const expected = stated(d) ?? directionHint(d.description)
    if (expected === 0) continue
    if (expected === d.chained) agree++
    else disagree++
  }
  const owed = disagree >= 3 && disagree > 2 * agree
  if (owed) for (const d of chained) d.chained = d.chained === 1 ? -1 : 1

  for (const d of rows) d.sign = stated(d) ?? d.chained ?? d.position
  const open = rows.filter((d) => d.sign === undefined)
  if (open.length === 0) return owed

  // No file writes a minus sign: amounts are bare figures, spending unless the wording
  // says money came in.
  if (!rows.some((d) => amountOf(d).neg)) {
    for (const d of open) d.sign = directionHint(d.description) === 1 ? 1 : -1
    return owed
  }

  // The file writes signs, and files disagree on what they mean: bank exports write
  // spending as negative, card exports write charges as positive. Rows whose direction
  // is known some other way weigh in, then the wording. When that leaves it open, the
  // sign most rows carry is spending, because most rows on any statement are.
  let score = 0
  for (const d of rows) {
    const weight = d.sign !== undefined ? 2 * d.sign : hintWeight(d.description)
    if (weight !== 0) score += Math.sign(weight) === written(d) ? Math.abs(weight) : -Math.abs(weight)
  }
  const positive = open.filter((d) => written(d) > 0).length
  const mostlyPositive = positive >= 2 && positive >= 2 * (open.length - positive)
  const asWritten = score > 0 || (score > -2 && !mostlyPositive)
  for (const d of open) d.sign = asWritten ? written(d) : written(d) > 0 ? -1 : 1
  return owed || (!asWritten && positive > 0 && open.length * 2 >= rows.length)
}

function toRows(drafts: Draft[]): ParsedRow[] {
  const rows: ParsedRow[] = []
  for (const d of drafts) {
    if (d.balanceOnly) continue
    const amount = (d.sign ?? -1) * amountOf(d).value
    rows.push({ id: newId('row'), date: d.date, altDate: d.altDate, description: d.description, amount, balanceAfter: d.balance, raw: d.raw })
  }
  return rows
}

export interface Extraction {
  rows: ParsedRow[]
  /** Positive amounts in the file were read as money out, the way card exports write charges. */
  flipped: boolean
}

// ---------- statement text ----------

// Untrusted input: bound how much of one line the patterns ever read.
const MAX_LINE = 2_000
const MONTH_WORD = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])'
const DAY_MONTH_LINE = new RegExp(`^\\d{1,2}(?:st|nd|rd|th)?\\s*[-/.]?\\s*${MONTH_WORD}\\.?\\s+(\\S+)`, 'i')

/**
 * "27 Sep 24": is 24 the year, or the start of "24 HOUR FITNESS" on a statement that
 * prints no years? It is a year only when every such row carries one and they agree.
 */
function shortYearsAreYears(lines: string[]): boolean {
  let total = 0
  let withYear = 0
  const values = new Set<string>()
  for (const line of lines) {
    const next = DAY_MONTH_LINE.exec(line)?.[1]
    if (next === undefined || /^\d{4}\b/.test(next)) continue
    total++
    if (/^\d{2}$/.test(next)) {
      withYear++
      values.add(next)
    }
  }
  return total === 0 || (withYear === total && values.size <= 2)
}

/** The latest date the text writes out in full, as the reference for rows that give no year. */
function latestWrittenDate(lines: string[], order: DateOrder): string | undefined {
  const limit = localISODate(new Date(Date.now() + 62 * 86_400_000))
  let best: string | undefined
  for (const line of lines) {
    let rest = line
    for (let guard = 0; guard < 8; guard++) {
      const hit = findDate(rest, { order })
      if (!hit) break
      if (hit.iso <= limit && (!best || hit.iso > best)) best = hit.iso
      rest = rest.slice(hit.end)
    }
  }
  return best
}

function describe(rest: string, toks: MoneyTok[]): string {
  let desc = rest
  for (const t of [...toks].sort((a, b) => b.index - a.index)) desc = desc.slice(0, t.index) + ' ' + desc.slice(t.index + t.length)
  return (
    desc
      .replace(/\s\(?(?:Dr|Cr|DR|CR)\)?\.?\s*$/, ' ')
      .replace(/[|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s,;:*-]+|[\s,;:-]+$/g, '') || 'Transaction'
  )
}

interface LineRead {
  date: string
  altDate?: string
  yearGuessed: boolean
  toks: MoneyTok[]
  description: string
  raw: string
}

function readLine(line: string, opts: DateReadOptions): LineRead | null {
  if (line.length < 6) return null
  const hit = readDate(line, opts)
  if (!hit) return null
  let rest = line.slice(hit.end)
  // A value or posting date straight after the transaction date is not part of the description.
  const second = readDate(rest, { ...opts, yearless: !!hit.yearGuessed })
  if (second && second.start <= 3) rest = rest.slice(second.end)
  const toks = moneyTokens(rest)
  if (toks.length === 0) return null
  return { date: hit.iso, altDate: hit.alt, yearGuessed: !!hit.yearGuessed, toks, description: describe(rest, toks), raw: line }
}

const DEBIT_WORD = /\b(?:withdrawals?|debits?|paid out|money out|dr)\b/i
const CREDIT_WORD = /\b(?:deposits?|credits?|paid in|money in|cr)\b/i

/** Whether the debit column comes before the credit column, from the table's heading line. */
function debitColumnFirst(lines: string[], opts: DateReadOptions): boolean {
  let fallback: boolean | undefined
  for (const line of lines) {
    const d = line.search(DEBIT_WORD)
    const c = line.search(CREDIT_WORD)
    if (d < 0 || c < 0 || readDate(line, opts)) continue
    if (/\bdate\b/i.test(line)) return d < c
    fallback ??= d < c
  }
  return fallback ?? true
}

/** Read transactions out of statement text, one per line that starts with a date. */
export function extractStatement(text: string, format: DetectedFormat): Extraction {
  const lines = withDotDecimals(text)
    .split(LINE_BREAK)
    .map((l) => l.trim().slice(0, MAX_LINE))
  const opts: DateReadOptions = { order: format.dateOrder, shortYear: shortYearsAreYears(lines), anchor: todayISO() }
  const readAll = () => lines.map((l) => readLine(l, opts)).filter((r): r is LineRead => r !== null)
  let reads = readAll()
  if (reads.some((r) => r.yearGuessed)) {
    const anchor = latestWrittenDate(lines, format.dateOrder)
    if (anchor && anchor !== opts.anchor) {
      opts.anchor = anchor
      reads = readAll()
    }
  }
  const debitFirst = debitColumnFirst(lines, opts)
  const last = (r: LineRead) => r.toks[r.toks.length - 1]
  const isBalanceLine = (r: LineRead) => BALANCE_LINE.test(r.description)

  const build = (balanceColumn: boolean): Draft[] => {
    const drafts: Draft[] = []
    for (const r of reads) {
      // The other reading of a date is only kept while the file as a whole leaves it open.
      const base = { date: r.date, altDate: format.dateAmbiguous ? r.altDate : undefined, description: r.description, raw: r.raw }
      if (isBalanceLine(r)) {
        drafts.push({ ...base, balanceOnly: true, options: [], chosen: 0, balance: signed(last(r)) })
        continue
      }
      const withBalance = balanceColumn && r.toks.length >= 2
      const cands = withBalance ? r.toks.slice(0, -1) : r.toks
      const moved = cands.filter((t) => t.value !== 0)
      if (moved.length === 0) continue
      const marked = moved.findIndex((t) => t.drcr)
      // Debit and credit side by side, one of them zero: which one is filled says which way.
      const position = cands.length === 2 && moved.length === 1 ? ((cands[0] === moved[0]) === debitFirst ? -1 : 1) : undefined
      drafts.push({
        ...base,
        options: moved.map((t) => ({ value: t.value, neg: t.neg, drcr: t.drcr })),
        chosen: marked >= 0 ? marked : moved.length - 1,
        position,
        balance: withBalance ? signed(last(r)) : undefined,
      })
    }
    return drafts
  }

  // Is the last number on a row a running balance? Yes when the balances follow the
  // amounts. No when rows are a zero-filled debit and credit pair, when plenty of rows
  // carry a second number and none of them follow, or when only a few rows carry one
  // (a foreign-currency amount printed next to the billed one).
  const tx = reads.filter((r) => !isBalanceLine(r))
  const multi = tx.filter((r) => r.toks.length >= 2)
  const zeroPairs = multi.filter((r) => r.toks.length === 2 && (r.toks[0].value === 0) !== (r.toks[1].value === 0)).length
  let drafts = build(true)
  const runs = balanceRuns(drafts, listOrder(drafts))
  const hits = runs.filter((r) => explain(r)).length
  let balanceColumn: boolean
  if (multi.length === 0 || zeroPairs * 5 >= multi.length * 3) balanceColumn = false
  else if (hits > 0) balanceColumn = hits * 3 >= runs.length
  else if (runs.length >= 3) balanceColumn = false
  else balanceColumn = multi.length * 2 >= tx.length
  if (!balanceColumn) drafts = build(false)

  const flipped = resolveSigns(drafts)
  return { rows: toRows(drafts), flipped }
}

export function extractRows(text: string, format: DetectedFormat): ParsedRow[] {
  return extractStatement(text, format).rows
}

// ---------- tables ----------

export interface TableExtraction extends Extraction {
  dateOrder: DateOrder
  dateAmbiguous: boolean
  /** The currency the file's own currency column names most often. */
  currency?: string
}

/**
 * Read transactions out of a table whose columns were identified from its header row
 * (see `mapColumns`). Each cell is read for what its column is, so a fee is never taken
 * for the amount and an empty or zero debit cell is never the transaction.
 */
export function extractTableRows(table: string[][], map: ColumnMap, fallbackOrder: DateOrder): TableExtraction {
  const cell = (r: string[], i: number | undefined) => (i === undefined ? '' : (r[i] ?? '').trim())
  const guess = detectDateOrder(table.map((r) => cell(r, map.date)), fallbackOrder, true)
  const moneyCols = [map.amount, map.debit, map.credit, map.balance, map.fee, map.net].filter((i): i is number => i !== undefined)
  const decimal = sniffDecimalMark(table.flatMap((r) => moneyCols.map((i) => cell(r, i))))
  const money = (r: string[], i: number | undefined) => (i === undefined ? null : coerceAmount(cell(r, i), decimal))
  const currencies = new Map<string, number>()

  const drafts: Draft[] = []
  for (const r of table) {
    const hit = readDate(cell(r, map.date), { order: guess.order })
    if (!hit) continue
    const description = (map.description.map((i) => cell(r, i)).find((v) => v !== '') ?? '').replace(/\s+/g, ' ') || 'Transaction'
    const base = { date: hit.iso, altDate: guess.ambiguous ? hit.alt : undefined, description, raw: r.map((c) => c.trim()).filter(Boolean).join('  ') }
    const balance = money(r, map.balance) ?? undefined
    if (BALANCE_LINE.test(description)) {
      if (balance !== undefined) drafts.push({ ...base, balanceOnly: true, options: [], chosen: 0, balance })
      continue
    }
    const debit = Math.abs(money(r, map.debit) ?? 0)
    const credit = Math.abs(money(r, map.credit) ?? 0)
    const amount = money(r, map.amount)
    let option: Option
    let strong: 1 | -1 | undefined
    if (debit !== 0 || credit !== 0) {
      const net = credit - debit
      if (Math.abs(net) < 0.005) continue
      option = { value: Math.abs(net), neg: false }
      strong = net > 0 ? 1 : -1
    } else if (amount !== null && amount !== 0) {
      option = { value: Math.abs(amount), neg: amount < 0 }
      strong = flagSign(cell(r, map.indicator))
    } else continue
    // Gross, fee and net side by side (PayPal): the fee is a movement of its own, listed
    // first so the two together still account for the change in balance.
    const fee = money(r, map.fee)
    const net = money(r, map.net)
    if (amount !== null && fee !== null && net !== null && Math.abs(fee) >= 0.005 && debit === 0 && credit === 0) {
      const feeSign = near(amount + fee, net) ? (fee > 0 ? 1 : -1) : near(amount - fee, net) ? (fee > 0 ? -1 : 1) : undefined
      if (feeSign) drafts.push({ ...base, description: `${description} fee`, options: [{ value: Math.abs(fee), neg: false }], chosen: 0, strong: feeSign })
    }
    drafts.push({ ...base, options: [option], chosen: 0, strong, balance })
    const code = cell(r, map.currency).toUpperCase()
    if (/^[A-Z]{3}$/.test(code)) currencies.set(code, (currencies.get(code) ?? 0) + 1)
  }
  const flipped = resolveSigns(drafts)
  const currency = [...currencies.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  return { rows: toRows(drafts), flipped, dateOrder: guess.order, dateAmbiguous: guess.ambiguous, currency }
}
