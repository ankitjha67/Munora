import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { checkSplits, dateProblem, defaultAccountId, parseAmount, splitDrafts } from '../src/lib/txForm'
import type { Account } from '../src/lib/types'

const draft = (amount: string, categoryId?: string) => ({ id: `s_${amount}_${categoryId ?? ''}`, amount, categoryId })

test('an amount field is a number or nothing', () => {
  assert.equal(parseAmount('42.50'), 42.5)
  assert.equal(parseAmount(' 0.99 '), 0.99)
  assert.equal(parseAmount('-0.5'), -0.5)
  assert.equal(parseAmount('0'), 0)
  for (const bad of ['', '   ', '-', '.', 'abc', '1,5', 'Infinity', 'NaN']) assert.equal(parseAmount(bad), null, `"${bad}"`)
})

test('splits that add up are accepted, to the cent', () => {
  const ok = checkSplits([draft('30', 'c1'), draft('70', 'c2')], 100)
  assert.equal(ok.problem, null)
  assert.deepEqual(ok.splits.map((s) => [s.amount, s.categoryId]), [[30, 'c1'], [70, 'c2']])
  assert.equal(ok.sum, 100)
  assert.equal(ok.remaining, 0)
  // Three thirds of ten: binary floats do not add up exactly, cents do.
  assert.equal(checkSplits([draft('3.33'), draft('3.33'), draft('3.34')], 10).problem, null)
  assert.equal(checkSplits([draft('0.1'), draft('0.2')], 0.3).problem, null)
})

test('amounts that start with a zero can be typed', () => {
  // The old field kept numbers and showed "" for 0, so "0.99" could not be entered.
  const c = checkSplits([draft('0.99', 'c1'), draft('9.01', 'c2')], 10)
  assert.equal(c.problem, null)
  assert.deepEqual(c.splits.map((s) => s.amount), [0.99, 9.01])
})

test('splits that do not add up say how far off they are', () => {
  const short = checkSplits([draft('30'), draft('60')], 100)
  assert.equal(short.problem, 'Splits must add up to the transaction amount.')
  assert.equal(short.remaining, 10)
  const over = checkSplits([draft('80'), draft('30')], 100)
  assert.equal(over.remaining, -10)
  assert.ok(over.problem)
})

test('an empty or zero split is refused before the sum is looked at', () => {
  assert.equal(checkSplits([draft('100'), draft('')], 100).problem, 'Give every split an amount.')
  assert.equal(checkSplits([draft('100'), draft('-')], 100).problem, 'Give every split an amount.')
  assert.equal(checkSplits([draft('100'), draft('0')], 100).problem, 'A split cannot be zero. Remove it or give it an amount.')
})

test('a part going the other way takes a minus sign', () => {
  // A 100 purchase: 110 of goods and a 10 refund inside it.
  const c = checkSplits([draft('110', 'c1'), draft('-10', 'c2')], 100)
  assert.equal(c.problem, null)
  assert.deepEqual(c.splits.map((s) => s.amount), [110, -10])
})

test('no splits is fine, and so is a single one that covers the amount', () => {
  assert.equal(checkSplits([], 100).problem, null)
  assert.deepEqual(checkSplits([], 100).splits, [])
  assert.equal(checkSplits([draft('100', 'c1')], 100).problem, null)
  // With no amount typed yet there is nothing to compare the parts to.
  assert.equal(checkSplits([draft('40'), draft('60')], null).problem, null)
})

test('stored splits are shown in the direction of the transaction and round-trip', () => {
  const stored = [{ id: 'a', amount: -30, categoryId: 'c1' }, { id: 'b', amount: -70, notes: 'half' }]
  const drafts = splitDrafts(stored, -1)
  assert.deepEqual(drafts.map((d) => d.amount), ['30', '70'])
  const back = checkSplits(drafts, 100)
  assert.equal(back.problem, null)
  // The editor puts the sign back; ids, categories and notes are untouched.
  assert.deepEqual(back.splits.map((s) => ({ ...s, amount: s.amount * -1 })), stored)
  assert.deepEqual(splitDrafts(undefined), [])
  assert.deepEqual(splitDrafts([{ id: 'a', amount: 25 }], 1).map((d) => d.amount), ['25'])
})

test('a date must be a real day with a four-digit year', () => {
  assert.equal(dateProblem('2026-02-28'), null)
  assert.equal(dateProblem('2024-02-29'), null)
  assert.equal(dateProblem(''), 'Choose a date.')
  // What a date field hands over when the year box is over-typed.
  for (const bad of ['20266-01-01', '2026-02-30', '2026-13-01', '0026-01-01', '2026-1-1', 'tomorrow']) assert.ok(dateProblem(bad), bad)
})

test('a new transaction starts on a shown account whose balance follows its transactions', () => {
  const acct = (id: string, extra: Partial<Account> = {}): Account => ({ id, name: id, type: 'checking', openingBalance: 0, openingDate: '2025-01-01', ...extra })
  const valued = { balanceHistory: [{ month: '2026-01', balance: 5 }] }
  assert.equal(defaultAccountId([acct('hidden', { hidden: true }), acct('house', valued), acct('bank')]), 'bank')
  // An empty history is not a history.
  assert.equal(defaultAccountId([acct('house', valued), acct('bank', { balanceHistory: [] })]), 'bank')
  // Only hand-valued accounts are shown: better one of those than a hidden ledger.
  assert.equal(defaultAccountId([acct('hidden', { hidden: true }), acct('house', valued)]), 'house')
  // Everything hidden: still an account, never an empty id that saves nowhere.
  assert.equal(defaultAccountId([acct('hidden', { hidden: true })]), 'hidden')
  assert.equal(defaultAccountId([]), '')
})
