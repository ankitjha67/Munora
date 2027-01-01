// Fund-overlap analysis. AMFI/mfapi.in gives us each scheme's category and name
// but not its underlying holdings, so overlap is *estimated*: funds in the same
// category (or tracking the same index) hold largely the same securities. The
// heuristic runs instantly and offline; the AI layer (optional) adds a richer
// read and concrete diversifying alternatives, which we then ground by looking the
// suggested funds up on mfapi.

import { computeReturns, getScheme, isDirectGrowth, navFreshness, searchSchemes } from './mf'
import type { MfReturns, MfScheme } from './mf'
import { todayISO } from './dates'

export type AssetClass = 'equity' | 'debt' | 'hybrid' | 'commodity' | 'intl' | 'other'

export interface OverlapFund {
  code: number
  name: string
  fundHouse: string
  category: string
  bucket: string
  bucketLabel: string
  assetClass: AssetClass
  /** The share index a passive fund tracks, when it is one we recognise. */
  indexKey?: string
  /** A strategy built on that index ("equal weight", "value 20"); unset for a plain tracker. */
  indexVariant?: string
  returns: MfReturns
}

const BUCKETS: { key: string; label: string; assetClass: AssetClass; re: RegExp }[] = [
  { key: 'index', label: 'Index / ETF', assetClass: 'equity', re: /index|etf|nifty|sensex/i },
  { key: 'largecap', label: 'Large cap', assetClass: 'equity', re: /large\s*cap/i },
  { key: 'largemid', label: 'Large & mid cap', assetClass: 'equity', re: /large\s*&?\s*mid|large and mid/i },
  { key: 'midcap', label: 'Mid cap', assetClass: 'equity', re: /mid\s*cap/i },
  { key: 'smallcap', label: 'Small cap', assetClass: 'equity', re: /small\s*cap/i },
  { key: 'flexi', label: 'Flexi cap', assetClass: 'equity', re: /flexi\s*cap/i },
  { key: 'multicap', label: 'Multi cap', assetClass: 'equity', re: /multi\s*cap/i },
  { key: 'elss', label: 'ELSS (tax saver)', assetClass: 'equity', re: /elss|tax\s*saver/i },
  { key: 'focused', label: 'Focused', assetClass: 'equity', re: /focus/i },
  { key: 'value', label: 'Value / contra', assetClass: 'equity', re: /value|contra|dividend yield/i },
  { key: 'sectoral', label: 'Sectoral / thematic', assetClass: 'equity', re: /sector|thematic|banking|pharma|technology|infra|consumption|energy|fmcg|healthcare/i },
  { key: 'intl', label: 'International', assetClass: 'intl', re: /internat|global|us equity|nasdaq|greater china|overseas|world/i },
  { key: 'gold_silver', label: 'Gold and silver', assetClass: 'commodity', re: /gold.*silver|silver.*gold/i },
  { key: 'silver', label: 'Silver', assetClass: 'commodity', re: /silver/i },
  { key: 'gold', label: 'Gold', assetClass: 'commodity', re: /gold/i },
  { key: 'balanced_adv', label: 'Balanced advantage', assetClass: 'hybrid', re: /balanced advantage|dynamic asset/i },
  { key: 'multi_asset', label: 'Multi asset', assetClass: 'hybrid', re: /multi\s*-?\s*asset/i },
  { key: 'arbitrage', label: 'Arbitrage', assetClass: 'hybrid', re: /arbitrage/i },
  { key: 'equity_savings', label: 'Equity savings', assetClass: 'hybrid', re: /equity savings/i },
  { key: 'hybrid_agg', label: 'Aggressive hybrid', assetClass: 'hybrid', re: /aggressive hybrid/i },
  { key: 'hybrid_cons', label: 'Conservative hybrid', assetClass: 'hybrid', re: /conservative hybrid/i },
  { key: 'liquid', label: 'Liquid / money market', assetClass: 'debt', re: /liquid|money market|overnight|ultra short/i },
  { key: 'gilt', label: 'Gilt / govt debt', assetClass: 'debt', re: /gilt|government|g-sec|constant maturity/i },
  { key: 'debt', label: 'Debt / bond', assetClass: 'debt', re: /debt|bond|income|duration|corporate|credit|banking and psu|floater|dynamic bond/i },
]

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * A scheme name without the name it used to have. "(erstwhile X Conservative Plan)" or
 * "(Formerly Known as X Blue Chip Fund)" describes another fund, and must not be read
 * as what this one holds.
 */
const currentName = (name: string) => name.replace(/\(\s*(erstwhile|formerly|earlier)\b[^)]*\)?/gi, ' ')

// Share indices that the scoring below knows something about: which of them hold the same
// companies, and what kind of fund each stands in for. Each pattern covers the whole index
// name, so "Nifty 50" does not also claim "Nifty 500" or "Nifty 50:50". Order matters: the
// longer names come first, and whatever follows the match is read as a variant of that
// index (so "Nifty Midcap 50" is a part of the mid-cap index, not a copy of the Midcap
// 150). Every other index is told apart by its own name: see namedIndex.
const INDEX_PATTERNS: [key: string, re: RegExp][] = [
  ['niftynext50', /nifty\s*next\s*50(?![\d:])/],
  // The BSE 500, the BSE 1000 and the two "total market" indices hold the Nifty 500's
  // companies, which carry all but a few per cent of their weight. The BSE 100 is the
  // Nifty 100 likewise.
  ['nifty500', /(nifty|bse)\s*500(?![\d:])|bse\s*1000(?![\d:])|(nifty|bse)\s*total\s*market/],
  ['nifty100', /(nifty|bse)\s*100(?![\d:])/],
  // Older funds say just "Nifty Index Fund" for the Nifty 50.
  ['nifty50', /nifty\s*50(?![\d:])|\bnifty(?= index\b)/],
  ['sensex', /sensex/],
  ['largemidcap250', /large\s*midcap\s*250(?![\d:])/],
  ['midcap150', /midcap\s*150(?![\d:])/],
  ['midcap150', /nifty\s*midcap/],
  ['smallcap250', /smallcap\s*250(?![\d:])/],
  ['smallcap250', /nifty\s*smallcap/],
  ['niftybank', /bank\s*nifty|nifty\s*bank\b/],
  ['niftyit', /nifty\s*it\b/],
  ['nasdaq100', /nasdaq[\s-]*100/],
  ['sp500', /s&p\s*500|\bsp 500/],
]

/** Where an index name stops and the rest of the scheme name begins. */
const AFTER_INDEX = /\b(index|etf|fund|plan|fof|bees|exchange|direct|regular|growth)\b|[-(,]/

/** Who publishes an index. In a scheme name, the name of the index starts with one of these. */
const INDEX_PUBLISHER = /\b(nifty|bse|s&p|msci|nasdaq|nyse|ftse|hang seng)/
/** As AFTER_INDEX, but a hyphen does not end the name: "Low-Volatility", "Ex-Bank". */
const AFTER_INDEX_NAME = /\b(index|etf|funds?|plan|fof|bees|exchange|direct|regular|growth|idcw|payout|reinvestment|option|passive|active|omni)\b|[(,]/

const lettersAndDigits = (s: string) => s.replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '')

/**
 * The index a passive fund names, written one way, for the hundreds of sector, theme
 * and strategy indices that have no pattern above: "niftypsubank" for "Kotak Nifty PSU
 * Bank ETF" and for "Nippon India ETF Nifty PSU Bank BeES". Fund houses differ in
 * spacing, hyphens, "&" and a plural ("Capital Market", "Capital Markets"), so none of
 * those count.
 */
function namedIndex(n: string): string | undefined {
  const m = INDEX_PUBLISHER.exec(n)
  if (!m) return undefined
  const rest = n.slice(m.index)
  const end = AFTER_INDEX_NAME.exec(rest)
  const key = lettersAndDigits(end ? rest.slice(0, end.index) : rest)
  // The publisher with nothing after it ("Hang Seng BeES") names no index we can compare.
  if (key.length <= lettersAndDigits(m[0]).length) return undefined
  return key.replace(/s$/, '')
}

/**
 * Which share index a scheme tracks, and whether it is the index itself or a strategy
 * built on it. "Nifty 50 Equal Weight" and "Nifty 500 Value 50" hold a re-weighted or
 * partial version of their index, so they are a variant, not a copy. "Sensex Next 30"
 * holds the shares that come after the Sensex, so it is a different index altogether.
 */
function indexOf(name: string): { key: string; variant: string } | undefined {
  const n = squash(currentName(name))
  for (const [key, re] of INDEX_PATTERNS) {
    const m = re.exec(n)
    if (!m) continue
    const rest = n.slice(m.index + m[0].length)
    const stop = AFTER_INDEX.exec(rest)
    const variant = (stop ? rest.slice(0, stop.index) : rest).trim()
    if (variant.startsWith('next')) return { key: `${key} ${variant}`, variant: '' }
    return { key, variant }
  }
  const named = namedIndex(n)
  return named ? { key: named, variant: '' } : undefined
}

/** Indices of foreign markets: no meaningful overlap with Indian equity. */
const FOREIGN_INDEX = new Set(['nasdaq100', 'sp500'])

// What a scheme holds, read from its name, for the wrapper categories that do not say:
// index funds, exchange traded funds and funds of funds can each hold shares, bonds,
// metals or foreign markets.
// "Nifty Commodities" is not here on purpose: that index holds shares of companies
// that produce commodities, so a fund tracking it is an equity fund.
const HOLDS_METAL = /\b(gold|silver)\b/
const HOLDS_SHARES = /large\s*&?\s*mid|midcap|smallcap|large\s*cap|nifty\s*(50|100|200|500)(?![\d:])|sensex|\bequity\b/
const HOLDS_FOREIGN = /overseas|international|\bglobal\b|nasdaq|s&p\s*500|\bnyse\b|fang\+?|hang seng|(^|[^a-z])(us|u\.s\.?|usa)([^a-z]|$)|america|europe|japan|china|taiwan|korea|brazil|\basian?\b|\basean\b|emerging markets?|\beafe\b|developed markets?/
const HOLDS_DEBT = /\b(bonds?|sdl|gilt|g-?sec|t-?bills?|treasury|liquid|overnight|money market|debt|1d rate|crisil ibx|aaa|income|duration|floater|floating rate|fixed (term|maturity)|fmp|interval)\b/
const HOLDS_MIX = /multi\s*-?\s*asset|asset allocat|balanced|hybrid|aggressive|conservative|moderate|dynamic|life ?stage|life ?cycle/

/** AMFI's category wordings before 2018, still carried by old schemes. */
const LEGACY: Record<string, AssetClass> = {
  income: 'debt', liquid: 'debt', gilt: 'debt', 'money market': 'debt', idf: 'debt', 'floating rate': 'debt', 'assured return': 'debt',
  growth: 'equity', elss: 'equity',
  balanced: 'hybrid',
}

/**
 * The asset class a scheme belongs to. AMFI's `scheme_category` names the family for
 * most schemes, and that is resolved first because bucket keywords are ambiguous across
 * families: a "Banking and PSU Debt Fund" would otherwise match the equity sectoral
 * pattern on "banking". The feed carries two wordings of each family ("Debt Scheme" and
 * "Income/Debt Oriented Schemes", "Other Scheme - Index Funds" and "Index Funds - Equity
 * Funds"), and both are accepted.
 *
 * Index funds, ETFs and funds of funds are wrappers, so for those the name decides: a
 * gold fund of funds is gold and a bond index fund is debt, not equity.
 */
function familyOf(category: string, name: string): AssetClass | undefined {
  const c = squash(category)
  // "Income" in a name normally means a debt fund, but an IDCW option spells out
  // "Income Distribution cum Capital Withdrawal" whatever the fund holds.
  const n = squash(currentName(name)).replace(/income distribution( cum)?( capital)?( withdrawal)?/g, ' ')
  if (/^(debt schemes?|income\/debt oriented schemes?)\b/.test(c)) return 'debt'
  if (/^hybrid schemes?\b/.test(c) || /^life cycle/.test(c)) return 'hybrid'
  // A fund filed under equity can still invest abroad ("US Bluechip Equity Fund").
  if (/^equity schemes?\b/.test(c)) return HOLDS_FOREIGN.test(n) ? 'intl' : 'equity'
  if (c in LEGACY) return LEGACY[c]
  if (/overseas/.test(c)) return 'intl'
  if (/solution oriented|retirement|children/.test(c)) {
    if (/hybrid|conservative|moderate|balanced|income generation|savings plan/.test(n)) return 'hybrid'
    return /\bdebt\b/.test(n) ? 'debt' : 'equity'
  }
  if (/\b(gold|silver) etf/.test(c)) return 'commodity'
  if (/debt funds?$|debt etf/.test(c)) return 'debt'
  if (/hybrid funds?$|hybrid etf/.test(c)) return 'hybrid'

  // What is left is a wrapper, or a category that says nothing, so the name decides.
  // A mix is checked first because a multi-asset fund names the things it mixes.
  if (HOLDS_MIX.test(n)) return 'hybrid'
  // Before the "equity" wrappers: the feed files a few gold and silver ETFs there.
  if (HOLDS_METAL.test(n)) return 'commodity'
  if (HOLDS_FOREIGN.test(n)) return 'intl'
  if (/equity funds?$|equity etf/.test(c)) return 'equity'
  // Shares and bonds in one index ("LargeMidcap 250 plus G-Sec 70:30") is a mix too.
  if (HOLDS_DEBT.test(n)) return HOLDS_SHARES.test(n) ? 'hybrid' : 'debt'
  if (/index|etf|fof|fund of funds?/.test(c) || /index|etf|nifty|sensex|\bbse\b|equity|fund of funds?|\bfof\b/.test(n)) return 'equity'
  return undefined
}

/** Generic bucket used when the family is known but no specific bucket matched. */
const FAMILY_FALLBACK: Record<string, { bucket: string; label: string }> = {
  debt: { bucket: 'debt', label: 'Debt / bond' },
  hybrid: { bucket: 'hybrid', label: 'Hybrid' },
  equity: { bucket: 'equity_other', label: 'Other equity' },
  commodity: { bucket: 'commodity', label: 'Commodities' },
  intl: { bucket: 'intl', label: 'International' },
}

function classify(category: string, name: string): { bucket: string; label: string; assetClass: AssetClass } {
  const hay = `${category} ${currentName(name)}`
  const family = familyOf(category, name)
  // Only consider buckets belonging to the scheme's own family when we know it.
  for (const b of BUCKETS) {
    if (family && b.assetClass !== family) continue
    if (b.re.test(hay)) return { bucket: b.key, label: b.label, assetClass: b.assetClass }
  }
  if (family) {
    const f = FAMILY_FALLBACK[family]
    return { bucket: f.bucket, label: f.label, assetClass: family }
  }
  // Unknown family: fall back to matching any bucket by keyword.
  for (const b of BUCKETS) if (b.re.test(hay)) return { bucket: b.key, label: b.label, assetClass: b.assetClass }
  return { bucket: 'other', label: category || 'Other', assetClass: 'other' }
}

export function toOverlapFund(s: MfScheme): OverlapFund {
  const name = s.meta.scheme_name
  const category = s.meta.scheme_category || ''
  let { bucket, label, assetClass } = classify(category, name)
  // Only a fund that holds shares can be a copy of a share index. A bond or hybrid
  // fund whose name happens to mention one is not.
  const index = assetClass === 'equity' || assetClass === 'intl' ? indexOf(name) : undefined
  // A fund tracking a foreign index is international exposure, whatever AMFI files
  // it under, so it must not be compared as if it held Indian equity.
  if (index && FOREIGN_INDEX.has(index.key)) {
    assetClass = 'intl'
    label = 'International index'
    bucket = 'intl_index'
  }
  return {
    code: s.meta.scheme_code,
    name,
    fundHouse: s.meta.fund_house,
    category,
    bucket,
    bucketLabel: label,
    assetClass,
    indexKey: index?.key,
    indexVariant: index?.variant || undefined,
    returns: computeReturns(s),
  }
}

// Pairwise overlap between equity buckets (0..1). Symmetric, so lookups sort the
// two bucket keys; the table below is normalized the same way at load time rather
// than relying on every literal being written in sorted order (half of them were
// not, which silently dropped those pairs to the generic default).
const EQUITY_PAIR_RAW: Record<string, number> = {
  'largecap|largecap': 0.8, 'largecap|index': 0.72, 'largecap|flexi': 0.6, 'largecap|multicap': 0.58,
  'largecap|largemid': 0.55, 'largecap|elss': 0.55, 'largecap|focused': 0.55, 'largecap|value': 0.5,
  // SEBI's size bands keep these apart: a large-cap fund holds at least 80% in the 100
  // largest companies, a mid-cap fund at least 65% in the next 150, and a small-cap fund
  // at least 65% in the ones after that.
  'largecap|midcap': 0.15, 'largecap|smallcap': 0.1, 'index|midcap': 0.15, 'index|smallcap': 0.1,
  'index|flexi': 0.55, 'index|multicap': 0.55, 'index|largemid': 0.5, 'index|elss': 0.5,
  'flexi|flexi': 0.78, 'flexi|multicap': 0.72, 'flexi|elss': 0.62, 'flexi|largemid': 0.6, 'flexi|focused': 0.6, 'flexi|value': 0.5,
  'multicap|multicap': 0.78, 'multicap|largemid': 0.62, 'multicap|elss': 0.6,
  'largemid|largemid': 0.72, 'largemid|midcap': 0.55, 'largemid|elss': 0.5,
  'midcap|midcap': 0.8, 'midcap|smallcap': 0.35, 'midcap|flexi': 0.42, 'midcap|multicap': 0.45, 'midcap|largemid': 0.55,
  'smallcap|smallcap': 0.78, 'smallcap|flexi': 0.3, 'smallcap|multicap': 0.32,
  'elss|elss': 0.7, 'focused|focused': 0.6, 'value|value': 0.65,
  'sectoral|sectoral': 0.4, 'sectoral|largecap': 0.25, 'sectoral|flexi': 0.25, 'sectoral|index': 0.25,
}

const pairKey = (a: string, b: string) => [a, b].sort().join('|')
const symmetric = (raw: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(raw).map(([k, v]) => [pairKey(...(k.split('|') as [string, string])), v]))
const EQUITY_PAIR = symmetric(EQUITY_PAIR_RAW)

// Two different indices that share a good part of their holdings. Any two that are not
// listed here are taken to share little. The longer names are the ones namedIndex gives.
const INDEX_PAIR = symmetric({
  // The Nifty 50, the Sensex and the Nifty 100 are the same largest companies, and those
  // carry a bit over half of the Nifty 500's weight.
  'nifty50|sensex': 0.85, 'nifty50|nifty100': 0.85, 'nifty100|sensex': 0.85,
  'nifty500|nifty50': 0.6, 'nifty500|sensex': 0.6, 'nifty500|nifty100': 0.6,
  // The LargeMidcap 250 is half the Nifty 100 and half the Midcap 150, by weight.
  'largemidcap250|nifty500': 0.6, 'largemidcap250|nifty100': 0.5, 'largemidcap250|midcap150': 0.5,
  'largemidcap250|nifty50': 0.4, 'largemidcap250|sensex': 0.4,
  // MSCI India is the large and mid-cap companies: about 85% of the market by value.
  'msciindia|nifty100': 0.85, 'msciindia|nifty500': 0.85, 'msciindia|nifty50': 0.6, 'msciindia|sensex': 0.6,
  // The four largest private banks dominate both of these, and drug makers both of those.
  'niftybank|niftyprivatebank': 0.7, 'niftyhealthcare|niftypharma': 0.7,
  // Nearly every Nasdaq 100 company is in the S&P 500, at close to half its weight. The
  // ten FANG+ companies are the largest of the Nasdaq 100, at close to half of its.
  'nasdaq100|sp500': 0.45, 'nasdaq100|nysefang': 0.45,
})

/** An index name without its publisher: the BSE and the NSE each have a "PSU Bank" index. */
const unbranded = (indexKey: string) => indexKey.replace(/^(nifty|bse)/, '')

// What an index fund stands in for when it is compared with a fund that is not a copy
// of an index. The "index" rows of the table above describe the broad large-cap and
// whole-market indices. A mid-cap index is a mid-cap fund, and an index of one sector,
// theme or strategy is a narrow slice of the market, as a sectoral fund is.
const INDEX_STYLE: Record<string, string> = {
  nifty50: 'index', sensex: 'index', nifty100: 'index', nifty500: 'index',
  largemidcap250: 'largemid', midcap150: 'midcap', smallcap250: 'smallcap',
}
const styleOf = (f: OverlapFund) => (f.bucket === 'index' ? (f.indexKey && INDEX_STYLE[f.indexKey]) || 'sectoral' : f.bucket)

/** Estimated holdings overlap between two funds, 0 (none) to 1 (nearly identical). */
export function estimateOverlap(a: OverlapFund, b: OverlapFund): number {
  if (a.code === b.code) return 1
  // Shares, bonds, metals and foreign markets are different holdings, whatever index
  // family a name mentions.
  if (a.assetClass !== b.assetClass) return 0.04
  if (a.indexKey && b.indexKey) {
    const va = a.indexVariant ?? ''
    const vb = b.indexVariant ?? ''
    if (a.indexKey === b.indexKey) {
      // Funds tracking the same index are effectively the same portfolio. A strategy
      // built on it holds the same shares in other proportions, or only some of them,
      // and two different strategies have less in common still.
      if (va === vb) return 0.97
      return va && vb ? 0.4 : 0.6
    }
    // The same sector or theme from the other index publisher is much the same companies.
    const score = INDEX_PAIR[pairKey(a.indexKey, b.indexKey)] ?? (unbranded(a.indexKey) === unbranded(b.indexKey) ? 0.8 : 0.15)
    return va || vb ? Math.min(score, 0.5) : score
  }
  if (a.assetClass === 'commodity') {
    if (a.bucket === b.bucket) return 0.9 // the same metal is the same holding
    // A fund holding both metals shares about half with a fund holding one of them.
    if (a.bucket === 'gold_silver' || b.bucket === 'gold_silver') return 0.5
    // Gold and silver are different assets, however alike the funds look.
    return a.bucket === 'commodity' || b.bucket === 'commodity' ? 0.2 : 0.05
  }
  if (a.assetClass === 'intl') return a.bucket === b.bucket ? 0.6 : 0.2
  if (a.assetClass === 'debt') return a.bucket === b.bucket ? 0.6 : 0.4
  if (a.assetClass === 'hybrid') return a.bucket === b.bucket ? 0.6 : 0.4
  if (a.assetClass === 'equity') {
    const sa = styleOf(a)
    const sb = styleOf(b)
    const key = pairKey(sa, sb)
    if (EQUITY_PAIR[key] !== undefined) return EQUITY_PAIR[key]
    return sa === sb ? 0.75 : 0.4 // same/other equity default
  }
  return a.bucket === b.bucket ? 0.6 : 0.2
}

export interface OverlapPair {
  a: OverlapFund
  b: OverlapFund
  score: number
}

export function overlapPairs(funds: OverlapFund[]): OverlapPair[] {
  const pairs: OverlapPair[] = []
  for (let i = 0; i < funds.length; i++) for (let j = i + 1; j < funds.length; j++) pairs.push({ a: funds[i], b: funds[j], score: estimateOverlap(funds[i], funds[j]) })
  return pairs.sort((x, y) => y.score - x.score)
}

export const overlapLabel = (s: number) => (s >= 0.8 ? 'Very high' : s >= 0.6 ? 'High' : s >= 0.4 ? 'Moderate' : s >= 0.2 ? 'Low' : 'Minimal')

/** Instant, offline read: redundant pairs and category concentration. */
/** An asset class as a sentence names it. */
const CLASS_WORDS: Partial<Record<AssetClass, string>> = { commodity: 'commodities', intl: 'international' }

export function overlapInsights(funds: OverlapFund[], pairs: OverlapPair[]): string[] {
  const out: string[] = []
  const high = pairs.filter((p) => p.score >= 0.6)
  if (high.length === 0) out.push('No strongly overlapping pairs. Your funds look reasonably diversified across categories.')
  else if (high.length === 1) out.push('1 fund pair likely holds most of the same securities (60%+ estimated overlap). Holding both adds cost and concentration without extra diversification.')
  else out.push(`${high.length} fund pairs likely hold most of the same securities (60%+ estimated overlap). Holding both funds of such a pair adds cost and concentration without extra diversification.`)

  const byBucket = new Map<string, OverlapFund[]>()
  for (const f of funds) {
    const arr = byBucket.get(f.bucketLabel)
    if (arr) arr.push(f)
    else byBucket.set(f.bucketLabel, [f])
  }
  for (const [label, list] of byBucket) if (list.length >= 2) out.push(`${list.length} funds in "${label}": ${list.map((f) => shortName(f.name)).join(', ')}.`)

  const classes = new Set(funds.map((f) => f.assetClass))
  const missing = (['equity', 'debt', 'hybrid', 'commodity', 'intl'] as AssetClass[]).filter((c) => !classes.has(c))
  if (missing.length) out.push(`Not represented: ${missing.map((c) => CLASS_WORDS[c] ?? c).join(', ')}. Another asset class is the most reliable way to cut overlap.`)
  return out
}

/**
 * " - Direct Plan" or " - Regular Plan" and all that follows it. In the live feed that
 * is always the option: growth, a payout and how often, bonus, unclaimed amounts.
 */
const PLAN_AND_AFTER = /\s*-\s*(direct|regular)\s+plan\b.*$/i
/** The same at the end of a name that marks the plan less clearly: " Direct Growth". */
const PLAN_TAIL = /\s*-?\s*(direct|regular)\s*(plan)?\s*-?\s*\(?(growth|idcw|dividend|payout|reinvest.*)?\)?(\s+option)*\s*$/i
/** The option alone, as older schemes with no plan in their name have it: " - Growth". */
const GROWTH_TAIL = /\s*-\s*\(?growth\)?(\s+option)*\s*$/i

/**
 * A scheme's name without the plan and option it ends with, for labels and lists. A
 * "Plan" that is left is part of the name: "HDFC Retirement Fund - Equity Plan" is a
 * portfolio of its own.
 */
export function shortName(name: string): string {
  return name.replace(PLAN_AND_AFTER, '').replace(PLAN_TAIL, '').replace(GROWTH_TAIL, '').replace(/[\s-]+$/, '').trim()
}

// ---------------- AI layer ----------------

export interface AiAlternative {
  name: string
  category: string
  why: string
}
export interface AiOverlap {
  assessment: string
  redundancies: { funds: string[]; overlap: string; why: string }[]
  concentration: string
  alternatives: AiAlternative[]
}

export function overlapAiPrompt(funds: OverlapFund[]): string {
  const list = funds
    .map((f, i) => `${i + 1}. ${f.name} | house: ${f.fundHouse} | category: ${f.category || f.bucketLabel} | 1Y: ${f.returns.r1y !== undefined ? (f.returns.r1y * 100).toFixed(1) + '%' : 'n/a'} | 3Y: ${f.returns.r3y !== undefined ? (f.returns.r3y * 100).toFixed(1) + '%' : 'n/a'}`)
    .join('\n')
  return [
    'You are a mutual-fund portfolio analyst. Analyze holdings overlap across the funds a family holds and suggest how to diversify.',
    'These are Indian mutual funds (AMFI). You do not have their exact holdings, so estimate overlap from category, mandate and typical top holdings.',
    '',
    'Funds:',
    list,
    '',
    'Return JSON only, no prose, in exactly this shape:',
    '{',
    '  "assessment": "2-3 sentence overall read of how diversified vs overlapping this set is",',
    '  "redundancies": [{"funds": ["<fund name>", "<fund name>"], "overlap": "high|moderate|low", "why": "one line"}],',
    '  "concentration": "one or two lines on category/sector/asset-class concentration risk",',
    '  "alternatives": [{"name": "<a specific, real, well-known Indian fund or index fund to add or switch to>", "category": "<its category>", "why": "how it reduces overlap or fills a gap"}]',
    '}',
    'Give 3 to 5 alternatives that genuinely reduce overlap (e.g. a different asset class, market cap, or a low-cost index fund). Prefer Direct-Growth plans. Keep every string short.',
  ].join('\n')
}

const asText = (v: unknown): string => {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return v.map(asText).filter(Boolean).join(' ')
  if (v && typeof v === 'object') return Object.values(v).map(asText).filter(Boolean).join(' ')
  return ''
}
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v])

/** No more alternatives than this are shown or looked up, whatever the model sends. */
const MAX_ALTERNATIVES = 6

/** Shown when the model's reply cannot be used, whether it is not JSON or JSON of another shape. */
export const AI_UNREADABLE = 'The model replied, but not in the format this analysis needs. Run it again, or pick another model in Settings.'

/**
 * Turn whatever the model replied into the shape the page renders. Models drift from
 * the requested JSON in small ways (a single string where a list was asked for, an
 * object where a sentence was, a missing field), and none of that should break the
 * page. A reply with nothing usable in it is an error the user can act on.
 */
export function normalizeAiOverlap(raw: unknown): AiOverlap {
  const unusable = new Error(AI_UNREADABLE)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw unusable
  const r = raw as Record<string, unknown>

  const redundancies: AiOverlap['redundancies'] = []
  for (const item of asList(r.redundancies)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const it = item as Record<string, unknown>
    const funds = asList(it.funds).map(asText).filter(Boolean)
    const why = asText(it.why)
    if (funds.length === 0 && !why) continue
    // The level alone ("high"): the page adds the word "overlap" itself.
    redundancies.push({ funds, overlap: asText(it.overlap).toLowerCase().replace(/\s*overlap\.?$/, ''), why })
  }

  const alternatives: AiAlternative[] = []
  for (const item of asList(r.alternatives)) {
    const it = (item && typeof item === 'object' && !Array.isArray(item) ? item : { name: item }) as Record<string, unknown>
    const name = asText(it.name)
    if (name) alternatives.push({ name, category: asText(it.category), why: asText(it.why) })
  }

  const out: AiOverlap = { assessment: asText(r.assessment), redundancies, concentration: asText(r.concentration), alternatives: alternatives.slice(0, MAX_ALTERNATIVES) }
  if (!out.assessment && !out.concentration && redundancies.length === 0 && alternatives.length === 0) throw unusable
  return out
}

/**
 * What the page says after the fund names of one redundancy, such as ": high overlap.
 * Both hold the same large companies." Reads as a sentence whichever parts the model
 * left out, and stands alone when it named no funds.
 */
export function redundancyNote(r: AiOverlap['redundancies'][number]): string {
  const level = r.overlap ? `${r.overlap} overlap.` : ''
  if (r.funds.length === 0) return [level && level[0].toUpperCase() + level.slice(1), r.why].filter(Boolean).join(' ')
  return `${level ? `: ${level}` : '.'}${r.why ? ` ${r.why}` : ''}`
}

export interface AltDetail extends AiAlternative {
  code?: number
  matchedName?: string
  fundHouse?: string
  returns?: MfReturns
}

/** How many search hits to try for one suggestion before leaving it unmatched. */
const MAX_TRIES = 4

/**
 * Ground each AI-suggested alternative by finding it on mfapi and attaching real data.
 * Search returns schemes that merged or wound up years ago next to live ones, often
 * first, so hits are tried in order (Direct-Growth plans before the rest) until one
 * still publishes a NAV. A suggestion with no live match, or whose lookup fails, is
 * returned as the model wrote it, without figures. Never rejects.
 */
export async function enrichAlternatives(alts: AiAlternative[], today: string = todayISO()): Promise<AltDetail[]> {
  return Promise.all(
    alts.map(async (alt): Promise<AltDetail> => {
      const results = await searchSchemes(alt.name).catch(() => [])
      const ordered = [...results.filter((r) => isDirectGrowth(r.schemeName)), ...results.filter((r) => !isDirectGrowth(r.schemeName))]
      for (const hit of ordered.slice(0, MAX_TRIES)) {
        // A hit that fails to load is passed over; the next one may be the live scheme.
        const scheme = await getScheme(hit.schemeCode).catch(() => null)
        if (!scheme) continue
        const returns = computeReturns(scheme)
        if (navFreshness(returns.latestDate, returns.latestDate, today) === 'stopped') continue
        return { ...alt, code: hit.schemeCode, matchedName: scheme.meta.scheme_name, fundHouse: scheme.meta.fund_house, returns }
      }
      return { ...alt }
    }),
  )
}
