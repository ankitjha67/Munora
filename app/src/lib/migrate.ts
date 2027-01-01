import type { Account, AccountType, Instalment, RecurringInvestment, Store } from './types'
import { DEFAULT_PROFILE_ID } from './types'
import { normalizeHistory } from './balances'
import { isValidISODate, todayISO } from './dates'
import { newId } from './ids'

export const CURRENT_SCHEMA = 2

export type MigrateResult =
  | { ok: true; store: Store }
  /** Written by a later version of the app. Opening it here would risk dropping what this version does not know about. */
  | { ok: false; reason: 'newer'; version: number }
  | { ok: false; reason: 'invalid' }

const ACCOUNT_TYPES: readonly AccountType[] = ['checking', 'savings', 'cash', 'credit', 'investment', 'retirement', 'real_estate', 'loan']
const RECURRING_KINDS: readonly RecurringInvestment['kind'][] = ['security', 'crypto', 'metal', 'mf', 'cash']
const FREQUENCY_KEYS: readonly RecurringInvestment['frequency'][] = ['weekly', 'fortnightly', 'monthly', 'quarterly', 'halfyearly', 'yearly']
const defaultProfile = () => ({ id: DEFAULT_PROFILE_ID, name: 'You', color: '#4F46E5', relationship: 'Self' })

const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
/** An array of the object entries only: a hand-edited file may hold nulls or strings. */
const records = <T,>(x: unknown): T[] => (Array.isArray(x) ? (x.filter(isRecord) as T[]) : [])
const finite = (x: unknown, fallback = 0) => (typeof x === 'number' && Number.isFinite(x) ? x : fallback)
const text = (x: unknown, fallback = '') => (typeof x === 'string' ? x : fallback)

/**
 * Bring any older store up to the current schema and repair structural damage, so the
 * rest of the app can rely on every list being a list and every number being a number.
 * A file that was edited by hand, cut short, or written by an older build loads with
 * what can be kept, rather than crashing on the first page that reads a missing field.
 * Pure: returns a new object.
 */
export function migrateStore(raw: unknown): MigrateResult {
  if (!isRecord(raw)) return { ok: false, reason: 'invalid' }
  const version = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0
  if (version > CURRENT_SCHEMA) return { ok: false, reason: 'newer', version }
  if (version < 1) return { ok: false, reason: 'invalid' }
  // A store without the two lists everything hangs off is not a store.
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.transactions)) return { ok: false, reason: 'invalid' }

  const store = structuredClone(raw) as unknown as Store
  const loose = store as unknown as Record<string, unknown>

  // ---- settings ----
  const settings = isRecord(loose.settings) ? (loose.settings as unknown as Store['settings']) : ({} as Store['settings'])
  store.settings = settings
  if (!/^[A-Z]{3}$/.test(text(settings.currencyCode))) settings.currencyCode = 'USD'
  if (!['US', 'IN', 'UK', 'INTL'].includes(text(settings.region))) settings.region = 'US'
  if (!['light', 'dark', 'system'].includes(text(settings.theme))) settings.theme = 'system'
  if (settings.statementPasswords !== undefined) settings.statementPasswords = Array.isArray(settings.statementPasswords) ? settings.statementPasswords.filter((p) => typeof p === 'string' && p !== '') : undefined
  if (settings.marketWatch !== undefined && !Array.isArray(settings.marketWatch)) settings.marketWatch = undefined

  // ---- lists ----
  store.profiles = records(loose.profiles)
  store.households = records(loose.households)
  store.accounts = records(loose.accounts)
  store.categoryGroups = records(loose.categoryGroups)
  store.categories = records(loose.categories)
  store.tags = records(loose.tags)
  store.properties = records(loose.properties)
  store.transactions = records(loose.transactions)
  store.importRules = records(loose.importRules)
  const seenProfiles = new Set<string>()
  store.profiles = store.profiles.filter((p) => typeof p.id === 'string' && p.id !== '' && !seenProfiles.has(p.id) && !!seenProfiles.add(p.id))
  for (const p of store.profiles) {
    p.name = text(p.name).trim() || 'Person'
    if (!/^#[0-9a-f]{6}$/i.test(text(p.color))) p.color = '#4F46E5'
  }
  if (store.profiles.length === 0) store.profiles.push(defaultProfile())

  // v1 -> v2: per-account ownership arrived with profiles.
  if (version < 2) for (const a of store.accounts) if (!a.profileId) a.profileId = DEFAULT_PROFILE_ID
  store.schemaVersion = 2

  const today = todayISO()

  // ---- accounts ----
  store.accounts = store.accounts.filter((a) => typeof a.id === 'string' && a.id !== '')
  const seenAccounts = new Set<string>()
  store.accounts = store.accounts.filter((a) => (seenAccounts.has(a.id) ? false : (seenAccounts.add(a.id), true)))
  for (const a of store.accounts as Account[]) {
    a.name = text(a.name, 'Account')
    if (!ACCOUNT_TYPES.includes(a.type)) a.type = 'checking'
    a.openingBalance = finite(a.openingBalance)
    if (!isValidISODate(text(a.openingDate))) a.openingDate = today
    if (a.balanceHistory !== undefined) {
      // Stored order is not trusted: every reader wants oldest first, one point a month.
      const history = Array.isArray(a.balanceHistory) ? normalizeHistory(a.balanceHistory) : []
      if (history.length > 0) a.balanceHistory = history
      else delete a.balanceHistory
    }
  }

  // ---- ownership ----
  // An account with no owner belongs to the default person. If that person is gone,
  // such accounts, and anything else pointing at a missing person, would drop out of
  // every per-person view, so they are handed to someone who exists.
  const fallbackOwner = seenProfiles.has(DEFAULT_PROFILE_ID) ? DEFAULT_PROFILE_ID : store.profiles[0].id
  for (const a of store.accounts) if (!seenProfiles.has(a.profileId ?? DEFAULT_PROFILE_ID)) a.profileId = fallbackOwner
  for (const p of store.properties) if (p.profileId !== undefined && !seenProfiles.has(p.profileId)) p.profileId = fallbackOwner
  for (const h of store.households) h.profileIds = Array.isArray(h.profileIds) ? h.profileIds.filter((id) => seenProfiles.has(id)) : []

  // ---- categories ----
  const groupIds = new Set<string>()
  store.categoryGroups = store.categoryGroups.filter((g) => typeof g.id === 'string' && g.id !== '' && !groupIds.has(g.id) && !!groupIds.add(g.id))
  for (const g of store.categoryGroups) {
    g.name = text(g.name).trim() || 'Group'
    if (g.kind !== 'income' && g.kind !== 'expense') g.kind = 'expense'
    if (!/^#[0-9a-f]{6}$/i.test(text(g.color))) g.color = '#64748B'
  }
  const categoryIds = new Set<string>()
  // A category outside any group cannot be shown, edited or removed anywhere.
  store.categories = store.categories.filter((c) => typeof c.id === 'string' && c.id !== '' && groupIds.has(c.groupId) && !categoryIds.has(c.id) && !!categoryIds.add(c.id))
  for (const c of store.categories) c.name = text(c.name).trim() || 'Category'
  const knownCategory = (id: unknown): id is string => typeof id === 'string' && categoryIds.has(id)
  // A rule that points at a removed category keeps its rename, or goes if that was all it did.
  for (const r of store.importRules) if (r.categoryId !== undefined && !knownCategory(r.categoryId)) delete r.categoryId
  store.importRules = store.importRules.filter((r) => typeof r.match === 'string' && r.match !== '' && (r.categoryId !== undefined || !!r.merchant))

  // ---- transactions ----
  const seenTx = new Set<string>()
  store.transactions = store.transactions.filter((t) => typeof t.amount === 'number' && Number.isFinite(t.amount) && typeof t.accountId === 'string')
  for (const t of store.transactions) {
    // Two records sharing an id are edited and deleted together, so give the later one its own.
    if (typeof t.id !== 'string' || t.id === '' || seenTx.has(t.id)) t.id = newId('txn')
    seenTx.add(t.id)
    t.merchant = text(t.merchant)
    // Free text that is searched and matched on: anything that is not text would throw there.
    if (t.notes !== undefined && typeof t.notes !== 'string') delete t.notes
    if (t.importedAs !== undefined && typeof t.importedAs !== 'string') delete t.importedAs
    if (!isValidISODate(text(t.date))) {
      // A date nothing can list (a two-digit year, a typo) would hide the record for
      // good. Bring it to today and flag it so it can be corrected.
      t.notes = [t.notes, `Date was "${text(t.date)}", which is not a valid date.`].filter(Boolean).join(' ')
      t.date = today
      t.needsReview = true
    }
    if (t.tagIds !== undefined && !Array.isArray(t.tagIds)) delete t.tagIds
    // A category that no longer exists reads as uncategorized everywhere, so make it so.
    if (t.categoryId !== undefined && !knownCategory(t.categoryId)) delete t.categoryId
    if (t.splits !== undefined) {
      const splits = records<NonNullable<typeof t.splits>[number]>(t.splits).filter((sp) => typeof sp.amount === 'number' && Number.isFinite(sp.amount))
      for (const sp of splits) if (sp.categoryId !== undefined && !knownCategory(sp.categoryId)) delete sp.categoryId
      if (splits.length > 0) t.splits = splits
      else delete t.splits
    }
  }

  // ---- optional sections ----
  if (loose.plans !== undefined) {
    store.plans = records<NonNullable<Store['plans']>[number]>(loose.plans).filter((p) => typeof p.id === 'string')
    for (const p of store.plans) {
      p.accountIds = Array.isArray(p.accountIds) ? p.accountIds.filter((id) => seenAccounts.has(id)) : []
      p.funds = records(p.funds)
      p.targetAmount = finite(p.targetAmount)
      // A goal whose person was removed becomes a household goal again.
      if (p.profileId !== undefined && !seenProfiles.has(p.profileId)) delete p.profileId
    }
  }
  if (loose.holdings !== undefined) {
    store.holdings = records<NonNullable<Store['holdings']>[number]>(loose.holdings).filter(
      (h) => typeof h.id === 'string' && seenAccounts.has(h.accountId) && typeof h.quantity === 'number' && Number.isFinite(h.quantity) && typeof h.currency === 'string',
    )
  }
  if (loose.recurring !== undefined) {
    const holdingIds = new Set((store.holdings ?? []).map((h) => h.id))
    const kept: RecurringInvestment[] = []
    for (const p of records<RecurringInvestment>(loose.recurring)) {
      const sound =
        typeof p.id === 'string' &&
        seenAccounts.has(p.accountId) &&
        RECURRING_KINDS.includes(p.kind) &&
        FREQUENCY_KEYS.includes(p.frequency) &&
        typeof p.amount === 'number' &&
        Number.isFinite(p.amount) &&
        p.amount > 0 &&
        typeof p.currency === 'string' &&
        isValidISODate(text(p.startDate))
      if (!sound) continue
      p.symbol = text(p.symbol)
      p.name = text(p.name) || p.symbol || 'Recurring investment'
      if (!isValidISODate(text(p.amountAsOf))) p.amountAsOf = p.startDate
      if (p.endDate !== undefined && !isValidISODate(text(p.endDate))) delete p.endDate
      if (p.settledThrough !== undefined && !isValidISODate(text(p.settledThrough))) delete p.settledThrough
      if (p.stepUp !== undefined && !(typeof p.stepUp === 'number' && Number.isFinite(p.stepUp) && p.stepUp > 0 && p.stepUp <= 1)) delete p.stepUp
      // A link to a holding that is gone would hide the plan's value; it finds or starts one again by itself.
      if (p.holdingId !== undefined && !holdingIds.has(p.holdingId)) delete p.holdingId
      if (p.pauses !== undefined) {
        p.pauses = records<NonNullable<RecurringInvestment['pauses']>[number]>(p.pauses).filter((x) => isValidISODate(text(x.from)) && (x.to === undefined || isValidISODate(text(x.to))))
        if (p.pauses.length === 0) delete p.pauses
      }
      p.instalments = records<Instalment>(p.instalments)
        .filter((i) => isValidISODate(text(i.date)) && [i.amount, i.units, i.price].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0))
        .map((i) => ({ ...i, pricedOn: isValidISODate(text(i.pricedOn)) ? i.pricedOn : i.date }))
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      p.createdAt = finite(p.createdAt)
      kept.push(p)
    }
    store.recurring = kept
  }
  if (loose.investing !== undefined) {
    const inv = isRecord(loose.investing) ? loose.investing : {}
    store.investing = { mfWatchlist: Array.isArray(inv.mfWatchlist) ? inv.mfWatchlist.filter((c): c is number => typeof c === 'number' && Number.isFinite(c)) : [] }
  }
  if (loose.fx !== undefined) {
    const fx = loose.fx
    if (!isRecord(fx) || !isRecord(fx.rates) || typeof fx.fetchedAt !== 'number') delete store.fx
  }

  return { ok: true, store }
}
