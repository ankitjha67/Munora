// Registry of bank and card email senders, used to recognize statement and
// transaction-alert emails and label the issuer. Matching is on the From
// address/domain (and subject as a fallback). Extend freely.

import type { Region } from '../statements/types'

export interface EmailSender {
  issuer: string
  /** Where the issuer operates. For a `global` issuer this is only its home market. */
  region: Region
  kind: 'card' | 'bank'
  from: RegExp
  /** Parts of the sender's address to search the inbox for. */
  search: string[]
  /** One name in many countries: the region is read from the address or the mail itself. */
  global?: boolean
}

export const EMAIL_SENDERS: EmailSender[] = [
  // India
  { issuer: 'HDFC Bank', region: 'IN', kind: 'bank', from: /hdfcbank|@hdfc/i, search: ['hdfcbank'] },
  { issuer: 'ICICI Bank', region: 'IN', kind: 'bank', from: /icicibank|@icici/i, search: ['icicibank'] },
  { issuer: 'SBI Card', region: 'IN', kind: 'card', from: /sbicard/i, search: ['sbicard'] },
  { issuer: 'State Bank of India', region: 'IN', kind: 'bank', from: /[@.]sbi\.co\.in|onlinesbi/i, search: ['sbi.co.in', 'onlinesbi'] },
  { issuer: 'Axis Bank', region: 'IN', kind: 'bank', from: /axisbank/i, search: ['axisbank'] },
  { issuer: 'Kotak', region: 'IN', kind: 'bank', from: /kotak/i, search: ['kotak'] },
  { issuer: 'IDFC FIRST', region: 'IN', kind: 'bank', from: /idfc/i, search: ['idfcfirstbank', 'idfcbank'] },
  { issuer: 'Paytm', region: 'IN', kind: 'bank', from: /paytm/i, search: ['paytm'] },
  { issuer: 'PhonePe', region: 'IN', kind: 'bank', from: /phonepe/i, search: ['phonepe'] },

  // United States
  { issuer: 'Chase', region: 'US', kind: 'bank', from: /chase\.com|jpmchase|jpmorgan/i, search: ['chase.com', 'jpmchase'] },
  { issuer: 'American Express', region: 'US', kind: 'card', from: /americanexpress|aexp/i, search: ['americanexpress', 'aexp'], global: true },
  { issuer: 'Citi', region: 'US', kind: 'card', from: /citi\.com|citibank|citicards/i, search: ['citi.com', 'citibank', 'citicards'], global: true },
  { issuer: 'Capital One', region: 'US', kind: 'card', from: /capitalone/i, search: ['capitalone'] },
  { issuer: 'Discover', region: 'US', kind: 'card', from: /discover\.com/i, search: ['discover.com'] },
  { issuer: 'Bank of America', region: 'US', kind: 'bank', from: /bankofamerica|bofa/i, search: ['bankofamerica'] },
  { issuer: 'Wells Fargo', region: 'US', kind: 'bank', from: /wellsfargo/i, search: ['wellsfargo'] },
  { issuer: 'US Bank', region: 'US', kind: 'bank', from: /usbank/i, search: ['usbank'] },

  // United Kingdom
  { issuer: 'Barclays', region: 'UK', kind: 'bank', from: /barclays/i, search: ['barclays'] },
  { issuer: 'HSBC', region: 'UK', kind: 'bank', from: /hsbc/i, search: ['hsbc'], global: true },
  { issuer: 'Lloyds', region: 'UK', kind: 'bank', from: /lloyds/i, search: ['lloyds'] },
  { issuer: 'Monzo', region: 'UK', kind: 'bank', from: /monzo/i, search: ['monzo'] },
  { issuer: 'Nationwide', region: 'UK', kind: 'bank', from: /nationwide/i, search: ['nationwide'] },
  { issuer: 'Revolut', region: 'INTL', kind: 'bank', from: /revolut/i, search: ['revolut'], global: true },
]

export function detectIssuer(from: string, subject = ''): EmailSender | undefined {
  const hit = EMAIL_SENDERS.find((s) => s.from.test(from))
  if (hit) return hit
  // fall back to subject-only guesses for forwarded mail where From is the user
  return EMAIL_SENDERS.find((s) => s.from.test(subject))
}

/**
 * The region a message was written for. A national issuer settles it. For a global one
 * (American Express, Citi, HSBC) and for unknown senders it is the country of the
 * sender's address, then the currency the mail is written in, then the issuer's home
 * market, then the fallback.
 */
export function emailRegion(sender: EmailSender | undefined, from: string, text: string, fallback?: Region): Region {
  if (sender && !sender.global) return sender.region
  const host = (from.toLowerCase().match(/@([a-z0-9.-]+)/)?.[1] ?? '').replace(/\.+$/, '')
  if (host.endsWith('.in')) return 'IN'
  if (host.endsWith('.uk')) return 'UK'
  if (/₹|\bINR\b|(?<![A-Za-z])Rs\.?\s?\d/i.test(text)) return 'IN'
  if (/£|\bGBP\b/.test(text)) return 'UK'
  if (/€|\bEUR\b/.test(text)) return 'INTL'
  if (/\$|\bUSD\b/.test(text)) return 'US'
  return sender?.region ?? fallback ?? 'US'
}

/** IMAP search terms: every known sender, so only finance mail is fetched. */
export function senderSearchDomains(): string[] {
  return [...new Set(EMAIL_SENDERS.flatMap((s) => s.search))]
}
