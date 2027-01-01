// Removing a record together with everything that points at it. A dangling reference
// is the kind of damage nobody notices until a total is wrong, so each removal cleans
// up after itself, in one place, and can be tested.

import type { Store } from './types'
import { DEFAULT_PROFILE_ID } from './types'

/**
 * Remove categories. Transactions and splits that used them become uncategorized. An
 * import rule that only assigned one of them is dropped; one that also renames the
 * merchant keeps the rename.
 */
export function removeCategories(d: Store, ids: ReadonlySet<string>): void {
  if (ids.size === 0) return
  d.categories = d.categories.filter((c) => !ids.has(c.id))
  for (const t of d.transactions) {
    if (t.categoryId && ids.has(t.categoryId)) t.categoryId = undefined
    if (t.splits) for (const sp of t.splits) if (sp.categoryId && ids.has(sp.categoryId)) sp.categoryId = undefined
  }
  for (const p of d.properties) if (p.incomeCategoryId && ids.has(p.incomeCategoryId)) p.incomeCategoryId = undefined
  for (const r of d.importRules) if (r.categoryId && ids.has(r.categoryId)) r.categoryId = undefined
  d.importRules = d.importRules.filter((r) => r.categoryId !== undefined || !!r.merchant)
}

/** Remove a group and every category in it. */
export function removeCategoryGroup(d: Store, groupId: string): void {
  removeCategories(d, new Set(d.categories.filter((c) => c.groupId === groupId).map((c) => c.id)))
  d.categoryGroups = d.categoryGroups.filter((g) => g.id !== groupId)
  for (const p of d.properties) if (p.expenseGroupId === groupId) p.expenseGroupId = undefined
}

export function removeTag(d: Store, tagId: string): void {
  d.tags = d.tags.filter((t) => t.id !== tagId)
  for (const t of d.transactions) {
    if (!t.tagIds) continue
    const kept = t.tagIds.filter((id) => id !== tagId)
    if (kept.length > 0) t.tagIds = kept
    else delete t.tagIds
  }
}

/**
 * The first person stays. Accounts saved without an owner belong to them, so removing
 * them would leave those accounts owned by nobody. They can be renamed instead.
 */
export function canRemoveProfile(s: Store, profileId: string): boolean {
  return profileId !== DEFAULT_PROFILE_ID && s.profiles.length > 1 && s.profiles.some((p) => p.id === profileId)
}

/** Who inherits when `profileId` is removed: the first person, else whoever is listed first. */
export function heirOf(s: Store, profileId: string): string | undefined {
  const others = s.profiles.filter((p) => p.id !== profileId)
  return (others.find((p) => p.id === DEFAULT_PROFILE_ID) ?? others[0])?.id
}

/**
 * Remove a person. Their accounts, properties and goals move to the heir, so nothing
 * they owned drops out of the household's totals. Returns the heir's id, or null when
 * the person cannot be removed.
 */
export function removeProfile(d: Store, profileId: string): string | null {
  if (!canRemoveProfile(d, profileId)) return null
  const heir = heirOf(d, profileId)
  if (!heir) return null
  for (const a of d.accounts) if ((a.profileId ?? DEFAULT_PROFILE_ID) === profileId) a.profileId = heir
  for (const p of d.properties) if (p.profileId === profileId) p.profileId = heir
  for (const p of d.plans ?? []) if (p.profileId === profileId) p.profileId = heir
  d.profiles = d.profiles.filter((p) => p.id !== profileId)
  for (const h of d.households) h.profileIds = h.profileIds.filter((id) => id !== profileId)
  return heir
}

/** Remove an account with its transactions, holdings and recurring investments, and unlink it from properties and goals. */
export function removeAccount(d: Store, accountId: string): void {
  d.accounts = d.accounts.filter((a) => a.id !== accountId)
  d.transactions = d.transactions.filter((t) => t.accountId !== accountId)
  if (d.holdings) d.holdings = d.holdings.filter((h) => h.accountId !== accountId)
  if (d.recurring) d.recurring = d.recurring.filter((p) => p.accountId !== accountId)
  for (const p of d.properties) {
    if (p.valuationAccountId === accountId) p.valuationAccountId = undefined
    if (p.mortgageAccountId === accountId) p.mortgageAccountId = undefined
  }
  for (const p of d.plans ?? []) p.accountIds = p.accountIds.filter((id) => id !== accountId)
}

/** What removing an account takes with it, for the confirmation. */
export function accountFootprint(s: Store, accountId: string): { transactions: number; holdings: number; recurring: number; goals: number; properties: number } {
  return {
    transactions: s.transactions.reduce((n, t) => n + (t.accountId === accountId ? 1 : 0), 0),
    holdings: (s.holdings ?? []).reduce((n, h) => n + (h.accountId === accountId ? 1 : 0), 0),
    recurring: (s.recurring ?? []).reduce((n, p) => n + (p.accountId === accountId ? 1 : 0), 0),
    goals: (s.plans ?? []).reduce((n, p) => n + (p.accountIds.includes(accountId) ? 1 : 0), 0),
    properties: s.properties.reduce((n, p) => n + (p.valuationAccountId === accountId || p.mortgageAccountId === accountId ? 1 : 0), 0),
  }
}
