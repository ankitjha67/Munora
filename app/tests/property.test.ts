import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { propertyPerformance, propertyRunning } from '../src/lib/property'
import { emptyStore } from '../src/lib/types'
import type { Store, Transaction } from '../src/lib/types'

const near = (a: number, b: number, tolerance = 0.01) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not within ${tolerance} of ${b}`)

const TODAY = '2026-07-15'

/**
 * A rented flat with a mortgage. Each month: 2,000 rent in, 1,200 to the lender,
 * 100 of repairs. The mortgage balance falls by 400 a month, so 800 of each payment
 * is interest.
 */
function landlord(months: string[], opts: { lender?: string; mortgageCategory?: string } = {}): Store {
  const s = emptyStore()
  s.categoryGroups = [
    { id: 'g_flat', name: 'Flat', kind: 'expense', color: '#111111' },
    { id: 'g_in', name: 'Income', kind: 'income', color: '#222222' },
  ]
  s.categories = [
    { id: 'c_rent', groupId: 'g_in', name: 'Rent received' },
    { id: 'c_mort', groupId: 'g_flat', name: opts.mortgageCategory ?? 'Mortgage' },
    { id: 'c_fix', groupId: 'g_flat', name: 'Repairs' },
  ]
  s.accounts = [
    { id: 'a_bank', name: 'Bank', type: 'checking', openingBalance: 0, openingDate: '2020-01-01' },
    { id: 'a_val', name: 'Flat value', type: 'real_estate', openingBalance: 0, openingDate: '2020-01-01', balanceHistory: [{ month: '2026-06', balance: 300000 }] },
    {
      id: 'a_mort',
      name: 'Flat mortgage',
      type: 'loan',
      institution: opts.lender ?? 'Home Lender',
      openingBalance: -200000,
      openingDate: '2020-01-01',
      // Owed 200,000 at the end of 2025-06, falling 400 a month from 2025-07 on.
      balanceHistory: Array.from({ length: 13 }, (_, i) => {
        const total = 2025 * 12 + 5 + i
        return { month: `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`, balance: -(200000 - 400 * i) }
      }),
    },
  ]
  const tx: Transaction[] = []
  let n = 0
  for (const m of months) {
    tx.push({ id: `r${n}`, date: `${m}-03`, merchant: 'Tenant', amount: 2000, accountId: 'a_bank', categoryId: 'c_rent' })
    tx.push({ id: `m${n}`, date: `${m}-05`, merchant: 'Home Lender', amount: -1200, accountId: 'a_bank', categoryId: 'c_mort' })
    tx.push({ id: `f${n}`, date: `${m}-20`, merchant: 'Plumber', amount: -100, accountId: 'a_bank', categoryId: 'c_fix' })
    n++
  }
  s.transactions = tx
  s.properties = [{ id: 'p', name: 'Flat', valuationAccountId: 'a_val', mortgageAccountId: 'a_mort', incomeCategoryId: 'c_rent', expenseGroupId: 'g_flat' }]
  return s
}

const monthsBack = (count: number, endMonth = '2026-06'): string[] => {
  const [y, m] = endMonth.split('-').map(Number)
  return Array.from({ length: count }, (_, i) => {
    const total = y * 12 + (m - 1) - (count - 1 - i)
    return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`
  })
}

test('a full year: principal repaid is left out of costs, interest is kept', () => {
  const s = landlord(monthsBack(12))
  const r = propertyRunning(s, s.properties[0], TODAY)
  assert.equal(r.months, 12)
  near(r.annualRent, 24000)
  near(r.annualPrincipal, 4800)
  // 12 x (1,200 payment + 100 repairs) less 4,800 of principal.
  near(r.annualCosts, 15600 - 4800)
})

test('four months of records are scaled up to a year, not read as one', () => {
  const s = landlord(monthsBack(4))
  const r = propertyRunning(s, s.properties[0], TODAY)
  assert.equal(r.months, 4)
  near(r.annualRent, 24000)
  near(r.annualPrincipal, 4800)
  near(r.annualCosts, 10800)
})

test('yields are measured against the current value', () => {
  const s = landlord(monthsBack(12))
  const perf = propertyPerformance(s, s.properties[0], TODAY)
  assert.equal(perf.value, 300000)
  near(perf.grossYield!, 24000 / 300000, 1e-9)
  near(perf.netYield!, (24000 - 10800) / 300000, 1e-9)
  // 200,000 less twelve months at 400.
  near(perf.mortgageBalance, 195200)
  near(perf.equity, 300000 - 195200)
  assert.equal(perf.runningMonths, 12)
})

test('principal is never taken out when no loan payment can be seen among the costs', () => {
  // The lender is paid from a category that does not look like a loan, by another name.
  const s = landlord(monthsBack(12), { lender: 'Some Other Bank', mortgageCategory: 'Service charge' })
  const r = propertyRunning(s, s.properties[0], TODAY)
  assert.equal(r.annualPrincipal, 0)
  near(r.annualCosts, 15600)
})

test('the payment is recognised by its category name when the lender is not the merchant', () => {
  const s = landlord(monthsBack(12), { lender: 'Some Other Bank', mortgageCategory: 'Home loan EMI' })
  near(propertyRunning(s, s.properties[0], TODAY).annualPrincipal, 4800)
})

test('principal taken out is capped at the payments made', () => {
  const s = landlord(monthsBack(12))
  // A lump-sum prepayment made outside the tracked costs drops the balance by 100,000.
  const mort = s.accounts.find((a) => a.id === 'a_mort')!
  mort.balanceHistory![mort.balanceHistory!.length - 1].balance = -95200
  const r = propertyRunning(s, s.properties[0], TODAY)
  near(r.annualPrincipal, 14400)
  near(r.annualCosts, 1200)
})

test('a property with no records has no yearly figures', () => {
  const s = landlord([])
  const r = propertyRunning(s, s.properties[0], TODAY)
  assert.deepEqual(r, { annualRent: 0, annualCosts: 0, annualPrincipal: 0, months: 0 })
  const perf = propertyPerformance(s, s.properties[0], TODAY)
  assert.equal(perf.grossYield, 0)
  assert.equal(perf.runningMonths, 0)
})

test('the month in progress alone gives a rough estimate weighted by the days elapsed', () => {
  const s = landlord(['2026-07'])
  const r = propertyRunning(s, s.properties[0], TODAY)
  // Records start on the 3rd; 13 of July's 31 days have passed by the 15th.
  near(r.months, 13 / 31, 1e-9)
  near(r.annualRent, (2000 * 12) / (13 / 31))
})

test('a refund in the expense group lowers the costs', () => {
  const s = landlord(monthsBack(12))
  s.transactions.push({ id: 'refund', date: '2026-05-11', merchant: 'Plumber', amount: 300, accountId: 'a_bank', categoryId: 'c_fix' })
  near(propertyRunning(s, s.properties[0], TODAY).annualCosts, 10800 - 300)
})
