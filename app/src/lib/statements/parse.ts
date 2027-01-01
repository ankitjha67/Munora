// The statement-processing graph. Runs the stages in order and records what each
// one did, so the UI can show the pipeline transparently:
//   ingest -> detect -> extract -> normalize -> dedupe -> categorize -> review -> commit

import type { Store, Transaction } from '../types'
import type { CategorizedRow, DetectedFormat, ParsedRow, PipelineState, RawInput, Region, SourceKind, StageResult } from './types'
import { mapColumns, parseCsv, readDate, sniffDelimiter } from '../csv'
import type { ColumnMap, Delimiter } from '../csv'
import { newId } from '../ids'
import { roundMoney } from '../money'
import { detectFormat, extractStatement, extractTableRows } from './banks'
import { categorizeRows } from './categorize'
import { flatKey, GENERIC_MERCHANTS } from './merchantKB'
import { extractImage, extractPdf } from './pdf'

function kindOf(file: File): SourceKind {
  const n = file.name.toLowerCase()
  if (n.endsWith('.pdf')) return 'pdf'
  if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|tiff?)$/.test(n)) return 'image'
  if (n.endsWith('.csv') || n.endsWith('.tsv')) return 'csv'
  // .txt is statement text unless it turns out to hold a table (see readStatement).
  return 'text'
}

async function ingest(file: File | null, pasted: string, onProgress?: (m: string) => void, password?: string): Promise<RawInput> {
  if (!file) return { fileName: 'Pasted text', kind: 'text', text: pasted }
  const kind = kindOf(file)
  if (kind === 'pdf') {
    const { text, ocrUsed } = await extractPdf(file, onProgress, password)
    return { fileName: file.name, kind, text, ocrUsed }
  }
  if (kind === 'image') {
    const { text, ocrUsed } = await extractImage(file, onProgress)
    return { fileName: file.name, kind, text, ocrUsed }
  }
  return { fileName: file.name, kind, text: await file.text() }
}

// ---------- reading rows out of the text ----------

export interface ReadOptions {
  /** The region chosen in Settings, for what the statement leaves open. */
  region?: Region
  /** Currency of the account being imported into. */
  currency?: string
  /** The file's delimiter when its name gives it away (.tsv). */
  delimiter?: Delimiter
}

export interface StatementRead {
  format: DetectedFormat
  rows: ParsedRow[]
  /** Read as a table, each column for what its header says it is. */
  table: boolean
  /** Positive amounts were read as money out, the way card exports write charges. */
  flipped: boolean
}

interface Table {
  map: ColumnMap
  rows: string[][]
  /** The lines above the header row, where an export names the bank and the account. */
  preamble: string
}

const isDateCell = (cell: string) => {
  const hit = readDate(cell)
  return !!hit && cell.slice(hit.end).trim() === ''
}

/**
 * Find a header row we can read and the rows under it. Exports often open with a few
 * lines about the account, so the header is looked for in the first forty rows. Text
 * that is not known to be CSV must look like a table to count: three or more columns.
 */
function findTable(text: string, delimiters: Delimiter[], minColumns: number): Table | null {
  for (const d of delimiters) {
    const cells = parseCsv(text, d)
    for (let i = 0; i < Math.min(cells.length, 40); i++) {
      if (cells[i].length < minColumns) continue
      const body = cells.slice(i + 1)
      const map = mapColumns(cells[i], body)
      if (map && body.some((r) => isDateCell(r[map.date] ?? ''))) {
        return {
          map,
          rows: body,
          preamble: cells
            .slice(0, i)
            .map((r) => r.join(' '))
            .join('\n'),
        }
      }
    }
  }
  return null
}

/**
 * Turn the text of a statement into candidate rows. A table with a header row (CSV,
 * TSV, or the same pasted in) is read column by column. Anything else is read line by
 * line: a .txt statement is never split on the commas inside its amounts.
 */
export function readStatement(text: string, kind: SourceKind, opts: ReadOptions = {}): StatementRead {
  const delimited = kind === 'csv'
  const sniffed = delimited ? (opts.delimiter ?? sniffDelimiter(text)) : undefined
  const table = sniffed ? findTable(text, [sniffed], 2) : kind === 'text' ? findTable(text, ['\t', ';', '|', ','], 3) : null
  if (table) {
    const base = detectFormat(text, { region: opts.region, currency: opts.currency, issuerText: table.preamble })
    const ex = extractTableRows(table.rows, table.map, base.dateOrder)
    if (ex.rows.length > 0) {
      const format: DetectedFormat = { ...base, dateOrder: ex.dateOrder, dateAmbiguous: ex.dateAmbiguous || undefined, currency: ex.currency ?? base.currency }
      return { format, rows: ex.rows, table: true, flipped: ex.flipped }
    }
  }
  // No readable header: lay a delimited file out as lines of cells and read those.
  const lines = delimited
    ? parseCsv(text, sniffed)
        .map((cells) => cells.join('  '))
        .join('\n')
    : text
  const format = detectFormat(lines, { region: opts.region, currency: opts.currency })
  const ex = extractStatement(lines, format)
  return { format, rows: ex.rows, table: false, flipped: ex.flipped }
}

// ---------- duplicates ----------

// A row repeats a held transaction when the signed amount and the date match and it is
// the same payment by its wording: the statement's own description (kept in the
// transaction's notes) or, failing that, the merchant name. Matching is one to one, so
// two coffees on one day against one already held means one is new. Rows of one
// listing (a file, a statement, the alerts of one sender) are never compared with each
// other: a listing names each payment once, and identical lines are separate purchases.
//
// The same purchase can also arrive twice from different sources, an alert on the day
// and the statement a day or two later. That is caught by merchant within a few days,
// but only when the wording differs: an identical line on another day is a repeat
// purchase (a daily fare), not a repost. An email import holds several listings at
// once, so each one is also checked against the rows the earlier ones brought in.
const NEAR_DAYS = 3

export interface DuplicateMatch {
  date: string
  merchant: string
  /** Matched on a nearby day and not the same one. */
  near: boolean
  /** Matched a row from another listing in this import, not a stored transaction. */
  inBatch: boolean
}

interface Held {
  date: string
  /** The merchant as shown to the user. */
  name: string
  day: number
  /**
   * The wording of the statement line: what it was imported as, and the notes (where
   * imports made before `importedAs` existed kept it). The merchant when neither is there.
   */
  wordings: string[]
  merchant: string
  inBatch: boolean
  used: boolean
}

type Dedupable = Pick<CategorizedRow, 'date' | 'amount' | 'description' | 'merchant' | 'origin'>

const amountKey = (n: number) => roundMoney(n).toFixed(2)
const dayNumber = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000
const textKey = (s: string) => flatKey(s) || s.trim().toLowerCase()

/**
 * For each row, what it repeats, if anything: a held transaction, or a row that an
 * earlier listing of the same import brought in. Within one listing every held entry
 * answers for one row at most, so N identical rows against M held ones flags min(N, M).
 */
export function findDuplicates(rows: Dedupable[], existing: Transaction[], opts: { near?: boolean } = {}): (DuplicateMatch | undefined)[] {
  const pool = new Map<string, Held[]>()
  const hold = (amount: number, entry: Held) => {
    const list = pool.get(amountKey(amount))
    if (list) list.push(entry)
    else pool.set(amountKey(amount), [entry])
  }
  for (const tx of existing) {
    const merchant = textKey(tx.merchant)
    const wordings = [tx.importedAs, tx.notes].flatMap((s) => (s?.trim() ? [textKey(s)] : []))
    hold(tx.amount, { date: tx.date, name: tx.merchant, day: dayNumber(tx.date), wordings: wordings.length > 0 ? wordings : [merchant], merchant, inBatch: false, used: false })
  }
  const keys = rows.map((r) => ({ day: dayNumber(r.date), raw: textKey(r.description), merchant: textKey(r.merchant) }))
  const out: (DuplicateMatch | undefined)[] = rows.map(() => undefined)

  // Listings in the order they first appear. A file is a single listing.
  const listings = new Map<string, number[]>()
  rows.forEach((r, i) => {
    const members = listings.get(r.origin ?? '')
    if (members) members.push(i)
    else listings.set(r.origin ?? '', [i])
  })

  for (const members of listings.values()) {
    // Every listing is weighed against the whole pool, whatever the one before it claimed.
    for (const list of pool.values()) for (const h of list) h.used = false
    const candidates = (i: number) => pool.get(amountKey(rows[i].amount))
    const claim = (i: number, h: Held, near: boolean) => {
      h.used = true
      out[i] = { date: h.date, merchant: h.name, near, inBatch: h.inBatch }
    }

    // Strongest evidence first, so a weaker match never takes the entry a better one needs.
    for (const i of members) {
      const k = keys[i]
      const h = candidates(i)?.find((x) => !x.used && x.day === k.day && (x.wordings.includes(k.raw) || x.merchant === k.raw))
      if (h) claim(i, h, false)
    }
    for (const i of members) {
      const k = keys[i]
      if (out[i] || GENERIC_MERCHANTS.has(k.merchant)) continue
      const h = candidates(i)?.find((x) => !x.used && x.day === k.day && x.merchant === k.merchant)
      if (h) claim(i, h, false)
    }
    if (opts.near !== false) {
      for (const i of members) {
        const k = keys[i]
        if (out[i] || GENERIC_MERCHANTS.has(k.merchant)) continue
        let best: Held | undefined
        for (const x of candidates(i) ?? []) {
          const gap = Math.abs(x.day - k.day)
          // The same wording on another day is another payment, not this one seen twice.
          if (x.used || gap === 0 || gap > NEAR_DAYS || x.merchant !== k.merchant || x.wordings.includes(k.raw)) continue
          if (!best || gap < Math.abs(best.day - k.day)) best = x
        }
        if (best) claim(i, best, true)
      }
    }

    // What this listing adds can be repeated by a later one.
    if (listings.size > 1) {
      for (const i of members) {
        if (!out[i]) hold(rows[i].amount, { date: rows[i].date, name: rows[i].merchant, day: keys[i].day, wordings: [keys[i].raw], merchant: keys[i].merchant, inBatch: true, used: false })
      }
    }
  }
  return out
}

const inAccount = (store: Store, accountId?: string) => (accountId ? store.transactions.filter((t) => t.accountId === accountId) : store.transactions)
function describeMatch(m: DuplicateMatch): string {
  const where = m.inBatch ? ', also in this import' : ''
  return m.near ? `Looks like ${m.merchant} on ${m.date}${where}, a few days apart` : `Same as ${m.merchant} on ${m.date}${where}`
}

/**
 * Flag the rows that are already in the target account (every account when none is
 * given), or that repeat a row from another listing in the same import, and untick
 * them. The flag is advice: ticking a flagged row in review imports it. Returns how
 * many were flagged.
 */
export function markDuplicates(rows: CategorizedRow[], store: Store, accountId?: string): number {
  const matches = findDuplicates(rows, inAccount(store, accountId))
  let n = 0
  rows.forEach((r, i) => {
    const m = matches[i]
    if (!m) return
    r.duplicate = true
    r.duplicateKind = m.near ? 'near' : 'same'
    r.duplicateOf = describeMatch(m)
    r.include = false
    n++
  })
  return n
}

/**
 * The same check for rows already on the review screen, after the target account, a
 * date or a sign changed. Returns new rows. A row keeps the user's tick unless its
 * duplicate status actually changed.
 */
export function recheckDuplicates(rows: CategorizedRow[], store: Store, accountId?: string): CategorizedRow[] {
  const matches = findDuplicates(rows, inAccount(store, accountId))
  return rows.map((r, i) => {
    const m = matches[i]
    const duplicateOf = m ? describeMatch(m) : undefined
    const duplicateKind = m ? (m.near ? 'near' : 'same') : undefined
    if (!!r.duplicate === !!m) return r.duplicateOf === duplicateOf && r.duplicateKind === duplicateKind ? r : { ...r, duplicateOf, duplicateKind }
    return { ...r, duplicate: m ? true : undefined, duplicateKind, duplicateOf, include: !m }
  })
}

/** Read every ambiguous date the other way round (05/09 as May 9 and not 5 September). */
export function swapDayMonth(rows: CategorizedRow[]): CategorizedRow[] {
  return rows.map((r) => (r.altDate ? { ...r, date: r.altDate, altDate: r.date } : r))
}

// ---------- the pipeline ----------

export interface PipelineOptions {
  /** Account the rows are headed for: duplicates are checked against it, and its currency reads a bare "$". */
  accountId?: string
}

export async function runPipeline(
  file: File | null,
  pasted: string,
  store: Store,
  onProgress?: (m: string) => void,
  password?: string,
  opts: PipelineOptions = {},
): Promise<PipelineState> {
  const stages: StageResult[] = []
  const add = (r: StageResult) => stages.push(r)
  const account = store.accounts.find((a) => a.id === opts.accountId)

  const input = await ingest(file, pasted, onProgress, password)
  add({ id: 'ingest', label: 'Ingest', detail: `${input.kind.toUpperCase()} ${input.fileName}${input.ocrUsed ? ' (OCR)' : ''}, ${input.text.length.toLocaleString()} chars`, ok: input.text.length > 0 })

  const read = readStatement(input.text, input.kind, {
    region: store.settings.region,
    currency: account?.currency ?? store.settings.currencyCode,
    delimiter: input.fileName.toLowerCase().endsWith('.tsv') ? '\t' : undefined,
  })
  const { format } = read
  add({ id: 'detect', label: 'Detect format', detail: `${format.bank}, ${format.region}, ${format.dateOrder.toUpperCase()} dates${read.table ? ', columns read from the header row' : ''}`, ok: true })

  let rows0 = read.rows
  add({ id: 'extract', label: 'Extract rows', detail: `${rows0.length} candidate transactions${read.flipped ? ', positive amounts read as spending' : ''}`, ok: rows0.length > 0 })

  rows0 = rows0.filter((r) => Math.abs(r.amount) >= 0.005)
  add({ id: 'normalize', label: 'Normalize', detail: `${rows0.length} rows after cleanup`, ok: true })

  const rows = categorizeRows(rows0, store)
  const dupes = markDuplicates(rows, store, opts.accountId)
  add({ id: 'dedupe', label: 'Deduplicate', detail: `${dupes} already in ${account ? account.name : 'your data'}`, ok: true })

  const categorized = rows.filter((r) => r.categoryId).length
  add({ id: 'categorize', label: 'Categorize', detail: `${categorized} of ${rows.length} auto-categorized`, ok: true })

  return { input, format, rows, stages, signsFlipped: read.flipped || undefined }
}

/** Categorize + flag duplicates for a set of parsed rows (used by email import). */
export function categorizeAndDedupe(rows: ParsedRow[], store: Store, accountId?: string): CategorizedRow[] {
  const cat = categorizeRows(rows, store)
  markDuplicates(cat, store, accountId)
  return cat
}

/**
 * Build Transaction records from the ticked rows for a chosen account. The statement's
 * own description goes into `importedAs`, so the same statement is recognized again
 * whatever is edited afterwards, and into the notes whenever it differs from the
 * merchant shown, so it can be read in the list.
 */
export function buildTransactions(rows: CategorizedRow[], accountId: string): Transaction[] {
  return rows
    .filter((r) => r.include)
    .map((r) => ({
      id: newId('txn'),
      date: r.date,
      merchant: r.merchant.trim() || 'Transaction',
      amount: roundMoney(r.amount),
      accountId,
      categoryId: r.categoryId,
      transfer: r.transfer || undefined,
      needsReview: r.categoryId ? undefined : true,
      notes: r.description !== r.merchant ? r.description : undefined,
      importedAs: r.description.trim() || undefined,
    }))
}
