// Retrieval-augmented categorization. For each parsed row we retrieve the best
// match from three knowledge sources, most trusted first:
//   1. the user's own import rules,
//   2. the user's transaction history (merchant to category),
//   3. the seeded merchant knowledge base.
// A canonical merchant name is always assigned; category may be left blank
// (needs review) when nothing is confident.
//
// Every text comparison here is on whole words. A rule for "Ola" must not fire on
// "COCA COLA", and a past merchant called "Bar" says nothing about "RHUBARB BAKERY".

import type { ImportRule, Store } from '../types'
import type { CategorizedRow, ParsedRow } from './types'
import { newId } from '../ids'
import { flatKey, hasPhrase, kbMatch } from './merchantKB'

// Money moved between the user's own accounts, matched on the `flatKey` form of a
// description. The word "transfer" alone is not enough: rent paid by bank transfer is
// spending and a salary transfer is income. Nor is "card payment" on its own: UK banks
// print "CARD PAYMENT TO TESCO" for a purchase.
const TRANSFER_RE =
  /(?:^| )(?:(?:credit card|cc|card) (?:bill ?pay(?:ment)?|bill|autopay)|(?:credit card|cc) payment|payment to (?:credit )?card|payment (?:received )?thank(?: you)?|(?:transfer|trf|tfr) (?:to|from) (?:own|self|savings?|sweep|linked)|to savings|(?:own|self) a c|own account|self transfer|internal transfer|between (?:own )?accounts|sweep (?:in|out|transfer)|to loan)(?= |$)/
const NOISE_RE = /\b(pos|upi|ach|neft|imps|rtgs|visa|mastercard|purchase|debit card|payment|ref|txn|trans|no|id|online|www|ltd|pvt|inc|the)\b/gi
const NOISE_WORDS = new Set(['pos', 'upi', 'ach', 'neft', 'imps', 'rtgs', 'visa', 'mastercard', 'purchase', 'debit', 'card', 'payment', 'ref', 'txn', 'trans', 'no', 'id', 'online', 'www', 'ltd', 'pvt', 'inc', 'the'])

function titleCase(s: string): string {
  return s
    .toLowerCase()
    .split(' ')
    .filter(Boolean)
    .slice(0, 4)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

// How a payment travelled, printed in front of who it went to: not part of the name.
const RAIL_RE = /\b(?:faster payments?|direct debit|standing order|bank giro credit|bill ?pay(?:ment)?|card payment|contactless)\b/gi

/**
 * A readable merchant name from a statement description nothing else recognized: rail
 * and filler words dropped, then a leading "to" or "from" ("FASTER PAYMENT FROM J SMITH"
 * is J Smith). A card's "ONLINE PAYMENT - THANK YOU" has no payee at all, so it is named
 * for what it is.
 */
function cleanMerchant(desc: string): string {
  const cleaned = desc
    .replace(RAIL_RE, ' ')
    .replace(NOISE_RE, ' ')
    .replace(/[^A-Za-z0-9 &']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:to|from)\s+(?=\S)/i, '')
  if (/^(?:thank you|thanks|received thank you|autopay thank you|autopay)$/i.test(cleaned)) return 'Card payment'
  return titleCase(cleaned || desc) || 'Transaction'
}

/**
 * The words of a description that identify the payee: no payment-rail words (UPI, POS),
 * no bare numbers and no long reference codes, which change from one row to the next.
 */
function significantWords(flat: string): string[] {
  return flat.split(' ').filter((w) => w !== '' && !NOISE_WORDS.has(w) && !/^\d+$/.test(w) && !(w.length > 6 && /\d/.test(w)))
}

/**
 * The text a learned rule is keyed on for a statement description: the merchant keyword
 * the knowledge base recognized, or the first words that identify the payee. Empty when
 * nothing in the description is specific enough to key a rule on.
 */
export function ruleKeyFor(description: string): string {
  const flat = flatKey(description)
  const kb = kbMatch(flat)
  const key = kb && !kb.entry.generic ? kb.text : significantWords(flat).slice(0, 4).join(' ')
  return key.length >= 3 ? key : ''
}

function ruleMatches(rule: ImportRule, flat: string, significant: string): boolean {
  const key = flatKey(rule.match)
  if (key.length < 2) return false
  return hasPhrase(flat, key) || hasPhrase(significant, significantWords(key).join(' '))
}

// Plural-insensitive whole words: the hint "Paychecks" finds a category named "Paycheck".
const nameKey = (s: string) =>
  flatKey(s)
    .split(' ')
    .map((w) => (w.length > 3 ? w.replace(/s$/, '') : w))
    .join(' ')

function categoryResolver(store: Store): (hint: string) => string | undefined {
  const cats = store.categories.map((c) => ({ id: c.id, key: nameKey(c.name) }))
  const cache = new Map<string, string | undefined>()
  return (hint: string) => {
    if (cache.has(hint)) return cache.get(hint)
    let found: string | undefined
    for (const alt of hint.split('|')) {
      const h = nameKey(alt)
      found = (cats.find((c) => c.key === h) ?? cats.find((c) => hasPhrase(c.key, h) || hasPhrase(h, c.key)))?.id
      if (found) break
    }
    cache.set(hint, found)
    return found
  }
}

/** Past merchants and the category each was filed under most often. */
function historyMap(store: Store, valid: Set<string>): Map<string, string> {
  const counts = new Map<string, Map<string, number>>()
  for (const t of store.transactions) {
    if (!t.categoryId || !valid.has(t.categoryId)) continue
    const key = flatKey(t.merchant)
    if (!key) continue
    const m = counts.get(key) ?? new Map<string, number>()
    m.set(t.categoryId, (m.get(t.categoryId) ?? 0) + 1)
    counts.set(key, m)
  }
  const best = new Map<string, string>()
  for (const [k, m] of counts) {
    let top: string | undefined
    let n = 0
    for (const [cat, c] of m) if (c > n) ((top = cat), (n = c))
    if (top) best.set(k, top)
  }
  return best
}

const MIN_HISTORY_KEY = 3

/**
 * The category history suggests: the same merchant name, else the longest past merchant
 * that appears in the description as whole words. Never matches on an empty key.
 */
function historyLookup(history: Map<string, string>, merchantKey: string, descKey: string): string | undefined {
  const exact = history.get(merchantKey) ?? history.get(descKey)
  if (exact) return exact
  let best: string | undefined
  let bestLen = 0
  for (const [k, cat] of history) {
    if (k.length < MIN_HISTORY_KEY || k.length <= bestLen) continue
    if (hasPhrase(descKey, k) || hasPhrase(merchantKey, k)) {
      best = cat
      bestLen = k.length
    }
  }
  return best
}

export function categorizeRows(rows: ParsedRow[], store: Store): CategorizedRow[] {
  const resolve = categoryResolver(store)
  const valid = new Set(store.categories.map((c) => c.id))
  const incomeGroups = new Set(store.categoryGroups.filter((g) => g.kind === 'income').map((g) => g.id))
  const incomeCats = new Set(store.categories.filter((c) => incomeGroups.has(c.groupId)).map((c) => c.id))
  const history = historyMap(store, valid)
  // Most specific rule first; between equals, the one saved last.
  const rules = [...store.importRules].sort((a, b) => b.match.length - a.match.length || b.createdAt - a.createdAt)

  return rows.map((r) => {
    const flat = flatKey(r.description)
    const significant = significantWords(flat).join(' ')
    let merchant = ''
    let categoryId: string | undefined
    let confidence: 'high' | 'low' = 'low'
    let source: CategorizedRow['source'] = 'none'
    const transfer = TRANSFER_RE.test(flat)

    // 1. user rules. A rule whose category has since been deleted still names the merchant.
    const rule = rules.find((ru) => ruleMatches(ru, flat, significant))
    if (rule) {
      merchant = rule.merchant ?? ''
      if (rule.categoryId && valid.has(rule.categoryId)) {
        categoryId = rule.categoryId
        confidence = 'high'
        source = 'rule'
      }
    }

    // KB match (always used for a good merchant name; category only if still empty)
    const kb = kbMatch(flat)?.entry
    if (!merchant && kb) merchant = kb.merchant

    // 2. history by merchant / description
    if (!categoryId) {
      const hist = historyLookup(history, flatKey(merchant), flat)
      if (hist) {
        categoryId = hist
        confidence = 'high'
        source = 'history'
      }
    }

    // 3. KB hint. An income category is never guessed for money going out
    // ("INTEREST CHARGED" is not interest earned).
    if (!categoryId && kb) {
      const resolved = resolve(kb.hint)
      if (resolved && !(r.amount < 0 && incomeCats.has(resolved))) {
        categoryId = resolved
        confidence = 'low'
        source = 'kb'
      }
    }

    if (!merchant) merchant = cleanMerchant(r.description)

    return { ...r, merchant, categoryId, confidence, source, transfer, include: true }
  })
}

// ---------- rules learned from a reviewed import ----------

/**
 * The rule list after an import: one rule per row whose merchant or category the user
 * set in review, keyed on the statement's own wording so it fires on the next statement.
 * A rule that already exists for the same wording is updated in place. Guesses the user
 * never touched teach nothing.
 */
export function learnRules(rows: CategorizedRow[], existing: ImportRule[], now = Date.now()): ImportRule[] {
  const rules = existing.slice()
  for (const r of rows) {
    if (!r.include || !r.edited) continue
    const merchant = r.merchant.trim()
    if (!r.categoryId && !merchant) continue
    const match = ruleKeyFor(r.description)
    if (!match) continue
    const at = rules.findIndex((x) => flatKey(x.match) === match)
    const rule: ImportRule = { id: at >= 0 ? rules[at].id : newId('rule'), match, categoryId: r.categoryId, merchant: merchant || undefined, createdAt: now }
    if (at >= 0) rules[at] = rule
    else rules.push(rule)
  }
  return rules
}

// ---------- model-assisted fill ----------

/** Rows nothing confident was found for. These are the only rows a model is asked about. */
export function uncertainRows(rows: CategorizedRow[]): CategorizedRow[] {
  return rows.filter((r) => r.include && !r.edited && (!r.categoryId || r.confidence === 'low'))
}

/** The prompt for one batch. Lines are numbered from 0 within the batch. */
export function buildCategorizePrompt(batch: CategorizedRow[], categoryNames: string[]): string {
  return [
    'You categorize bank transactions. Choose the single best category for each line from this exact list:',
    categoryNames.join(', '),
    '',
    'Transactions (index: merchant | description | amount, negative = spent):',
    batch.map((row, i) => `${i}: ${row.merchant} | ${row.description} | ${row.amount}`).join('\n'),
    '',
    'Reply with JSON only: {"assignments":[{"i":<index>,"category":"<one category from the list>"}]}. Use a category only from the list above.',
  ].join('\n')
}

/**
 * Read a model's reply for one batch into row id to category id. An index is accepted
 * only when it is a whole number inside the batch, so a reply can never reach a row
 * that was not asked about, and a category only when it is one of the user's own.
 */
export function readAssignments(reply: unknown, batch: CategorizedRow[], store: Store): Map<string, string> {
  const out = new Map<string, string>()
  const list = (reply as { assignments?: unknown } | null)?.assignments
  if (!Array.isArray(list)) return out
  const byName = new Map(store.categories.map((c) => [c.name.trim().toLowerCase(), c.id]))
  for (const a of list as { i?: unknown; category?: unknown }[]) {
    if (!a || typeof a !== 'object') continue
    const i = typeof a.i === 'string' && /^\d+$/.test(a.i.trim()) ? Number(a.i) : a.i
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= batch.length) continue
    const id = byName.get(String(a.category ?? '').trim().toLowerCase())
    if (id && !out.has(batch[i].id)) out.set(batch[i].id, id)
  }
  return out
}

/**
 * Merge a model's answers into the rows as they are now. A row is updated only when it
 * still has the category it had when the model was asked: anything the user changed
 * while the request was in flight is left exactly as they set it.
 */
export function applyAssignments(current: CategorizedRow[], asked: CategorizedRow[], assignments: Map<string, string>): CategorizedRow[] {
  if (assignments.size === 0) return current
  const before = new Map(asked.map((r) => [r.id, r]))
  return current.map((r) => {
    const categoryId = assignments.get(r.id)
    const was = before.get(r.id)
    if (!categoryId || !was || r.edited || r.categoryId !== was.categoryId) return r
    return { ...r, categoryId, confidence: 'high', source: 'llm' }
  })
}
