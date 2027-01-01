// Turn a bank/card email into a statement summary and/or transactions.
// Handles two shapes: transaction-alert emails ("Rs 432 spent at Swiggy on ...")
// and statement emails (totals, due dates, and line-item tables). Line items go
// through the same extractor as statement files. Alerts are read one sentence at a
// time, so the amount, the verb and the merchant always belong together. An alert sent
// as a small table of labels (Amount, Merchant, Date) is read when no sentence was.

import type { DetectedFormat, ParsedRow, Region } from '../statements/types'
import { extractStatement, sniffCurrency } from '../statements/banks'
import { detectDateOrder, findDate, readDate } from '../csv'
import type { DateOrder } from '../csv'
import { localISODate, todayISO } from '../dates'
import { newId } from '../ids'
import { detectIssuer, emailRegion } from './senders'

export interface StatementSummary {
  issuer?: string
  kind?: 'card' | 'bank'
  statementDate?: string
  dueDate?: string
  totalDue?: number
  minDue?: number
  closingBalance?: number
  currency?: string
}

export interface EmailMessage {
  from: string
  subject: string
  /** The Message-ID header, when the message has one. */
  messageId?: string
  /** When the message was sent: the Date header as written, or an ISO timestamp. */
  date?: string
  text?: string
  html?: string
}

export interface EmailParseOptions {
  /** The region chosen in Settings, for mail that gives no clue of its own. */
  region?: Region
}

export interface EmailParseResult {
  issuer?: string
  region?: Region
  currency?: string
  statement?: StatementSummary
  rows: ParsedRow[]
  /** The rows are a statement's line items, not alerts about single payments. */
  lineItems: boolean
  note: string
}

// Untrusted input guards: emails come from outside, so bound how much text the
// regex passes ever chew on. Real statements and alerts are far below these.
const MAX_HTML = 2_000_000
const MAX_TEXT = 1_000_000
const MAX_LINE = 2_000

export function htmlToText(html: string): string {
  return html
    .slice(0, MAX_HTML)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|table|li|h[1-6])>/gi, '\n')
    .replace(/<td[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#8377;|&rupee;|&#x20b9;/gi, '₹')
    .replace(/&(?:pound|#163);/gi, '£')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

const num = (s: string) => Number(s.replace(/[,\s]/g, ''))

/**
 * The calendar day a message was sent. A Date header is read as written, which is the
 * sender's own day: a bank's alert stamped 00:30 +0530 belongs to that Indian date
 * wherever it is read. A timestamp in UTC carries no such day, so it falls on the
 * reader's local one.
 */
export function messageDay(date: string | undefined): string | undefined {
  const s = (date ?? '').trim()
  if (!s) return undefined
  const utc = /(?:Z|GMT|UTC?|[+-]00:?00)\s*(?:\([^)]*\))?$/i.test(s)
  const written = readDate(s, { yearless: false })?.iso
  if (!utc && written) return written
  const t = new Date(s)
  return Number.isNaN(t.getTime()) ? written : localISODate(t)
}

// ---------- the body as lines and sentences ----------

// A hard-wrapped line is close to the wrap width. Shorter lines end where the writer
// ended them.
const WRAP_MIN = 50
const HANGING_ABBREVIATION = /(?:^|[^A-Za-z])(?:rs|inr|no|a\/c|acct)\.$/i
// A line that stops on one of these was cut mid-sentence, whatever the next line opens with.
const DANGLING_WORD = /(?:^|\s)(?:on|dated|date|at|of|from|to|towards|till|until|since|before|by|for|and|the|is|was|your|in|with|via)$/i

/**
 * Plain-text mail is wrapped at about 76 columns, which cuts an alert in two. Put each
 * wrapped sentence back on one line. A line that opens with a date is a table row and
 * starts a new line, unless the line before it was plainly cut short ("... debited on").
 */
function unwrap(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let lastLength = 0
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (!line) {
      if (cur) out.push(cur)
      cur = ''
      continue
    }
    const open = !/[.!?:;]$/.test(cur) || HANGING_ABBREVIATION.test(cur)
    const continues = DANGLING_WORD.test(cur) || !readDate(line)
    if (cur && lastLength >= WRAP_MIN && open && continues && !/^[-*>\u2022]/.test(line)) cur += ' ' + line
    else {
      if (cur) out.push(cur)
      cur = line
    }
    lastLength = line.length
  }
  if (cur) out.push(cur)
  return out
}

function bodyLines(msg: EmailMessage): string[] {
  const plain = msg.text && msg.text.trim().length > 20 ? msg.text : ''
  const lines = plain ? unwrap(plain.slice(0, MAX_TEXT)) : (htmlToText(msg.html ?? '') || msg.text || '').slice(0, MAX_TEXT).split('\n')
  return lines.map((l) => l.trim().slice(0, MAX_LINE)).filter(Boolean)
}

// A full stop after one of these does not end a sentence ("A/c no. XX1234", "Rs. 432").
const ABBREVIATION = /(?:^|[^A-Za-z])(?:rs|inr|no|nos|a\/c|acct|ac|ltd|pvt|inc|co|corp|st|mr|mrs|ms|dr|vs|ref|txn|avl|bal|lmt|amt|[a-z])$/i

function sentences(line: string): string[] {
  const out: string[] = []
  const end = /[.!?]+\s+(?=[A-Z"'(\[])/g
  let start = 0
  let m: RegExpExecArray | null
  while ((m = end.exec(line))) {
    if (m[0][0] === '.' && ABBREVIATION.test(line.slice(start, m.index))) continue
    out.push(line.slice(start, m.index + 1).trim())
    start = m.index + m[0].length
  }
  out.push(line.slice(start).trim())
  return out.filter(Boolean)
}

// ---------- alerts ----------

const CUR = '(?:INR|Rs\\.?|₹|USD|US\\$|\\$|GBP|£|EUR|€)'
// A currency mark has to stand on its own: the "rs" in "numbers 4321" is not rupees.
const AMOUNT_SOURCE = `(?<![A-Za-z])${CUR}\\s?([0-9][0-9,]*(?:\\.[0-9]{1,2})?)(?![0-9])|(?<![A-Za-z0-9.,/:-])([0-9][0-9,]*(?:\\.[0-9]{1,2})?)\\s?(?:INR|USD|GBP|EUR)\\b`
// "will be debited", "to be charged", "not been credited": nothing has moved yet.
const PENDING = '\\b(?:(?:will|would|shall|can|could|may|might|should|must|not|yet)\\s(?:be\\s|been\\s|get\\s)?|to\\s(?:be|get)\\s)'
const SPEND_VERBS = 'spent|debited|charged|withdrawn|deducted|paid|purchased|used|using\\s+(?:your|the)'
const CREDIT_VERBS = 'credited|received|deposited|refunded|reversed|added'
// A verb says the money moved, unless it is one of the "will be" forms above.
const SPEND_VERB_RE = new RegExp(`(?<!${PENDING})\\b(?:${SPEND_VERBS})\\b`, 'i')
const CREDIT_VERB_RE = new RegExp(`(?<!${PENDING})\\b(?:${CREDIT_VERBS})\\b`, 'i')
// A noun only names the transaction ("your payment of Rs 500"). It counts when nothing
// in the sentence says the transaction is still to come.
const SPEND_NOUN_RE = /\b(?:(?:debit|txn|transaction|charge|payment|withdrawal|purchase) of|(?:transaction|charge) (?:with|at)|purchase)\b/i
const CREDIT_NOUN_RE = /\b(?:credit|refund|reversal|deposit|cashback) of\b/i
const SURE_CREDIT_RE = /\bpayment\b[^.;]{0,80}\breceived\b|\breceived\b[^.;]{0,40}\bpayment\b|\bthank you for (?:your |the )?payment\b|\brefund(?:ed)?\b|\breversal\b|\breversed\b/i
const PENDING_RE = new RegExp(`${PENDING}(?:${SPEND_VERBS}|${CREDIT_VERBS}|processed|initiated|made)\\b`, 'i')
// A one-time password is sent before the payment it approves, and a declined payment never happened.
const OTP_WORD = /\b(?:otp|one[- ]time (?:password|passcode|pin|code)|verification code|security code|authenti[cs]ation code)\b/i
// The code itself: four to eight digits that are not part of an amount, a date or a time.
const OTP_CODE = /(?<![\d.,/:-])\d{4,8}(?![\d,/:-]|\.\d)/
const OTP_WARNING = /\b(?:share|disclose|reveal|never|do not|don'?t)\b/i
const DECLINED_RE = /\b(?:declined|failed|unsuccessful|not successful|could ?n[o']t be (?:processed|completed)|not (?:been |be )?(?:processed|completed|approved))\b/i
// What is owed, and what a promotion dangles, are not transactions.
const DUES_RE = /\b(?:total|minimum|min\.?)\s+(?:amount\s+)?(?:payment\s+)?(?:due|payable)\b|\bamount\s+due\b|\bdue\s+date\b|\bpayment\s+(?:is\s+)?due\b|\bon\s+or\s+before\b|\bdue\s+(?:on|by)\b/i
const PROMO_RE = /\b(?:get|earn|win|avail|enjoy|offers?|up\s?to|upto|eligible|discounts?|vouchers?|coupons?|worth|on\s+(?:spends?|purchases?|transactions?)\s+(?:of|above|over|worth))\b/i
const BALANCE_LABEL = /\b(?:avl|avail(?:able)?|bal(?:ance)?|limit|lmt|outstanding)\b[\s:.-]*(?:(?:is|of|as)\b)?[\s:.-]*$/i

// Merchant sits after "at/to/towards/from/via/for/by", up to the next clause.
const PREP_SOURCE =
  "\\b(at|to|towards|from|via|for|by)\\s+([A-Za-z0-9][A-Za-z0-9 .&*'@/_-]{1,39}?)(?=\\s+(?:on|at|to|towards|from|via|for|by|ref|txn|dated|using|with|info|and|has|is|was)\\b|[.,;:()]|\\s*$)"
const LABEL_SOURCE = '\\b(?:transaction info|info|merchant(?: name)?|payee(?: name)?|beneficiary(?: name)?|paid to|remarks?|narration)\\s*[:-]\\s*([A-Za-z0-9][^\\n.;,|]{1,60})'
const OUT_PREPS = ['at', 'to', 'towards', 'for', 'via', 'from', 'by']
const IN_PREPS = ['from', 'by', 'at', 'via', 'for', 'to', 'towards']
const RAILS = new Set(['upi', 'p2m', 'p2a', 'p2p', 'imps', 'neft', 'rtgs', 'mb', 'ib', 'dr', 'cr', 'pos', 'ecom', 'vpa'])
const FILLER = new Set(['your', 'the', 'a', 'an', 'to', 'from', 'via', 'at', 'towards', 'for', 'account', 'acct', 'a/c', 'my', 'you'])
const NOT_A_MERCHANT = /^(?:transaction|txn|purchase|payment|using|use|more|any|details?|information|info|help|assistance|us|our|this|that|it|registered|mobile|email|call|block|report|dispute|reference|ref|date|time|rs|inr|usd|gbp|eur|bank|customer care)\b/i

function cleanMerchant(s: string): string {
  let out = s
  // "UPI/P2M/627012345678/SWIGGY": the payee is the last part that is not a rail or a number.
  if (out.includes('/')) {
    const parts = out.split('/').map((p) => p.trim()).filter((p) => p && !/^\d+$/.test(p) && !RAILS.has(p.toLowerCase()))
    if (parts.length > 0) out = parts[parts.length - 1]
  }
  out = out
    .replace(/\b(vpa|upi id|credit card|debit card|card|a\/c|account|acct|ending|ends?|no\.?|xx+[0-9]*|\*+[0-9]*)\b/gi, ' ')
    .replace(/\b[0-9]{3,}\b/g, ' ')
    .replace(/[^A-Za-z0-9 .&'@/_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const words = out.split(' ')
  while (words.length && FILLER.has(words[0].toLowerCase())) words.shift()
  out = words.join(' ').replace(/^[\s.&'@/_-]+|[\s.&'@/_-]+$/g, '')
  if (out.length < 2 || !/[A-Za-z]{2}/.test(out) || NOT_A_MERCHANT.test(out)) return ''
  if (/^\d{1,2}(?::\d{2})?\s?(?:am|pm|hrs|ist)?$/i.test(out)) return ''
  return out
}

// "You made a $45.10 transaction with SHELL OIL": the one place "with" names the payee.
const WITH_SOURCE = "\\b(?:transaction|charge|purchase|payment)\\s+with\\s+([A-Za-z0-9][A-Za-z0-9 .&*'@/_-]{1,39}?)(?=\\s+(?:on|at|using|for|from|via|has|is|was)\\b|[.,;:()]|\\s*$)"

function merchantOf(sentence: string, rest: string, sign: 1 | -1): string {
  const label = new RegExp(LABEL_SOURCE, 'i')
  const inSentence = cleanMerchant(label.exec(sentence)?.[1] ?? '')
  if (inSentence) return inSentence
  const withWhom = cleanMerchant(new RegExp(WITH_SOURCE, 'i').exec(sentence)?.[1] ?? '')
  if (withWhom) return withWhom

  const found = new Map<string, string>()
  const prep = new RegExp(PREP_SOURCE, 'gi')
  let m: RegExpExecArray | null
  while ((m = prep.exec(sentence))) {
    const name = cleanMerchant(m[2])
    // the last one after each preposition tends to be the real merchant
    if (name) found.set(m[1].toLowerCase(), name)
    prep.lastIndex = m.index + m[1].length
  }
  for (const p of sign < 0 ? OUT_PREPS : IN_PREPS) {
    const name = found.get(p)
    if (name) return name
  }
  // "debited with INR 432.00; SWIGGY credited": the other side of a transfer.
  if (sign < 0) {
    const other = cleanMerchant(/(?:[;.]|\band)\s+([A-Za-z0-9][A-Za-z0-9 .&'@/_-]{1,39}?)\s+(?:has been |is |was )?credited\b/i.exec(sentence)?.[1] ?? '')
    if (other) return other
  }
  // "Info: SWIGGY." often follows in a sentence of its own.
  return cleanMerchant(label.exec(rest)?.[1] ?? '')
}

function alertDate(sentence: string, order: DateOrder, fallback: string): string {
  // "on 27 Sep", "dated 27/09": the day of the transaction, with or without a year
  const on = /\b(?:on|dated)\s+/gi
  let m: RegExpExecArray | null
  while ((m = on.exec(sentence))) {
    const hit = readDate(sentence.slice(m.index + m[0].length), { order, anchor: fallback })
    if (hit) return hit.iso
  }
  return findDate(sentence, { order })?.iso ?? fallback
}

interface Alert {
  date: string
  merchant: string
  amount: number
}

/** The earlier of a verb and, when the sentence is about something that has happened, a noun. */
function trigger(sentence: string, verbs: RegExp, nouns: RegExp, pending: boolean): RegExpExecArray | null {
  const verb = verbs.exec(sentence)
  const noun = pending ? null : nouns.exec(sentence)
  return verb && noun ? (verb.index <= noun.index ? verb : noun) : (verb ?? noun)
}

/** True when a message hands out a one-time password: whatever it describes has not happened yet. */
function deliversOtp(lines: string[]): boolean {
  return lines.some((l) => sentences(l).some((s) => OTP_WORD.test(s) && OTP_CODE.test(s) && !OTP_WARNING.test(s)))
}

/** Read one sentence as a transaction alert. `rest` is the remainder of its line. */
function readAlert(sentence: string, rest: string, order: DateOrder, fallback: string): Alert | null {
  if (sentence.length < 8 || DUES_RE.test(sentence) || DECLINED_RE.test(sentence)) return null
  const pending = PENDING_RE.test(sentence) || OTP_WORD.test(sentence)
  const spend = trigger(sentence, SPEND_VERB_RE, SPEND_NOUN_RE, pending)
  const credit = trigger(sentence, CREDIT_VERB_RE, CREDIT_NOUN_RE, pending)
  const sure = pending ? null : SURE_CREDIT_RE.exec(sentence)
  if (!spend && !credit && !sure) return null
  const sign: 1 | -1 = sure ? 1 : spend && (!credit || spend.index <= credit.index) ? -1 : 1
  const verbAt = (sign < 0 ? spend : (credit ?? sure))!.index

  // The amount that moved is the one nearest the verb, and never a balance or a limit.
  const re = new RegExp(AMOUNT_SOURCE, 'gi')
  let best: { value: number; index: number; end: number } | undefined
  let m: RegExpExecArray | null
  while ((m = re.exec(sentence))) {
    const value = num(m[1] ?? m[2])
    if (!value || BALANCE_LABEL.test(sentence.slice(0, m.index))) continue
    if (!best || Math.abs(m.index - verbAt) < Math.abs(best.index - verbAt)) best = { value, index: m.index, end: m.index + m[0].length }
  }
  if (!best) return null
  if (PROMO_RE.test(sentence.slice(0, Math.max(best.end, verbAt)))) return null
  const merchant = merchantOf(sentence, rest, sign)
  if (!merchant) return null
  return { date: alertDate(sentence, order, fallback), merchant, amount: sign * best.value }
}

// ---------- alerts written as a table of labels ----------

// Some issuers send the alert as rows of a table, not as a sentence:
//   Transaction Amount: INR 432.50 / Merchant Name: SWIGGY / Date & Time: 27-12-26, 20:14 IST
// A field is a label and its value. The label has to be one of the names below in full,
// so a sentence that merely opens with "To" or "Amount" is never taken for one.
const AMOUNT_LABEL = /^(?:(?:transaction|txn|purchase|payment|charge|debit(?:ed)?|credit(?:ed)?|refund(?:ed)?|paid|spent|received)\s+)?(?:amount|amt)(?:\s+(?:debited|credited|refunded|paid|spent|received|charged))?$/i
const MERCHANT_LABEL =
  /^(?:(?:merchant|payee|beneficiary|biller|vendor)(?:\s+(?:name|details))?|paid\s+to|sent\s+to|received\s+from|to|from|at|where|transaction\s+(?:info|description|details|remarks?)|description|narration|remarks?|info)$/i
const DATE_LABEL = /^(?:(?:(?:transaction|txn|purchase|payment|posting)\s+)?date(?:\s*(?:&|and|\/)\s*time)?|when)$/i
const TYPE_LABEL = /^(?:(?:transaction|txn)\s+)?type$/i
const FIELD_LINE = /^([A-Za-z][A-Za-z &/.'*]{0,38}?)\s*(?::|\t|\s-\s)\s*(\S.*)$/
const MAX_FIELD = 200
const CREDIT_WORD = /\b(?:credit(?:ed)?|refund(?:ed)?|reversal|reversed|received|deposit(?:ed)?|cashback)\b/i
const DEBIT_WORD = /\b(?:debit(?:ed)?|spent|purchase[ds]?|charged?|withdraw(?:n|al)|paid)\b/i
// A notice of what is going to happen, sent before the money moves.
const UPCOMING_RE = /\b(?:upcoming|scheduled|reminder|mandate|standing instruction|pre-?debit|auto-?debit|autopay)\b/i

interface Field {
  label: string
  value: string
}

/** Every label and value a message states, in the order it states them. */
function fieldsOf(msg: EmailMessage): Field[] {
  const out: Field[] = []
  const add = (label: string, value: string) => {
    const l = label.replace(/\s+/g, ' ').replace(/[\s:*-]+$/, '').trim()
    const v = value.replace(/\s+/g, ' ').trim()
    if (l && v && l.length <= 40) out.push({ label: l, value: v.slice(0, MAX_FIELD) })
  }
  // A table row of two cells is a label and its value, with or without a colon.
  const html = (msg.html ?? '').slice(0, MAX_HTML)
  for (const row of html.split(/<tr[\s>]/i).slice(1)) {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => htmlToText(c[1])).filter((c) => c && c !== ':')
    if (cells.length === 2) add(cells[0], cells[1])
  }
  // In text: "Label: value" on one line, or the label on a line of its own above its value.
  const isLabel = (s: string) => AMOUNT_LABEL.test(s) || MERCHANT_LABEL.test(s) || DATE_LABEL.test(s) || TYPE_LABEL.test(s)
  for (const body of [msg.text ?? '', html ? htmlToText(html) : '']) {
    const lines = body
      .slice(0, MAX_TEXT)
      .split(/\r\n|\r|\n/)
      .map((l) => l.trim().slice(0, MAX_LINE))
      .filter(Boolean)
    for (let i = 0; i < lines.length; i++) {
      const m = FIELD_LINE.exec(lines[i])
      if (m) add(m[1], m[2])
      else if (i + 1 < lines.length && isLabel(lines[i].replace(/[\s:*-]+$/, '')) && !FIELD_LINE.test(lines[i + 1])) add(lines[i], lines[++i])
    }
  }
  return out
}

/** An amount as a field holds it: a number, with or without its currency in front. */
function fieldAmount(value: string): number | undefined {
  // "INR 432.50", "$45.10", "Rs. 1,200/-", "432.50 Dr". Never "10% off" or "3 items".
  const m = /^(?:[A-Za-z]{3}\b\.?|[A-Za-z]{1,2}\$|Rs\.?|[₹$€£¥])?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)(?:\/-)?(?=$|\s*\(|\s+(?:dr|cr|[A-Za-z]{3})\b\.?\s*(?:$|\())/i.exec(value.trim())
  return m ? num(m[1]) || undefined : undefined
}

/** +1 when the words say money came in, -1 when they say it went out, 0 when they say neither or both. */
function wayOf(words: string): 1 | -1 | 0 {
  const s = words.replace(/\b(?:credit|debit)\s+cards?\b/gi, ' ')
  if (SURE_CREDIT_RE.test(s)) return 1
  const credit = CREDIT_WORD.test(s)
  return credit === DEBIT_WORD.test(s) ? 0 : credit ? 1 : -1
}

/**
 * Read a message that states one payment as labelled fields. It needs both the amount
 * and who it went to; the day falls back to the day the message was sent. Nothing is
 * read from mail about a payment still to come, a declined one, or a one-time password.
 */
function readLabelledAlert(msg: EmailMessage, order: DateOrder, sent: string): { alert: Alert; raw: string } | null {
  const everything = [msg.subject, msg.text ?? '', msg.html ? htmlToText(msg.html) : ''].join('\n').slice(0, MAX_TEXT)
  if (DECLINED_RE.test(everything) || PENDING_RE.test(everything) || UPCOMING_RE.test(everything)) return null
  let amount: (Field & { amount: number }) | undefined
  let merchant: (Field & { name: string }) | undefined
  let date: string | undefined
  let type = ''
  for (const f of fieldsOf(msg)) {
    if (!amount && AMOUNT_LABEL.test(f.label)) {
      const value = fieldAmount(f.value)
      if (value) amount = { ...f, amount: value }
    } else if (!merchant && MERCHANT_LABEL.test(f.label)) {
      const name = cleanMerchant(f.value)
      if (name) merchant = { ...f, name }
    } else if (!date && DATE_LABEL.test(f.label)) {
      date = readDate(f.value, { order, anchor: sent })?.iso ?? findDate(f.value, { order })?.iso
    } else if (!type && TYPE_LABEL.test(f.label)) {
      type = f.value
    }
  }
  if (!amount || !merchant) return null
  // Which way it went: the amount's own label, then a Type field, then the subject, then
  // "Received from" or "From" over the payee. An alert that says nothing is a payment,
  // which is what nearly all of them are.
  const said = [amount.label, type, msg.subject, /^(?:received\s+)?from$/i.test(merchant.label) ? 'received' : ''].map(wayOf).find((w) => w !== 0)
  return {
    alert: { date: date ?? sent, merchant: merchant.name, amount: (said ?? -1) * amount.amount },
    raw: `${amount.label}: ${amount.value} · ${merchant.label}: ${merchant.value}`,
  }
}

// ---------- statement summary ----------

function labelledAmount(text: string, labels: RegExp, order: DateOrder): number | undefined {
  const m = new RegExp(labels.source, 'i').exec(text)
  if (!m) return undefined
  let window = text.slice(m.index + m[0].length, m.index + m[0].length + 80)
  const marked = new RegExp(AMOUNT_SOURCE, 'i').exec(window)
  if (marked) return num(marked[1] ?? marked[2])
  // No currency mark: the first number that is not part of a date.
  for (let guard = 0; guard < 4; guard++) {
    const date = findDate(window, { order })
    if (!date) break
    window = window.slice(0, date.start) + ' '.repeat(date.end - date.start) + window.slice(date.end)
  }
  // Written like money (1,200 or 12.50) before a plain whole number such as a card's last digits.
  const bare =
    /(?<![0-9A-Za-z/.-])([0-9]{1,3}(?:,[0-9]{2,3})+(?:\.[0-9]{1,2})?|[0-9]+\.[0-9]{2})(?![0-9A-Za-z/-])/.exec(window) ??
    /(?<![0-9A-Za-z/.-])([0-9]+)(?![0-9A-Za-z/.,-])/.exec(window)
  return bare ? num(bare[1]) : undefined
}

function labelledDate(text: string, labels: RegExp, order: DateOrder): string | undefined {
  const m = new RegExp(labels.source, 'i').exec(text)
  if (!m) return undefined
  return findDate(text.slice(m.index + m[0].length, m.index + m[0].length + 40), { order })?.iso
}

/** The currency the mail names most, else the one its region uses. */
function currencyOf(text: string, region: Region): string {
  const named = sniffCurrency(text)
  if (named?.named) return named.code
  return region === 'IN' ? 'INR' : region === 'UK' ? 'GBP' : 'USD'
}

// ---------- one message ----------

export function parseEmail(msg: EmailMessage, opts: EmailParseOptions = {}): EmailParseResult {
  const lines = bodyLines(msg)
  const text = lines.join('\n')
  const sender = detectIssuer(msg.from, msg.subject)
  const region = emailRegion(sender, msg.from, text, opts.region)
  const order = detectDateOrder(lines, region === 'US' ? 'mdy' : 'dmy').order
  const currency = currencyOf(text, region)
  const sent = messageDay(msg.date) ?? todayISO()

  const statement: StatementSummary = {
    issuer: sender?.issuer,
    kind: sender?.kind,
    currency,
    totalDue: labelledAmount(text, /total\s+(?:amount\s+)?(?:payment\s+)?due|total\s+dues|total\s+payable/i, order),
    minDue: labelledAmount(text, /min(?:imum)?\s+(?:amount\s+)?(?:payment\s+)?due/i, order),
    closingBalance: labelledAmount(text, /closing\s+balance|statement\s+balance|new\s+balance|available\s+balance/i, order),
    dueDate: labelledDate(text, /(?:payment\s+)?due\s+date/i, order),
    statementDate: labelledDate(text, /statement\s+date|statement\s+generated|bill\s+date/i, order),
  }
  const hasStatement = statement.totalDue !== undefined || statement.dueDate !== undefined || statement.closingBalance !== undefined

  // Alerts, one per sentence. An alert repeated in the same message (a preview line
  // above the body) counts once. Mail that carries a one-time password has none.
  const dated: ParsedRow[] = []
  const loose: ParsedRow[] = []
  const tableLines: string[] = []
  const seen = new Set<string>()
  const otpMail = deliversOtp(lines)
  for (const line of lines) {
    const opensWithDate = !!readDate(line, { order, yearless: false })
    const parts = otpMail ? [] : sentences(line)
    let found = false
    for (let i = 0; i < parts.length; i++) {
      const alert = readAlert(parts[i], parts.slice(i + 1).join(' '), order, sent)
      if (!alert) continue
      found = true
      const key = `${alert.amount}|${alert.merchant.toLowerCase()}|${alert.date}`
      if (seen.has(key)) continue
      seen.add(key)
      ;(opensWithDate ? dated : loose).push({ id: newId('erow'), date: alert.date, description: alert.merchant, amount: alert.amount, raw: parts[i] })
    }
    if (!found && !DUES_RE.test(line)) tableLines.push(line)
  }

  // Statement line items: rows that open with a date. When a message has them it is a
  // statement, and sentences elsewhere in it describe the statement, not new spending.
  const format: DetectedFormat = { bank: sender?.issuer ?? 'Email', region, dateOrder: order, currency }
  const items = extractStatement(tableLines.join('\n'), format).rows.filter((r) => Math.abs(r.amount) >= 0.005)
  const rows = items.length > 0 ? [...items, ...dated] : [...dated, ...loose]
  // No sentence and no line item said anything: the alert may be a table of labels.
  // A bill (something is due) is never one, though an alert may quote a balance.
  const isBill = statement.totalDue !== undefined || statement.minDue !== undefined || statement.dueDate !== undefined || statement.statementDate !== undefined
  if (rows.length === 0 && !otpMail && !isBill) {
    const labelled = readLabelledAlert(msg, order, sent)
    if (labelled) rows.push({ id: newId('erow'), date: labelled.alert.date, description: labelled.alert.merchant, amount: labelled.alert.amount, raw: labelled.raw })
  }

  const parts: string[] = []
  if (sender) parts.push(`${sender.issuer} ${sender.kind}`)
  if (hasStatement) parts.push('statement summary found')
  parts.push(`${rows.length} transaction${rows.length === 1 ? '' : 's'}`)

  return {
    issuer: sender?.issuer,
    region,
    currency,
    statement: hasStatement ? statement : undefined,
    rows,
    lineItems: items.length > 0,
    note: parts.join(' · '),
  }
}
