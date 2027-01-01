// Holdings: positions inside investment and retirement accounts, marked to live prices.
//
// A holding's value reaches net worth the same way a manual valuation does: by writing
// the account's balance point for the current month. Selectors, Household, Goals and
// the net-worth chart then pick it up with no special cases, and the point stays behind
// as history when the month rolls over. There is deliberately no second "portfolio
// value" that could disagree with the account balance.

import type { Account, AccountType, Holding, HoldingKind, MetalUnit, PricedKind, RecurringInvestment, Store } from './types'
import { fxConvert, hasRate } from './fx'
import { monthKey, todayISO } from './dates'
import { upsertBalancePoint } from './balances'
import { roundMoney } from './money'
import type { InstrumentRef, Quote } from './quotes'
import { quoteKey } from './quotes'

export const GRAMS_PER_TROY_OUNCE = 31.1034768

export const UNIT_GRAMS: Record<MetalUnit, number> = { g: 1, kg: 1000, oz: GRAMS_PER_TROY_OUNCE, tola: 11.6638038 }

export const METAL_UNITS: { key: MetalUnit; label: string }[] = [
  { key: 'g', label: 'grams' },
  { key: 'oz', label: 'troy ounces' },
  { key: 'tola', label: 'tola' },
  { key: 'kg', label: 'kilograms' },
]

/** Fineness as a fraction of pure metal. Jewellery is usually 22 or 18 karat. */
export const PURITIES: { label: string; value: number }[] = [
  { label: '24K (pure, 999)', value: 1 },
  { label: '22K (916)', value: 22 / 24 },
  { label: '18K (750)', value: 18 / 24 },
  { label: '14K (585)', value: 14 / 24 },
]

export const KIND_LABEL: Record<HoldingKind, string> = {
  security: 'Stocks & funds',
  crypto: 'Crypto',
  metal: 'Gold & metals',
  mf: 'Mutual funds (India)',
  cash: 'Cash',
}

export const KIND_COLOR: Record<HoldingKind, string> = {
  security: '#3B82F6',
  crypto: '#F59E0B',
  metal: '#EAB308',
  mf: '#8B5CF6',
  cash: '#10B981',
}

/** Account types that can hold positions. */
export const HOLDING_ACCOUNT_TYPES: AccountType[] = ['investment', 'retirement']

const isPrice = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0

export const isPriced = (h: Holding): h is Holding & { kind: PricedKind } => h.kind !== 'cash'

/** What one unit of the holding costs to price: troy ounces of pure metal, else 1. */
export function unitFactor(h: Pick<Holding, 'kind' | 'unit' | 'purity'>): number {
  if (h.kind !== 'metal') return 1
  return (UNIT_GRAMS[h.unit ?? 'g'] / GRAMS_PER_TROY_OUNCE) * (h.purity ?? 1)
}

/** Price of one unit as the holding counts them (per gram of 22K gold, per share). */
export function unitPrice(h: Holding): number | undefined {
  if (h.kind === 'cash') return 1
  return isPrice(h.price) ? h.price * unitFactor(h) : undefined
}

/** Market value in the holding's own currency, or undefined when it has no price. */
export function marketValue(h: Holding): number | undefined {
  if (h.kind === 'cash') return h.quantity
  const p = unitPrice(h)
  return p === undefined ? undefined : h.quantity * p
}

/** Convert between currencies, or undefined when no rate is known. Never a wrong number. */
export function convert(amount: number, from: string, to: string, s: Store): number | undefined {
  if (from === to) return amount
  if (!hasRate(from, s.fx) || !hasRate(to, s.fx)) return undefined
  return fxConvert(amount, from, to, s.fx)
}

export type HoldingIssue = 'no-price' | 'no-rate'

export interface HoldingRow {
  holding: Holding
  account: Account
  unitPrice?: number
  /** In the holding's own currency. */
  value?: number
  cost?: number
  gain?: number
  gainPct?: number
  dayChange?: number
  dayChangePct?: number
  /** In the base currency; undefined without a price or an FX rate. */
  valueBase?: number
  gainBase?: number
  dayChangeBase?: number
  /** Why the holding has no base value, when it has none. */
  issue?: HoldingIssue
  /** Share of the valued portfolio, 0..1. */
  weight: number
}

export interface PortfolioTotals {
  /** Base-currency value of every holding that could be valued. */
  value: number
  /** Cost and gain cover only holdings that have both a value and a cost basis. */
  cost: number
  gain: number
  gainPct?: number
  dayChange: number
  dayChangePct?: number
  count: number
  /** Holdings left out of `value` because they have no price or no FX rate. */
  unvalued: number
  /** Oldest price among live-priced holdings, epoch ms. */
  oldestPriceAt?: number
}

export interface Portfolio {
  rows: HoldingRow[]
  totals: PortfolioTotals
  /** Base value by kind and by account, for allocation charts. */
  byKind: Map<HoldingKind, number>
  byAccount: Map<string, number>
}

/**
 * Value every holding whose account is in `s` (so a profile-scoped store yields that
 * person's portfolio). Holdings in hidden accounts are listed but not totalled, the
 * same rule net worth follows.
 */
export function portfolio(s: Store): Portfolio {
  const accounts = new Map(s.accounts.map((a) => [a.id, a]))
  const base = s.settings.currencyCode
  const rows: HoldingRow[] = []
  const byKind = new Map<HoldingKind, number>()
  const byAccount = new Map<string, number>()
  const totals: PortfolioTotals = { value: 0, cost: 0, gain: 0, dayChange: 0, count: 0, unvalued: 0 }
  let prevValue = 0

  for (const h of s.holdings ?? []) {
    const account = accounts.get(h.accountId)
    if (!account) continue
    const row: HoldingRow = { holding: h, account, weight: 0, unitPrice: unitPrice(h) }
    const value = marketValue(h)
    row.value = value
    row.cost = h.costBasis
    if (value !== undefined && isPrice(h.costBasis)) {
      row.gain = value - h.costBasis
      row.gainPct = row.gain / h.costBasis
    }
    if (value !== undefined && h.kind !== 'cash' && isPrice(h.price) && isPrice(h.prevClose)) {
      row.dayChange = h.quantity * unitFactor(h) * (h.price - h.prevClose)
      row.dayChangePct = h.price / h.prevClose - 1
    }

    if (value === undefined) row.issue = 'no-price'
    else {
      row.valueBase = convert(value, h.currency, base, s)
      if (row.valueBase === undefined) row.issue = 'no-rate'
      if (row.gain !== undefined) row.gainBase = convert(row.gain, h.currency, base, s)
      if (row.dayChange !== undefined) row.dayChangeBase = convert(row.dayChange, h.currency, base, s)
    }
    rows.push(row)

    if (account.hidden) continue
    totals.count++
    if (row.valueBase === undefined) {
      totals.unvalued++
      continue
    }
    totals.value += row.valueBase
    byKind.set(h.kind, (byKind.get(h.kind) ?? 0) + row.valueBase)
    byAccount.set(account.id, (byAccount.get(account.id) ?? 0) + row.valueBase)
    if (row.gainBase !== undefined && row.cost !== undefined) {
      totals.gain += row.gainBase
      totals.cost += row.valueBase - row.gainBase
    }
    if (row.dayChangeBase !== undefined) {
      totals.dayChange += row.dayChangeBase
      prevValue += row.valueBase - row.dayChangeBase
    }
    if (isPriced(h) && !h.manualPrice && h.priceAt !== undefined) {
      totals.oldestPriceAt = totals.oldestPriceAt === undefined ? h.priceAt : Math.min(totals.oldestPriceAt, h.priceAt)
    }
  }

  if (totals.cost > 0) totals.gainPct = totals.gain / totals.cost
  if (prevValue > 0) totals.dayChangePct = totals.dayChange / prevValue
  if (totals.value > 0) for (const r of rows) if (r.valueBase !== undefined && !r.account.hidden) r.weight = r.valueBase / totals.value
  return { rows, totals, byKind, byAccount }
}

/** The distinct instruments that need a live price. */
export function holdingRefs(s: Store): InstrumentRef[] {
  const seen = new Map<string, InstrumentRef>()
  for (const h of s.holdings ?? []) {
    if (!isPriced(h) || h.manualPrice || !h.symbol) continue
    seen.set(quoteKey(h), { kind: h.kind, symbol: h.symbol })
  }
  return [...seen.values()]
}

export interface ApplyResult {
  /** Holdings whose stored price changed. */
  applied: number
  /** Holdings skipped because the feed now quotes them in a different currency. */
  mismatched: Holding[]
}

/** Copy fresh quotes onto the holdings that match them. Mutates the draft. */
export function applyQuotes(d: Store, quotes: ReadonlyMap<string, Quote>): ApplyResult {
  const result: ApplyResult = { applied: 0, mismatched: [] }
  for (const h of d.holdings ?? []) {
    if (!isPriced(h) || h.manualPrice) continue
    const q = quotes.get(quoteKey(h))
    if (!q) continue
    // The cost basis is in the holding's currency, so a price in another currency
    // would silently produce a wrong gain. Leave it for the user to re-add.
    if (q.currency !== h.currency) {
      result.mismatched.push(h)
      continue
    }
    if (h.price === q.price && h.priceAt === q.at && h.prevClose === q.prevClose) continue
    h.price = q.price
    h.prevClose = q.prevClose
    h.priceAt = q.at
    result.applied++
  }
  return result
}

export interface SyncResult {
  /** Accounts whose balance point for the month changed. */
  updated: string[]
  /** Accounts left untouched because a holding could not be valued. */
  skipped: { accountId: string; reason: HoldingIssue }[]
}

/**
 * Write each holdings-backed account's balance for `month` as the sum of its
 * positions, in the account's currency. An account is skipped, not guessed, when any
 * position lacks a price (and a cost to stand in for it) or an FX rate.
 */
export function syncHoldingBalances(d: Store, month: string = monthKey(todayISO())): SyncResult {
  const result: SyncResult = { updated: [], skipped: [] }
  const groups = new Map<string, Holding[]>()
  for (const h of d.holdings ?? []) {
    const list = groups.get(h.accountId)
    if (list) list.push(h)
    else groups.set(h.accountId, [h])
  }
  for (const [accountId, list] of groups) {
    const account = d.accounts.find((a) => a.id === accountId)
    if (!account) continue
    const currency = account.currency || d.settings.currencyCode
    let total = 0
    let reason: HoldingIssue | undefined
    for (const h of list) {
      // Until a first price arrives, a position is carried at what was paid for it.
      const value = marketValue(h) ?? (isPrice(h.costBasis) ? h.costBasis : undefined)
      if (value === undefined) {
        reason = 'no-price'
        break
      }
      const inAccount = convert(value, h.currency, currency, d)
      if (inAccount === undefined) {
        reason = 'no-rate'
        break
      }
      total += inAccount
    }
    if (reason) {
      result.skipped.push({ accountId, reason })
      continue
    }
    if (upsertBalancePoint(account, month, roundMoney(total))) result.updated.push(accountId)
  }
  return result
}

/** An account whose last position was removed holds nothing, so its balance is zero. */
function zeroIfEmptied(d: Store, accountId: string, month: string, result: SyncResult) {
  if ((d.holdings ?? []).some((h) => h.accountId === accountId)) return
  const account = d.accounts.find((a) => a.id === accountId)
  if (account && upsertBalancePoint(account, month, 0)) result.updated.push(accountId)
}

/** What a recurring investment says about where its instalments go. */
export type PlanTarget = Pick<RecurringInvestment, 'accountId' | 'kind' | 'symbol' | 'unit' | 'purity' | 'holdingId'>

/** A feed-priced holding of the very thing a plan buys, in the plan's own account. */
const sameInstrument = (h: Holding, plan: PlanTarget) =>
  h.accountId === plan.accountId &&
  h.kind === plan.kind &&
  h.symbol === plan.symbol &&
  !h.manualPrice &&
  (plan.kind !== 'metal' || ((h.unit ?? 'g') === (plan.unit ?? 'g') && (h.purity ?? 1) === (plan.purity ?? 1)))

/**
 * The holding a plan's instalments go into, when there is one: the holding it is tied
 * to, else the same instrument in its account. The second case is a plan recorded before
 * its holding was entered.
 */
export function planHolding(s: Store, plan: PlanTarget): Holding | undefined {
  const list = s.holdings ?? []
  return (plan.holdingId ? list.find((h) => h.id === plan.holdingId) : undefined) ?? list.find((h) => sameInstrument(h, plan))
}

/** Recurring investments that buy into this holding, by the same rule as `planHolding`. */
export const plansInto = (s: Store, holdingId: string) => (s.recurring ?? []).filter((p) => planHolding(s, p)?.id === holdingId)

const roundUnits = (n: number) => Math.round(n * 1e8) / 1e8

/**
 * A metal holding now counted in another unit or purity: its plans count the same way
 * from here on, and what they bought so far is restated, so a kilogram bought in grams
 * does not become a thousand kilograms.
 */
function recount(plan: RecurringInvestment, was: Holding, now: Holding) {
  const scale = unitFactor(was) / unitFactor(now)
  plan.unit = now.unit
  plan.purity = now.purity
  if (scale === 1 || !Number.isFinite(scale) || scale <= 0) return
  for (const inst of plan.instalments) {
    inst.units = roundUnits(inst.units * scale)
    inst.price = inst.price / scale
  }
}

/** Insert or replace a holding, then bring the affected account balances in line. */
export function saveHolding(d: Store, rec: Holding, month: string = monthKey(todayISO())): SyncResult {
  const list = d.holdings ?? (d.holdings = [])
  const i = list.findIndex((h) => h.id === rec.id)
  const was = i >= 0 ? list[i] : undefined
  const movedFrom = was && was.accountId !== rec.accountId ? was.accountId : undefined
  // Found before the holding changes: a plan known only by what it buys would be lost
  // sight of once the holding has another account or another unit.
  const feeding = was ? plansInto(d, rec.id) : []
  if (i >= 0) list[i] = rec
  else list.push(rec)
  for (const p of feeding) {
    // A recurring investment follows its holding into another account.
    p.accountId = rec.accountId
    if (was && rec.kind === 'metal' && unitFactor(was) !== unitFactor(rec)) recount(p, was, rec)
  }
  // A plan that was waiting for this holding to be entered is tied to it from here on.
  for (const p of plansInto(d, rec.id)) p.holdingId = rec.id
  const result = syncHoldingBalances(d, month)
  if (movedFrom) zeroIfEmptied(d, movedFrom, month, result)
  return result
}

/** Remove a holding with the recurring investments that buy into it, and re-sync the account it was in. */
export function deleteHolding(d: Store, id: string, month: string = monthKey(todayISO())): SyncResult {
  const target = (d.holdings ?? []).find((h) => h.id === id)
  if (!target) return { updated: [], skipped: [] }
  // Left behind, a plan would start the same holding again at its next instalment.
  const feeding = new Set(plansInto(d, id).map((p) => p.id))
  d.holdings = (d.holdings ?? []).filter((h) => h.id !== id)
  if (d.recurring && feeding.size > 0) d.recurring = d.recurring.filter((p) => !feeding.has(p.id))
  const result = syncHoldingBalances(d, month)
  zeroIfEmptied(d, target.accountId, month, result)
  return result
}

export const holdingsInAccount = (s: Store, accountId: string): number => (s.holdings ?? []).filter((h) => h.accountId === accountId).length

/** Currencies holdings are priced in, beyond what their accounts already imply. */
export function holdingCurrencies(s: Store): string[] {
  return [...new Set((s.holdings ?? []).map((h) => h.currency))]
}

/** True when the live prices are older than `maxAgeMs`, or were never fetched. */
export function pricesStale(s: Store, maxAgeMs: number, now: number = Date.now()): boolean {
  if (holdingRefs(s).length === 0) return false
  return s.pricesCheckedAt === undefined || now - s.pricesCheckedAt > maxAgeMs
}
