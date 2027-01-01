// Recognizing rows that are already in the account. Covers audit finding I6.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { emptyStore } from '../src/lib/types'
import type { Store, Transaction } from '../src/lib/types'
import { buildTransactions, categorizeAndDedupe, findDuplicates, markDuplicates, readStatement, recheckDuplicates } from '../src/lib/statements/parse'
import { categorizeRows } from '../src/lib/statements/categorize'
import type { CategorizedRow } from '../src/lib/statements/types'

function storeWith(transactions: Transaction[] = []): Store {
  const s = emptyStore()
  s.categoryGroups = [{ id: 'g_exp', name: 'Spending', kind: 'expense', color: '#000' }]
  s.categories = [
    { id: 'c_ride', groupId: 'g_exp', name: 'Rideshare' },
    { id: 'c_coffee', groupId: 'g_exp', name: 'Coffee shops' },
  ]
  s.accounts = [
    { id: 'acc_1', name: 'Checking', type: 'checking', openingBalance: 0, openingDate: '2026-01-01' },
    { id: 'acc_2', name: 'Savings', type: 'savings', openingBalance: 0, openingDate: '2026-01-01' },
  ]
  s.transactions = transactions
  return s
}

const tx = (over: Partial<Transaction>): Transaction => ({ id: `t_${Math.random()}`, date: '2026-09-04', merchant: 'Transport for London', amount: -2.8, accountId: 'acc_1', ...over })

/** Read statement text and run it through the same steps the Import page does. */
const review = (text: string, store: Store, accountId = 'acc_1'): CategorizedRow[] => categorizeAndDedupe(readStatement(text, 'text').rows, store, accountId)
/** Commit the ticked rows, as the Import button does. */
const commit = (rows: CategorizedRow[], store: Store, accountId = 'acc_1') => {
  const added = buildTransactions(rows, accountId)
  store.transactions.push(...added)
  return added
}
const flags = (rows: CategorizedRow[]) => rows.map((r) => !!r.duplicate)

const TRAVEL = ['2026-09-04 TFL TRAVEL CHARGE -2.80', '2026-09-04 TFL TRAVEL CHARGE -2.80', '2026-09-05 COSTA COFFEE -3.40'].join('\n')

test('I6 two identical lines in one statement are two purchases', () => {
  const store = storeWith()
  const rows = review(TRAVEL, store)
  assert.equal(rows.length, 3)
  assert.deepEqual(flags(rows), [false, false, false])
  assert.equal(rows.every((r) => r.include), true)
  assert.equal(commit(rows, store).length, 3)
})

test('I6 importing the same statement a second time adds nothing', () => {
  const store = storeWith()
  commit(review(TRAVEL, store), store)
  const again = review(TRAVEL, store)
  assert.deepEqual(flags(again), [true, true, true])
  assert.equal(again.every((r) => !r.include && r.duplicateKind === 'same'), true)
  assert.equal(commit(again, store).length, 0)
  assert.equal(store.transactions.length, 3)
})

test('I6 the check counts: three identical rows against one already held brings in two', () => {
  const store = storeWith([tx({ notes: 'TFL TRAVEL CHARGE' })])
  const three = Array(3).fill('2026-09-04 TFL TRAVEL CHARGE -2.80').join('\n')
  const rows = review(three, store)
  assert.deepEqual(flags(rows), [true, false, false])
  assert.equal(commit(rows, store).length, 2)

  // and the other way round: two rows against three held brings in none
  const held = storeWith([tx({ notes: 'TFL TRAVEL CHARGE' }), tx({ notes: 'TFL TRAVEL CHARGE' }), tx({ notes: 'TFL TRAVEL CHARGE' })])
  const two = review(Array(2).fill('2026-09-04 TFL TRAVEL CHARGE -2.80').join('\n'), held)
  assert.deepEqual(flags(two), [true, true])
  assert.equal(commit(two, held).length, 0)
})

test('I6 an overlapping statement brings in only the rows that are new', () => {
  const store = storeWith()
  commit(review(TRAVEL, store), store)
  const next = ['2026-09-04 TFL TRAVEL CHARGE -2.80', '2026-09-04 TFL TRAVEL CHARGE -2.80', '2026-09-05 COSTA COFFEE -3.40', '2026-09-06 TFL TRAVEL CHARGE -2.80', '2026-09-06 COSTA COFFEE -3.40'].join('\n')
  const rows = review(next, store)
  // The same wording on another day is another journey, not the same one posted twice.
  assert.deepEqual(flags(rows), [true, true, true, false, false])
  assert.equal(commit(rows, store).length, 2)
})

test('I6 a row flagged as a duplicate is imported when it is ticked in review', () => {
  const store = storeWith()
  commit(review(TRAVEL, store), store)
  const again = review(TRAVEL, store)
  assert.equal(again[0].duplicate, true)
  assert.match(again[0].duplicateOf ?? '', /Transport for London on 2026-09-04/)
  const ticked = again.map((r, i) => (i === 0 ? { ...r, include: true } : r))
  const added = commit(ticked, store)
  assert.equal(added.length, 1)
  assert.equal(added[0].amount, -2.8)
  assert.equal(store.transactions.length, 4)
})

test('I6 a renamed merchant is still recognized by the wording of the statement', () => {
  const store = storeWith()
  const added = commit(review(TRAVEL, store), store)
  // The statement wording is kept in the notes whenever it differs from the merchant shown.
  assert.equal(added[2].merchant, 'Costa Coffee')
  assert.equal(added[2].notes, 'COSTA COFFEE')
  for (const t of store.transactions) t.merchant = t.merchant === 'Costa Coffee' ? 'Coffee with Sam' : 'Commute'
  const again = review(TRAVEL, store)
  assert.deepEqual(flags(again), [true, true, true])

  // The same holds when the name was changed in review, before the first import.
  const other = storeWith()
  commit(review(TRAVEL, other).map((r) => ({ ...r, merchant: 'Renamed in review', edited: true })), other)
  assert.deepEqual(flags(review(TRAVEL, other)), [true, true, true])
})

test('I6 only the account being imported into is checked', () => {
  const store = storeWith([tx({ accountId: 'acc_2', notes: 'TFL TRAVEL CHARGE' })])
  const rows = review('2026-09-04 TFL TRAVEL CHARGE -2.80', store, 'acc_1')
  assert.deepEqual(flags(rows), [false])

  const moved = recheckDuplicates(rows, store, 'acc_2')
  assert.deepEqual(flags(moved), [true])
  assert.equal(moved[0].include, false)

  const back = recheckDuplicates(moved, store, 'acc_1')
  assert.deepEqual(flags(back), [false])
  assert.equal(back[0].include, true)
  assert.equal(back[0].duplicateOf, undefined)
})

test('I6 the same purchase seen in an alert and then on the statement is a possible duplicate', () => {
  // The alert arrived on the 26th and was imported as "SWIGGY".
  const store = storeWith([tx({ date: '2026-09-26', merchant: 'Swiggy', notes: 'SWIGGY', amount: -432 })])
  const rows = review('27/09/2026 UPI/SWIGGY/Order 8841 -432.00\n27/09/2026 UPI/ZOMATO/Order 17 -432.00', store)
  assert.deepEqual(flags(rows), [true, false])
  assert.equal(rows[0].duplicateKind, 'near')
  assert.equal(rows[0].include, false)
  assert.match(rows[0].duplicateOf ?? '', /a few days apart/)

  // More than three days apart is a new purchase.
  const late = review('01/10/2026 UPI/SWIGGY/Order 9002 -432.00', store)
  assert.deepEqual(flags(late), [false])
})

test('I6 a name that only says what a payment was does not make two rows the same', () => {
  // Both read as "Salary", from different employers.
  const store = storeWith([tx({ date: '2026-09-30', merchant: 'Salary', notes: 'ACME CORP SALARY SEP', amount: 5000 })])
  const rows = review('2026-09-30 SALARY BETA LTD 5,000.00 CR', store)
  assert.equal(rows[0].merchant, 'Salary')
  assert.equal(rows[0].amount, 5000)
  assert.deepEqual(flags(rows), [false])
})

test('I6 a different amount or the opposite direction is never the same row', () => {
  const store = storeWith([tx({ notes: 'TFL TRAVEL CHARGE', amount: -2.8 })])
  const found = findDuplicates(
    [
      { date: '2026-09-04', description: 'TFL TRAVEL CHARGE', merchant: 'Transport for London', amount: 2.8 },
      { date: '2026-09-04', description: 'TFL TRAVEL CHARGE', merchant: 'Transport for London', amount: -2.81 },
      { date: '2026-09-04', description: 'TFL TRAVEL CHARGE', merchant: 'Transport for London', amount: -2.8 },
    ],
    store.transactions,
  )
  assert.deepEqual(found.map((m) => !!m), [false, false, true])
})

test('I6 flipping a sign in review rechecks the row, and a tick set by hand is kept', () => {
  const store = storeWith([tx({ notes: 'TFL TRAVEL CHARGE', amount: -2.8 })])
  const rows = review('2026-09-04 TFL TRAVEL CHARGE 2.80 CR\n2026-09-05 COSTA COFFEE -3.40', store)
  assert.deepEqual(rows.map((r) => r.amount), [2.8, -3.4])
  assert.deepEqual(flags(rows), [false, false])

  // The user unticks the coffee, then flips the first row to money out.
  const edited = rows.map((r, i) => (i === 1 ? { ...r, include: false } : { ...r, amount: -r.amount }))
  const checked = recheckDuplicates(edited, store, 'acc_1')
  assert.deepEqual(flags(checked), [true, false])
  assert.equal(checked[0].include, false)
  assert.equal(checked[1].include, false) // not a duplicate, and still unticked by the user

  // Ticking the flagged row survives another recheck, because nothing about it changed.
  const ticked = checked.map((r, i) => (i === 0 ? { ...r, include: true } : r))
  const rechecked = recheckDuplicates(ticked, store, 'acc_1')
  assert.equal(rechecked[0].duplicate, true)
  assert.equal(rechecked[0].include, true)
})

// ---------- several listings in one import (an email scan) ----------

const item = (origin: string, date: string, description: string, merchant: string, amount: number) => ({ origin, date, description, merchant, amount })
const kinds = (found: ReturnType<typeof findDuplicates>) => found.map((m) => (m ? `${m.near ? 'near' : 'same'}${m.inBatch ? ' in import' : ' held'}` : 'new'))

test('I6 a statement and the alerts for the same payments, read in one go, are matched with each other', () => {
  const rows = [
    item('alerts HDFC Bank', '2026-09-26', 'SWIGGY', 'Swiggy', -432),
    item('alerts HDFC Bank', '2026-09-27', 'TFL', 'Transport for London', -2.8),
    item('alerts HDFC Bank', '2026-09-27', 'TFL', 'Transport for London', -2.8),
    item('mail 3 file 1', '2026-09-27', 'UPI/SWIGGY/Order 8841', 'Swiggy', -432),
    item('mail 3 file 1', '2026-09-27', 'TFL TRAVEL CHARGE', 'Transport for London', -2.8),
    item('mail 3 file 1', '2026-09-27', 'TFL TRAVEL CHARGE', 'Transport for London', -2.8),
    item('mail 3 file 1', '2026-09-27', 'TFL TRAVEL CHARGE', 'Transport for London', -2.8),
  ]
  // Two alerts from one sender are two fares. The statement repeats both and adds a third.
  assert.deepEqual(kinds(findDuplicates(rows, [])), ['new', 'new', 'new', 'near in import', 'same in import', 'same in import', 'new'])
  // With no listing named, the rows are one file and nothing in it is compared.
  assert.deepEqual(kinds(findDuplicates(rows.map(({ origin: _origin, ...r }) => r), [])), ['new', 'new', 'new', 'new', 'new', 'new', 'new'])
})

test('I6 every listing is weighed against what is held, whatever the listing before it matched', () => {
  const store = storeWith([tx({ date: '2026-09-26', merchant: 'Swiggy', notes: 'SWIGGY', amount: -432 })])
  const rows = [item('alerts HDFC Bank', '2026-09-26', 'SWIGGY', 'Swiggy', -432), item('mail 3 file 1', '2026-09-27', 'UPI/SWIGGY/Order 8841', 'Swiggy', -432)]
  // One payment: held already, reported again by the alert and again by the statement.
  assert.deepEqual(kinds(findDuplicates(rows, store.transactions)), ['same held', 'near held'])
})

test('I6 a wallet receipt and the bank alert for the same payment count once, two payments count twice', () => {
  const rows = [
    item('alerts PhonePe', '2026-09-27', 'SWIGGY', 'Swiggy', -432),
    item('alerts PhonePe', '2026-09-27', 'SWIGGY', 'Swiggy', -432),
    item('alerts HDFC Bank', '2026-09-27', 'swiggy@icici SWIGGY', 'Swiggy', -432),
    item('alerts HDFC Bank', '2026-09-27', 'swiggy@icici SWIGGY', 'Swiggy', -432),
    item('alerts HDFC Bank', '2026-09-27', 'swiggy@icici SWIGGY', 'Swiggy', -432),
  ]
  assert.deepEqual(kinds(findDuplicates(rows, [])), ['new', 'new', 'same in import', 'same in import', 'new'])
})

test('I6 a row repeated inside the import says so, and can still be ticked', () => {
  const store = storeWith()
  const rows = categorizeRows(
    [
      { id: 'a', date: '2026-09-27', description: 'SWIGGY', amount: -432, raw: 'alert', origin: 'alerts HDFC Bank' },
      { id: 'b', date: '2026-09-27', description: 'UPI/SWIGGY/Order 8841', amount: -432, raw: 'statement', origin: 'mail 2 file 1' },
    ],
    store,
  )
  assert.equal(markDuplicates(rows, store, 'acc_1'), 1)
  assert.deepEqual(flags(rows), [false, true])
  assert.equal(rows[1].duplicateOf, 'Same as Swiggy on 2026-09-27, also in this import')
  assert.equal(commit(rows, store).length, 1)
  assert.equal(commit(rows.map((r) => ({ ...r, include: true })), storeWith()).length, 2)
})

test('a line is recognized again after its merchant and its notes were both rewritten', () => {
  const store = storeWith()
  const added = commit(review(TRAVEL, store), store)
  assert.deepEqual(added.map((t) => t.importedAs), ['TFL TRAVEL CHARGE', 'TFL TRAVEL CHARGE', 'COSTA COFFEE'])
  // Everything a person can edit is edited: the name, the notes, the category.
  for (const t of store.transactions) {
    t.merchant = t.merchant === 'Costa Coffee' ? 'Coffee with Sam' : 'Commute'
    t.notes = 'my own note'
    t.categoryId = 'c_coffee'
  }
  const again = review(TRAVEL, store)
  assert.deepEqual(flags(again), [true, true, true])
  assert.equal(commit(again, store).length, 0)
  assert.equal(store.transactions.length, 3)
})

test('transactions imported before the wording had a field of its own are still matched by their notes', () => {
  const store = storeWith([tx({ merchant: 'Commute', notes: 'TFL TRAVEL CHARGE' }), tx({ merchant: 'Commute', notes: 'TFL TRAVEL CHARGE' })])
  assert.deepEqual(flags(review(TRAVEL, store)), [true, true, false])
})

test('the same wording on a nearby day is another payment, with or without the new field', () => {
  // A daily fare: yesterday's is held, today's is new.
  for (const held of [tx({ date: '2026-09-03', importedAs: 'TFL TRAVEL CHARGE' }), tx({ date: '2026-09-03', notes: 'TFL TRAVEL CHARGE' }), tx({ date: '2026-09-03', merchant: 'TFL TRAVEL CHARGE' })]) {
    const rows = review('2026-09-04 TFL TRAVEL CHARGE -2.80', storeWith([held]))
    assert.deepEqual(flags(rows), [false])
  }
})

test('a file imported through the CSV dialog is recognized after its merchants are renamed', () => {
  // The dialog stores the cell as the merchant and as importedAs; the person then tidies the name.
  const held = [tx({ date: '2026-12-01', merchant: 'Groceries run', amount: -23.45, importedAs: 'Albert Heijn 1234' })]
  const rows = [{ date: '2026-12-01', amount: -23.45, description: 'Albert Heijn 1234', merchant: 'Albert Heijn 1234' }]
  assert.equal(!!findDuplicates(rows, held, { near: false })[0], true)
  // Without the field there is nothing left to tell it by.
  assert.equal(!!findDuplicates(rows, [{ ...held[0], importedAs: undefined }], { near: false })[0], false)
})
