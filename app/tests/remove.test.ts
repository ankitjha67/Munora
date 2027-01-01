import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { accountFootprint, canRemoveProfile, heirOf, removeAccount, removeCategories, removeCategoryGroup, removeProfile, removeTag } from '../src/lib/remove'
import { DEFAULT_PROFILE_ID, emptyStore } from '../src/lib/types'
import type { Store } from '../src/lib/types'

function household(): Store {
  const s = emptyStore()
  s.profiles.push({ id: 'prof_b', name: 'Bela', color: '#16A34A' }, { id: 'prof_c', name: 'Chand', color: '#DB2777' })
  s.households = [{ id: 'hh', name: 'Home', profileIds: [DEFAULT_PROFILE_ID, 'prof_b', 'prof_c'] }]
  s.categoryGroups = [
    { id: 'g_food', name: 'Food', kind: 'expense', color: '#111111' },
    { id: 'g_pay', name: 'Pay', kind: 'income', color: '#222222' },
  ]
  s.categories = [
    { id: 'c_groc', groupId: 'g_food', name: 'Groceries' },
    { id: 'c_out', groupId: 'g_food', name: 'Eating out' },
    { id: 'c_rent', groupId: 'g_pay', name: 'Rent received' },
  ]
  s.tags = [{ id: 't1', name: 'Trip' }, { id: 't2', name: 'Work' }]
  s.accounts = [
    { id: 'a_mine', name: 'Mine', type: 'checking', openingBalance: 0, openingDate: '2024-01-01' },
    { id: 'a_bela', name: 'Bela bank', type: 'checking', openingBalance: 0, openingDate: '2024-01-01', profileId: 'prof_b' },
    { id: 'a_inv', name: 'Bela broker', type: 'investment', openingBalance: 0, openingDate: '2024-01-01', profileId: 'prof_b' },
    { id: 'a_home', name: 'Flat value', type: 'real_estate', openingBalance: 0, openingDate: '2024-01-01', profileId: 'prof_b' },
  ]
  s.transactions = [
    { id: 'x1', date: '2024-02-01', merchant: 'Shop', amount: -10, accountId: 'a_mine', categoryId: 'c_groc', tagIds: ['t1'] },
    { id: 'x2', date: '2024-02-02', merchant: 'Cafe', amount: -8, accountId: 'a_bela', categoryId: 'c_out', tagIds: ['t1', 't2'] },
    { id: 'x3', date: '2024-02-03', merchant: 'Mix', amount: -9, accountId: 'a_bela', splits: [{ id: 's1', amount: -4, categoryId: 'c_groc' }, { id: 's2', amount: -5, categoryId: 'c_rent' }] },
  ]
  s.importRules = [
    { id: 'r1', match: 'shop', categoryId: 'c_groc', createdAt: 1 },
    { id: 'r2', match: 'amzn', categoryId: 'c_groc', merchant: 'Amazon', createdAt: 1 },
    { id: 'r3', match: 'cafe', categoryId: 'c_out', createdAt: 1 },
  ]
  s.properties = [{ id: 'p1', name: 'Flat', profileId: 'prof_b', valuationAccountId: 'a_home', incomeCategoryId: 'c_rent', expenseGroupId: 'g_food' }]
  s.plans = [{ id: 'goal', name: 'Trip', kind: 'travel', targetAmount: 100, accountIds: ['a_bela', 'a_mine'], funds: [], profileId: 'prof_b', createdAt: 1 }]
  s.holdings = [
    { id: 'h1', accountId: 'a_inv', kind: 'security', symbol: 'AAPL', name: 'Apple', quantity: 1, currency: 'USD' },
    { id: 'h2', accountId: 'a_inv', kind: 'cash', symbol: '', name: 'Cash', quantity: 50, currency: 'USD' },
  ]
  s.recurring = [
    { id: 'rec1', accountId: 'a_inv', kind: 'security', symbol: 'AAPL', name: 'Apple', currency: 'USD', amount: 100, amountAsOf: '2024-01-05', frequency: 'monthly', startDate: '2024-01-05', holdingId: 'h1', instalments: [], createdAt: 1 },
  ]
  return s
}

test('removing a category uncategorizes its transactions and splits and tidies the rules', () => {
  const s = household()
  removeCategories(s, new Set(['c_groc']))
  assert.deepEqual(s.categories.map((c) => c.id), ['c_out', 'c_rent'])
  assert.equal(s.transactions[0].categoryId, undefined)
  assert.deepEqual(s.transactions[2].splits?.map((sp) => sp.categoryId), [undefined, 'c_rent'])
  // The rule that only categorized goes; the one that also renames keeps its rename.
  assert.deepEqual(s.importRules.map((r) => [r.id, r.categoryId, r.merchant]), [['r2', undefined, 'Amazon'], ['r3', 'c_out', undefined]])
})

test('removing a group removes its categories and unlinks properties', () => {
  const s = household()
  removeCategoryGroup(s, 'g_food')
  assert.deepEqual(s.categoryGroups.map((g) => g.id), ['g_pay'])
  assert.deepEqual(s.categories.map((c) => c.id), ['c_rent'])
  assert.equal(s.transactions[1].categoryId, undefined)
  assert.equal(s.properties[0].expenseGroupId, undefined)
  assert.equal(s.properties[0].incomeCategoryId, 'c_rent', 'a link into another group is untouched')
  assert.deepEqual(s.importRules.map((r) => r.id), ['r2'])
})

test('removing the income category a property uses clears the link', () => {
  const s = household()
  removeCategories(s, new Set(['c_rent']))
  assert.equal(s.properties[0].incomeCategoryId, undefined)
})

test('removing a tag takes it off every transaction', () => {
  const s = household()
  removeTag(s, 't1')
  assert.deepEqual(s.tags.map((t) => t.id), ['t2'])
  assert.equal(s.transactions[0].tagIds, undefined)
  assert.deepEqual(s.transactions[1].tagIds, ['t2'])
})

test('the first person cannot be removed, nor the last one', () => {
  const s = household()
  assert.equal(canRemoveProfile(s, DEFAULT_PROFILE_ID), false)
  assert.equal(removeProfile(s, DEFAULT_PROFILE_ID), null)
  assert.equal(s.profiles.length, 3)
  assert.equal(canRemoveProfile(s, 'prof_nobody'), false)
  const solo = emptyStore()
  assert.equal(canRemoveProfile(solo, DEFAULT_PROFILE_ID), false)
})

test('removing a person hands their accounts, properties and goals to the first person', () => {
  const s = household()
  assert.equal(heirOf(s, 'prof_b'), DEFAULT_PROFILE_ID)
  assert.equal(removeProfile(s, 'prof_b'), DEFAULT_PROFILE_ID)
  assert.deepEqual(s.profiles.map((p) => p.id), [DEFAULT_PROFILE_ID, 'prof_c'])
  assert.deepEqual(s.accounts.map((a) => a.profileId), [undefined, DEFAULT_PROFILE_ID, DEFAULT_PROFILE_ID, DEFAULT_PROFILE_ID])
  assert.equal(s.properties[0].profileId, DEFAULT_PROFILE_ID)
  assert.equal(s.plans?.[0].profileId, DEFAULT_PROFILE_ID)
  assert.deepEqual(s.households[0].profileIds, [DEFAULT_PROFILE_ID, 'prof_c'])
  assert.equal(s.transactions.length, 3, 'no record is lost')
})

test('without the first person, the next listed person inherits', () => {
  const s = household()
  s.profiles = s.profiles.filter((p) => p.id !== DEFAULT_PROFILE_ID)
  assert.equal(heirOf(s, 'prof_b'), 'prof_c')
  assert.equal(removeProfile(s, 'prof_b'), 'prof_c')
  assert.deepEqual(s.accounts.slice(1).map((a) => a.profileId), ['prof_c', 'prof_c', 'prof_c'])
})

test('removing an account takes its transactions, holdings and recurring investments and unlinks it everywhere', () => {
  const s = household()
  assert.deepEqual(accountFootprint(s, 'a_bela'), { transactions: 2, holdings: 0, goals: 1, properties: 0, recurring: 0 })
  assert.deepEqual(accountFootprint(s, 'a_inv'), { transactions: 0, holdings: 2, goals: 0, properties: 0, recurring: 1 })
  assert.deepEqual(accountFootprint(s, 'a_home'), { transactions: 0, holdings: 0, goals: 0, properties: 1, recurring: 0 })

  removeAccount(s, 'a_bela')
  assert.deepEqual(s.transactions.map((t) => t.id), ['x1'])
  assert.deepEqual(s.plans?.[0].accountIds, ['a_mine'])

  removeAccount(s, 'a_inv')
  assert.deepEqual(s.holdings, [])
  // A recurring investment with nowhere to put its money goes with the account.
  assert.deepEqual(s.recurring, [])

  removeAccount(s, 'a_home')
  assert.equal(s.properties[0].valuationAccountId, undefined)
  assert.deepEqual(s.accounts.map((a) => a.id), ['a_mine'])
})
