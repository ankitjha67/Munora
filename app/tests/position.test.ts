import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { addAccountAsIs, addPropertyAsIs, position } from '../src/lib/position'
import { accountBalanceOn } from '../src/lib/selectors'
import { saveHolding } from '../src/lib/holdings'
import { emptyStore } from '../src/lib/types'
import type { Store } from '../src/lib/types'

const TODAY = '2026-12-31'
/** Balances are summed as plain numbers and rounded for display, so compare to the cent. */
const cents = (actual: number, expected: number, message?: string) => assert.ok(Math.abs(actual - expected) < 0.005, message ?? `expected ${actual} to be ${expected}`)

function store(): Store {
  const s = emptyStore()
  s.fx = { pivot: 'USD', rates: { USD: 1, INR: 90, GBP: 0.8 }, fetchedAt: Date.now() }
  return s
}

test('a bank balance entered as of today is not disturbed by history imported for earlier dates', () => {
  const s = store()
  const acc = addAccountAsIs(s, { name: '  Salary account ', type: 'checking', subtype: 'checking', amount: 2500.456 }, TODAY)
  assert.equal(acc.name, 'Salary account')
  assert.equal(acc.openingBalance, 2500.46)
  assert.equal(acc.openingDate, TODAY)
  assert.equal(acc.balanceHistory, undefined, 'a bank account follows its transactions, not a monthly valuation')
  assert.equal(accountBalanceOn(s, acc, TODAY), 2500.46)

  // Last month's statement is imported afterwards.
  s.transactions.push(
    { id: 't1', date: '2026-12-05', merchant: 'Salary', amount: 4000, accountId: acc.id },
    { id: 't2', date: '2026-12-20', merchant: 'Rent', amount: -1500, accountId: acc.id },
  )
  cents(accountBalanceOn(s, acc, TODAY), 2500.46, 'today is still what was typed')
  cents(accountBalanceOn(s, acc, '2026-12-10'), 4000.46, 'before the rent left')
  cents(accountBalanceOn(s, acc, '2026-12-01'), 0.46, 'before the salary arrived')

  // And from tomorrow the account moves with what happens in it.
  s.transactions.push({ id: 't3', date: '2027-01-02', merchant: 'Groceries', amount: -80, accountId: acc.id })
  cents(accountBalanceOn(s, acc, '2027-01-02'), 2420.46)
})

test('what is owed is typed as a positive figure and stored as a debt', () => {
  const s = store()
  const card = addAccountAsIs(s, { name: 'Travel card', type: 'credit', subtype: 'credit_card', amount: 320.5 }, TODAY)
  assert.equal(card.openingBalance, -320.5)
  assert.equal(card.balanceHistory, undefined)
  assert.equal(accountBalanceOn(s, card, TODAY), -320.5)

  // A card that is paid off is a plain zero, never a negative zero that prints as "-0".
  const clear = addAccountAsIs(s, { name: 'Spare card', type: 'credit', amount: 0 }, TODAY)
  assert.ok(Object.is(clear.openingBalance, 0))

  const loan = addAccountAsIs(s, { name: 'Home loan', type: 'loan', amount: 180000, interestRate: 6.5, originalPrincipal: 250000 }, TODAY)
  assert.equal(loan.openingBalance, -180000)
  assert.deepEqual(loan.balanceHistory, [{ month: '2026-12', balance: -180000 }])
  assert.equal(loan.interestRate, 6.5)
  assert.equal(loan.originalPrincipal, 250000)
  assert.equal(accountBalanceOn(s, loan, TODAY), -180000)
  // Before it was entered there is nothing better to show than the figure it came in with.
  assert.equal(accountBalanceOn(s, loan, '2026-06-30'), -180000)

  // The amount borrowed belongs to loans only.
  const savings = addAccountAsIs(s, { name: 'Deposit', type: 'savings', amount: 1000, interestRate: 4, originalPrincipal: 999 }, TODAY)
  assert.equal(savings.originalPrincipal, undefined)
  assert.equal(savings.interestRate, 4)
})

test('an investment account takes a typed value, or none and then follows its holdings', () => {
  const s = store()
  const valued = addAccountAsIs(s, { name: 'Pension', type: 'retirement', subtype: '401k', amount: 82000 }, TODAY)
  assert.deepEqual(valued.balanceHistory, [{ month: '2026-12', balance: 82000 }])
  assert.equal(valued.subtype, '401k')

  const listed = addAccountAsIs(s, { name: 'Broker', type: 'investment', subtype: 'brokerage', amount: 0 }, TODAY)
  assert.equal(listed.balanceHistory, undefined, 'no value typed: nothing is recorded until a holding is')
  assert.equal(accountBalanceOn(s, listed, TODAY), 0)
  saveHolding(s, { id: 'h1', accountId: listed.id, kind: 'security', symbol: 'VTI', name: 'Vanguard Total Market', quantity: 10, currency: 'USD', price: 350 }, '2026-12')
  assert.equal(accountBalanceOn(s, listed, TODAY), 3500)
})

test('amounts typed in another currency stay in it, and the base currency is not stored twice', () => {
  const s = store()
  const home = addAccountAsIs(s, { name: 'Local', type: 'savings', amount: 100, currency: 'USD' }, TODAY)
  assert.equal(home.currency, undefined)
  const abroad = addAccountAsIs(s, { name: 'NRE account', type: 'savings', amount: 90000, currency: 'INR', profileId: 'prof_b', institution: ' HDFC ' }, TODAY)
  assert.equal(abroad.currency, 'INR')
  assert.equal(abroad.profileId, 'prof_b')
  assert.equal(abroad.institution, 'HDFC')
  // 90,000 rupees at 90 to the dollar.
  const figures = position(s, TODAY)
  assert.equal(figures.assets, 1100)
})

test('a property comes with the account that carries its value, and only a real loan is linked', () => {
  const s = store()
  const loan = addAccountAsIs(s, { name: 'Mortgage', type: 'loan', amount: 300000 }, TODAY)
  const bank = addAccountAsIs(s, { name: 'Bank', type: 'checking', amount: 10 }, TODAY)

  const home = addPropertyAsIs(s, { name: ' Lake house ', value: 520000, mortgageAccountId: loan.id, profileId: 'prof_b' }, TODAY)
  assert.equal(home.name, 'Lake house')
  assert.equal(home.mortgageAccountId, loan.id)
  assert.equal(home.profileId, 'prof_b')
  const valuation = s.accounts.find((a) => a.id === home.valuationAccountId)!
  assert.equal(valuation.type, 'real_estate')
  assert.equal(valuation.name, 'Lake house')
  assert.equal(valuation.profileId, 'prof_b')
  assert.deepEqual(valuation.balanceHistory, [{ month: '2026-12', balance: 520000 }])
  assert.equal(s.properties.length, 1)

  // A bank account, or an id that no longer exists, is not a loan against the property.
  assert.equal(addPropertyAsIs(s, { name: 'Flat', value: 100000, mortgageAccountId: bank.id }, TODAY).mortgageAccountId, undefined)
  assert.equal(addPropertyAsIs(s, { name: 'Plot', value: 50000, mortgageAccountId: 'gone' }, TODAY).mortgageAccountId, undefined)
  assert.equal(s.properties.length, 3)
  assert.equal(new Set(s.accounts.map((a) => a.id)).size, s.accounts.length, 'every account has its own id')
})

test('the position adds up what is owned, what is owed and what goes in each month', () => {
  // Totals are remembered per store, and the app never changes a store in place, so
  // the empty case gets a store of its own.
  assert.deepEqual(position(store(), TODAY), { assets: 0, debts: 0, netWorth: 0, investedMonthly: 0, running: 0, unconverted: 0 })

  const s = store()
  addAccountAsIs(s, { name: 'Bank', type: 'checking', amount: 4000 }, TODAY)
  addAccountAsIs(s, { name: 'Card', type: 'credit', amount: 600 }, TODAY)
  addAccountAsIs(s, { name: 'Car loan', type: 'loan', amount: 9000 }, TODAY)
  const broker = addAccountAsIs(s, { name: 'Broker', type: 'investment', amount: 25000 }, TODAY)
  addPropertyAsIs(s, { name: 'Home', value: 300000 }, TODAY)
  s.recurring = [
    { id: 'r1', accountId: broker.id, kind: 'security', symbol: 'VTI', name: 'VTI', currency: 'USD', amount: 500, amountAsOf: TODAY, frequency: 'monthly', startDate: '2026-01-05', instalments: [], createdAt: 1 },
    { id: 'r2', accountId: broker.id, kind: 'mf', symbol: '120503', name: 'Index fund', currency: 'INR', amount: 9000, amountAsOf: TODAY, frequency: 'monthly', startDate: '2026-01-05', instalments: [], createdAt: 2 },
    // Paused: it is not going in right now.
    { id: 'r3', accountId: broker.id, kind: 'security', symbol: 'QQQ', name: 'QQQ', currency: 'USD', amount: 1000, amountAsOf: TODAY, frequency: 'monthly', startDate: '2026-01-05', pauses: [{ from: '2026-11-01' }], instalments: [], createdAt: 3 },
  ]

  const figures = position(s, TODAY)
  assert.equal(figures.assets, 329000)
  assert.equal(figures.debts, 9600)
  assert.equal(figures.netWorth, 319400)
  // 500 dollars and 9,000 rupees at 90 to the dollar.
  assert.equal(figures.investedMonthly, 600)
  assert.equal(figures.running, 2)
})
