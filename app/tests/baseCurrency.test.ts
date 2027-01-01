import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { baseSwitchNeedsRate, switchBaseCurrency } from '../src/lib/baseCurrency'
import { emptyStore } from '../src/lib/types'
import type { Store } from '../src/lib/types'
import { assetsLiabilities } from '../src/lib/selectors'

const fx = { pivot: 'USD' as const, fetchedAt: 1, rates: { USD: 1, INR: 80, EUR: 0.5 } }

function household(): Store {
  const s = emptyStore()
  s.fx = fx
  s.accounts = [
    { id: 'usd', name: 'Checking', type: 'checking', openingBalance: 1000, openingDate: '2024-01-01' },
    { id: 'inr', name: 'Savings', type: 'savings', openingBalance: 80000, openingDate: '2024-01-01', currency: 'INR' },
  ]
  s.plans = [{ id: 'g', name: 'Trip', kind: 'travel', targetAmount: 5000, monthlyContribution: 100, accountIds: ['usd'], funds: [{ code: 1, invested: 250 }], createdAt: 1 }]
  s.properties = [{ id: 'p', name: 'Flat', purchasePrice: 200000, lastRatePerArea: 150 }]
  s.settings.fireMonthlyExpenses = 3000
  return s
}

test('switching base converts every figure stored in the base currency', () => {
  const s = household()
  assert.equal(switchBaseCurrency(s, 'INR'), true)
  assert.equal(s.settings.currencyCode, 'INR')
  assert.equal(s.plans?.[0].targetAmount, 400000)
  assert.equal(s.plans?.[0].monthlyContribution, 8000)
  assert.equal(s.plans?.[0].funds[0].invested, 20000)
  assert.equal(s.properties[0].purchasePrice, 16000000)
  assert.equal(s.properties[0].lastRatePerArea, 12000)
  assert.equal(s.settings.fireMonthlyExpenses, 240000)
})

test('accounts keep their own denomination, so net worth is the same money in the new currency', () => {
  const s = household()
  const before = assetsLiabilities(s, '2024-06-30').assets
  assert.equal(before, 2000)
  switchBaseCurrency(s, 'INR')
  assert.equal(s.accounts[0].currency, 'USD', 'the old implicit base is stamped')
  assert.equal(s.accounts[0].openingBalance, 1000, 'balances are not rewritten')
  assert.equal(s.accounts[1].currency, undefined, 'an account already in the new base needs no stamp')
  // Selectors cache per store object, and the app always edits a fresh copy.
  assert.equal(assetsLiabilities(structuredClone(s), '2024-06-30').assets, 160000)
})

test('there and back again returns the original figures', () => {
  const s = household()
  switchBaseCurrency(s, 'EUR')
  switchBaseCurrency(s, 'USD')
  assert.equal(s.plans?.[0].targetAmount, 5000)
  assert.equal(s.properties[0].purchasePrice, 200000)
  assert.equal(s.settings.fireMonthlyExpenses, 3000)
  assert.equal(s.accounts[0].currency, undefined)
  assert.equal(s.accounts[1].currency, 'INR')
})

test('without a rate nothing changes: a 1:1 conversion would corrupt the amounts', () => {
  const s = household()
  const before = JSON.stringify(s)
  assert.equal(switchBaseCurrency(s, 'JPY'), false)
  assert.equal(JSON.stringify(s), before)
  s.fx = undefined
  assert.equal(switchBaseCurrency(s, 'INR'), false)
})

test('an empty store can change currency with no rates at all', () => {
  const s = emptyStore()
  assert.equal(baseSwitchNeedsRate(s), false)
  assert.equal(switchBaseCurrency(s, 'INR'), true)
  assert.equal(s.settings.currencyCode, 'INR')
})

test('choosing the current base is a no-op', () => {
  const s = household()
  const before = JSON.stringify(s)
  assert.equal(switchBaseCurrency(s, 'USD'), true)
  assert.equal(JSON.stringify(s), before)
})
