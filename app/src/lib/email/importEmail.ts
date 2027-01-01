// Orchestrates turning a batch of emails into transactions: parse each message
// for alerts/summary, then read any PDF attachments (trying candidate passwords
// for protected statements) and extract their line items.
//
// Every row is tagged with the listing it came from (`origin`), because one scan can
// report a payment more than once: the bank's alert, a wallet's receipt for the same
// payment, and later the statement. The alerts of one sender form one listing, since a
// sender reports each payment once; every statement, in a body or attached, is a
// listing of its own. The duplicate check compares listings with each other and never
// a listing with itself (see findDuplicates).

import { parseEmail } from './parseEmail'
import type { EmailMessage, StatementSummary } from './parseEmail'
import type { ParsedRow, Region } from '../statements/types'
import { extractPdfBuffer, PdfPasswordError } from '../statements/pdf'
import { detectFormat, extractStatement } from '../statements/banks'

export interface EmailAttachment {
  filename: string
  mimeType: string
  content: ArrayBuffer
}
export interface EmailInput extends EmailMessage {
  attachments?: EmailAttachment[]
}

export interface EmailImportOptions {
  /** The region chosen in Settings, for mail and statements that give no clue of their own. */
  region?: Region
  /** Currency of the account being imported into. */
  currency?: string
}

export interface EmailImportResult {
  rows: ParsedRow[]
  summaries: StatementSummary[]
  locked: number // attachments still locked after trying all passwords
  /** PDF attachments that could not be read at all (damaged, or not really a PDF). */
  unreadable: string[]
  /** Messages read. One that appears twice in the batch counts once. */
  emails: number
  currency?: string // dominant currency detected across the parsed emails
}

/**
 * What to tell the user about PDF attachments that were not read, one sentence per kind
 * of problem. Empty when every attachment was read.
 */
export function attachmentNotes(res: Pick<EmailImportResult, 'locked' | 'unreadable'>): string[] {
  const notes: string[] = []
  if (res.locked > 0) {
    notes.push(
      `${res.locked} PDF ${res.locked === 1 ? 'attachment is' : 'attachments are'} password protected and could not be opened. Save one and import it under Statement file: you will be asked for its password, which is then remembered for the next scan.`,
    )
  }
  const n = res.unreadable.length
  if (n > 0) {
    const names = res.unreadable.slice(0, 3).join(', ') + (n > 3 ? ` and ${n - 3} more` : '')
    notes.push(`${n} PDF ${n === 1 ? 'attachment' : 'attachments'} could not be read and ${n === 1 ? 'was' : 'were'} left out: ${names}. ${n === 1 ? 'The file' : 'The files'} may be damaged.`)
  }
  return notes
}

const senderDomain = (from: string) => from.toLowerCase().match(/@([a-z0-9.-]+)/)?.[1] ?? ''

type PdfRead = { status: 'read'; rows: ParsedRow[] } | { status: 'locked' } | { status: 'unreadable' }

async function pdfRows(buf: ArrayBuffer, passwords: string[], opts: EmailImportOptions): Promise<PdfRead> {
  for (const pw of ['', ...passwords]) {
    try {
      const { text } = await extractPdfBuffer(buf, undefined, pw || undefined)
      const fmt = detectFormat(text, opts)
      return { status: 'read', rows: extractStatement(text, fmt).rows.filter((r) => Math.abs(r.amount) >= 0.005) }
    } catch (e) {
      if (e instanceof PdfPasswordError) continue // wrong/needed password, try the next
      return { status: 'unreadable' }
    }
  }
  return { status: 'locked' }
}

export async function importEmails(
  msgs: EmailInput[],
  passwords: string[],
  onProgress?: (m: string) => void,
  opts: EmailImportOptions = {},
): Promise<EmailImportResult> {
  const rows: ParsedRow[] = []
  const summaries: StatementSummary[] = []
  const unreadable: string[] = []
  const curCount = new Map<string, number>()
  const seen = new Set<string>()
  let locked = 0
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    onProgress?.(`Reading email ${i + 1} of ${msgs.length}`)
    // The same message twice (dropped twice, or filed under two labels) is read once.
    const identity = m.messageId ?? [m.from, m.subject, m.date ?? '', m.text ?? m.html ?? ''].join('\u0001')
    if (seen.has(identity)) continue
    seen.add(identity)
    const res = parseEmail(m, { region: opts.region })
    if (res.statement) summaries.push(res.statement)
    if (res.currency) curCount.set(res.currency, (curCount.get(res.currency) ?? 0) + 1)
    const origin = res.lineItems ? `mail ${i + 1}` : `alerts ${res.issuer ?? senderDomain(m.from)}`
    rows.push(...res.rows.map((r) => ({ ...r, origin })))
    const attachments = m.attachments ?? []
    for (let j = 0; j < attachments.length; j++) {
      const att = attachments[j]
      if (!/pdf/i.test(att.mimeType) && !/\.pdf$/i.test(att.filename)) continue
      onProgress?.(`Reading attachment ${att.filename}`)
      const pr = await pdfRows(att.content, passwords, opts)
      if (pr.status === 'read') rows.push(...pr.rows.map((r) => ({ ...r, origin: `mail ${i + 1} file ${j + 1}` })))
      else if (pr.status === 'locked') locked++
      else unreadable.push(att.filename)
    }
  }
  const currency = [...curCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  return { rows, summaries, locked, unreadable, emails: seen.size, currency }
}
