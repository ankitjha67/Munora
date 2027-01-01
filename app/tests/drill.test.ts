import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { drillDown, monthSpending, sankeyDrill } from '../src/lib/drill'
import { emptyStore } from '../src/lib/types'
import type { Store } from '../src/lib/types'
import { flowsInRange, futureTx, incomeRows, needsReviewCount, reviewTx, sankeyData, spendingRows, uncategorizedCount, uncategorizedTx } from '../src/lib/selectors'

const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 0.005, `${msg ?? ''} expected ${a} to be ${b}`)
const RANGE = { start: '2026-01-01', end: '2026-03-31' }

/** Base currency USD; one rupee account at 80 to the dollar. */
function books(): Store {
  const s = emptyStore()
  s.fx = { pivot: 'USD', rates: { USD: 1, INR: 80 }, fetchedAt: 1 }
  s.categoryGroups = [
    { id: 'g_food', name: 'Food', kind: 'expense', color: '#111111' },
    { id: 'g_home', name: 'Home', kind: 'expense', color: '#333333' },
    { id: 'g_pay', name: 'Pay', kind: 'income', color: '#222222' },
  ]
  s.categories = [
    { id: 'c_groc', groupId: 'g_food', name: 'Groceries' },
    { id: 'c_out', groupId: 'g_food', name: 'Eating out' },
    { id: 'c_fix', groupId: 'g_home', name: 'Repairs' },
    { id: 'c_salary', groupId: 'g_pay', name: 'Salary' },
  ]
  s.accounts = [
    { id: 'a_usd', name: 'Checking', type: 'checking', openingBalance: 0, openingDate: '2025-01-01' },
    { id: 'a_inr', name: 'Rupee account', type: 'savings', openingBalance: 0, openingDate: '2025-01-01', currency: 'INR' },
    { id: 'a_gone', name: 'Old card', type: 'credit', openingBalance: 0, openingDate: '2025-01-01', hidden: true },
  ]
  s.transactions = [
    { id: 't1', date: '2026-01-05', merchant: 'Market', amount: -50, accountId: 'a_usd', categoryId: 'c_groc' },
    // 8,000 rupees of groceries is 100 dollars.
    { id: 't2', date: '2026-01-20', merchant: 'Kirana', amount: -8000, accountId: 'a_inr', categoryId: 'c_groc' },
    // One purchase, two categories: 30 of groceries and 70 of repairs.
    { id: 't3', date: '2026-02-10', merchant: 'Superstore', amount: -100, accountId: 'a_usd', splits: [{ id: 's1', amount: -30, categoryId: 'c_groc' }, { id: 's2', amount: -70, categoryId: 'c_fix' }] },
    { id: 't4', date: '2026-02-11', merchant: 'Cafe', amount: -12, accountId: 'a_usd', categoryId: 'c_out' },
    { id: 't5', date: '2026-02-12', merchant: 'Mystery', amount: -9, accountId: 'a_usd' },
    { id: 't6', date: '2026-02-28', merchant: 'Employer', amount: 3000, accountId: 'a_usd', categoryId: 'c_salary' },
    { id: 't7', date: '2026-03-01', merchant: 'Refund desk', amount: 20, accountId: 'a_usd' },
    // Left out of every report: a transfer, a hidden row, and a row on a hidden account.
    { id: 't8', date: '2026-03-02', merchant: 'To savings', amount: -500, accountId: 'a_usd', transfer: true },
    { id: 't9', date: '2026-03-03', merchant: 'Ghost', amount: -40, accountId: 'a_usd', hidden: true, needsReview: true },
    { id: 't10', date: '2026-03-04', merchant: 'Old card fee', amount: -15, accountId: 'a_gone', needsReview: true },
  ]
  return s
}

test('a category drill-down totals in the base currency and counts only its part of a split', () => {
  const s = books()
  const d = drillDown(s, RANGE, { kind: 'cat', id: 'c_groc', title: 'Groceries' })
  assert.deepEqual(d.txs.map((t) => t.id), ['t3', 't2', 't1'], 'newest first')
  // 50 + 100 (the rupee purchase converted) + 30 (one split of the 100).
  near(d.total, -180)
  // Adding the rows up as they are stored gives -8,150, which is no currency at all.
  near(d.txs.reduce((a, t) => a + t.amount, 0), -8150)
  // The drill-down agrees with the row that was clicked to open it.
  near(-d.total, spendingRows(s, RANGE, 'categories').find((r) => r.key === 'c_groc')!.amount)
})

test('every breakdown row drills down to its own amount', () => {
  const s = books()
  for (const row of spendingRows(s, RANGE, 'groups')) near(-drillDown(s, RANGE, { kind: 'group', id: row.key, title: row.name }).total, row.amount, `group ${row.name}`)
  for (const row of spendingRows(s, RANGE, 'categories')) near(-drillDown(s, RANGE, { kind: 'cat', id: row.key, title: row.name }).total, row.amount, `category ${row.name}`)
  for (const row of spendingRows(s, RANGE, 'merchants')) near(-drillDown(s, RANGE, { kind: 'merchant', id: row.key, title: row.name, side: 'expense' }).total, row.amount, `merchant ${row.name}`)
  for (const row of incomeRows(s, RANGE, 'categories')) near(drillDown(s, RANGE, { kind: 'incomeCat', id: row.key, title: row.name }).total, row.amount, `income ${row.name}`)
  for (const row of incomeRows(s, RANGE, 'merchants')) near(drillDown(s, RANGE, { kind: 'merchant', id: row.key, title: row.name, side: 'income' }).total, row.amount, `payer ${row.name}`)
})

test('money with no category is reachable on both sides', () => {
  const s = books()
  assert.deepEqual(drillDown(s, RANGE, { kind: 'cat', id: 'uncat', title: 'Uncategorized' }).txs.map((t) => t.id), ['t5'])
  assert.deepEqual(drillDown(s, RANGE, { kind: 'group', id: 'uncat', title: 'Uncategorized' }).txs.map((t) => t.id), ['t5'])
  assert.deepEqual(drillDown(s, RANGE, { kind: 'incomeCat', id: 'uncat_inc', title: 'Uncategorized income' }).txs.map((t) => t.id), ['t7'])
})

test('a transaction with two matching splits is listed once and counted in full', () => {
  const s = books()
  s.transactions.find((t) => t.id === 't3')!.splits = [{ id: 's1', amount: -30, categoryId: 'c_groc' }, { id: 's2', amount: -70, categoryId: 'c_out' }]
  const d = drillDown(structuredClone(s), RANGE, { kind: 'group', id: 'g_food', title: 'Food' })
  assert.equal(d.txs.filter((t) => t.id === 't3').length, 1)
  near(d.total, -(50 + 100 + 100 + 12))
})

test('every Sankey node opens the list its band is drawn from', () => {
  const s = books()
  for (const grouping of ['groups', 'categories'] as const) {
    const { nodes } = sankeyData(s, RANGE, grouping)
    for (const n of nodes) {
      const d = sankeyDrill(n, grouping)
      if (n.id === 'hub' || n.id === 'savings') {
        assert.equal(d, null, `${n.id} has no list of its own`)
        continue
      }
      assert.ok(d, `${n.id} opens a list`)
      const got = drillDown(s, RANGE, d)
      assert.ok(got.txs.length > 0, `${n.id} lists something`)
      near(Math.abs(got.total), n.amount, `${n.id} total`)
    }
  }
})

test('a group that nets a refund still opens its own transactions', () => {
  const s = books()
  // Repairs: 70 spent, 200 refunded. The node moves to the money-in side.
  s.transactions.push({ id: 't11', date: '2026-03-10', merchant: 'Builder', amount: 200, accountId: 'a_usd', categoryId: 'c_fix' })
  const { nodes } = sankeyData(s, RANGE, 'groups')
  const node = nodes.find((n) => n.id === 'src_refund_g_home')
  assert.ok(node, 'the refund is drawn as a source')
  assert.equal(node.side, 'source')
  const d = sankeyDrill(node, 'groups')
  assert.deepEqual(d, { kind: 'group', id: 'g_home', title: 'Home (net refund)' })
  // Reading the id as "income category refund_g_home", as the page once did, finds nothing.
  assert.equal(drillDown(s, RANGE, { kind: 'incomeCat', id: 'refund_g_home', title: '' }).txs.length, 0)
  const got = drillDown(s, RANGE, d!)
  assert.deepEqual(got.txs.map((t) => t.id), ['t11', 't3'])
  near(got.total, 130)
})

test('a month of spending can be narrowed to the rows being charted', () => {
  const s = books()
  const all = monthSpending(s, RANGE, '2026-02', 'categories', new Set())
  assert.deepEqual(all.txs.map((t) => t.id), ['t5', 't4', 't3'])
  near(all.total, -(100 + 12 + 9))
  const groceries = monthSpending(s, RANGE, '2026-02', 'categories', new Set(['c_groc']))
  assert.deepEqual(groceries.txs.map((t) => t.id), ['t3'])
  near(groceries.total, -30)
  const food = monthSpending(s, RANGE, '2026-02', 'groups', new Set(['g_food']))
  near(food.total, -42)
  const byShop = monthSpending(s, RANGE, '2026-01', 'merchants', new Set(['Kirana']))
  near(byShop.total, -100)
})

test('the work queues are what the sidebar badges count, whatever the dates', () => {
  const s = books()
  // Not hidden, not a transfer, not on a hidden account, no category, no splits.
  assert.deepEqual(uncategorizedTx(s).map((t) => t.id), ['t5', 't7'])
  assert.equal(uncategorizedCount(s), 2)
  // A hidden row does not ask for review; one on a hidden account still does.
  assert.deepEqual(reviewTx(s).map((t) => t.id), ['t10'])
  assert.equal(needsReviewCount(s), 1)
  // Something dated years ago is still in the queue.
  s.transactions.unshift({ id: 't0', date: '2019-06-01', merchant: 'Long ago', amount: -5, accountId: 'a_usd', needsReview: true })
  const later = structuredClone(s)
  assert.deepEqual(uncategorizedTx(later).map((t) => t.id), ['t0', 't5', 't7'])
  assert.deepEqual(reviewTx(later).map((t) => t.id), ['t0', 't10'])
})

test('a split with one part left uncategorized is in the queue, and the queue is the money the reports call uncategorized', () => {
  const s = books()
  s.transactions.push({ id: 't12', date: '2026-03-20', merchant: 'Warehouse', amount: -60, accountId: 'a_usd', splits: [{ id: 's3', amount: -45, categoryId: 'c_groc' }, { id: 's4', amount: -15 }] })
  assert.deepEqual(uncategorizedTx(s).map((t) => t.id), ['t5', 't7', 't12'])
  // Every uncategorized flow in the reports belongs to a transaction in the queue, and the other way round.
  const all = { start: '2000-01-01', end: '2026-12-31' }
  const fromReports = new Set(flowsInRange(s, all).filter((f) => !f.categoryId).map((f) => f.tx.id))
  assert.deepEqual([...fromReports].sort(), uncategorizedTx(s).map((t) => t.id).sort())
  // A split whose parts all have categories is not.
  assert.equal(uncategorizedTx(s).some((t) => t.id === 't3'), false)
})

test('transactions dated after the current month have a list of their own', () => {
  const s = books()
  s.transactions.push({ id: 'typo', date: '2027-01-05', merchant: 'Wrong year', amount: -5, accountId: 'a_usd', categoryId: 'c_groc' })
  // Mid-March: the rest of March is still "this month", January next year is not.
  assert.deepEqual(futureTx(s, '2026-03-15').map((t) => t.id), ['typo'])
  assert.deepEqual(futureTx(s, '2026-02-10').map((t) => t.id), ['t7', 't8', 't9', 't10', 'typo'])
  assert.deepEqual(futureTx(s, '2027-01-01'), [])
})
