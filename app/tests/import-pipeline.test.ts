// The Import page's file path from end to end, without the page: a file goes in, rows
// come out read, named, categorized and checked against the account, and a commit puts
// them in the store. Touches audit findings I1 to I7 together.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { emptyStore } from '../src/lib/types'
import type { Store } from '../src/lib/types'
import { buildTransactions, runPipeline } from '../src/lib/statements/parse'
import { learnRules } from '../src/lib/statements/categorize'

function freshStore(): Store {
  const s = emptyStore()
  s.settings.region = 'IN'
  s.settings.currencyCode = 'INR'
  s.categoryGroups = [
    { id: 'g_exp', name: 'Spending', kind: 'expense', color: '#000' },
    { id: 'g_inc', name: 'Income', kind: 'income', color: '#000' },
  ]
  s.categories = [
    { id: 'c_food', groupId: 'g_exp', name: 'Restaurants' },
    { id: 'c_shop', groupId: 'g_exp', name: 'Household' },
    { id: 'c_pay', groupId: 'g_inc', name: 'Salary' },
  ]
  s.accounts = [
    { id: 'acc_1', name: 'HDFC Savings', type: 'savings', openingBalance: 0, openingDate: '2026-01-01' },
    { id: 'acc_2', name: 'Travel card', type: 'credit', openingBalance: 0, openingDate: '2026-01-01', currency: 'AUD' },
  ]
  return s
}

const file = (name: string, body: string | ArrayBuffer, type = 'text/plain') => new File([body], name, { type })
const run = (f: File | null, pasted: string, store: Store, accountId = 'acc_1') => runPipeline(f, pasted, store, undefined, undefined, { accountId })
const brief = (rows: { date: string; merchant: string; amount: number }[]) => rows.map((r) => [r.date, r.merchant, r.amount])

const HDFC_CSV = [
  'HDFC BANK Ltd, Statement of account',
  'Account No: 50100012345678',
  '',
  'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
  '26/09/2026,OPENING BALANCE,,,,,"1,372.00"',
  '27/09/2026,UPI/SWIGGY/Order 8841,0000627012345678,27/09/2026,432.00,,940.00',
  '28/09/2026,NEFT CR-ACME CORP-SALARY SEP,N271234567,28/09/2026,,"85,000.00","85,940.00"',
  '29/09/2026,POS 4411 AMAZON PAY INDIA,0000627099887766,29/09/2026,"12,499.00",,"73,441.00"',
  '05/10/2026,ATM WDL 1850 MG ROAD,0000627011112222,05/10/2026,1850.00,,"71,591.00"',
].join('\n')

test('a bank CSV goes through every stage and lands in the account once', async () => {
  const store = freshStore()
  const state = await run(file('hdfc-sep.csv', HDFC_CSV, 'text/csv'), '', store)
  assert.deepEqual(state.stages.map((s) => s.id), ['ingest', 'detect', 'extract', 'normalize', 'dedupe', 'categorize'])
  assert.equal(state.stages.every((s) => s.ok), true)
  assert.equal(state.input.kind, 'csv')
  assert.equal(state.format?.bank, 'HDFC Bank')
  assert.equal(state.format?.dateOrder, 'dmy')
  assert.equal(state.format?.currency, 'INR')
  assert.equal(state.signsFlipped, undefined)
  // The opening balance is not a transaction, amounts keep every digit, and each row has its direction.
  assert.deepEqual(brief(state.rows), [
    ['2026-09-27', 'Swiggy', -432],
    ['2026-09-28', 'Salary', 85000],
    ['2026-09-29', 'Amazon', -12499],
    ['2026-10-05', 'Atm Wdl 1850 Mg', -1850],
  ])
  assert.deepEqual(state.rows.map((r) => r.categoryId), ['c_food', 'c_pay', 'c_shop', undefined])
  assert.equal(new Set(state.rows.map((r) => r.id)).size, 4)

  const txs = buildTransactions(state.rows, 'acc_1')
  assert.deepEqual(txs.map((t) => [t.accountId, t.notes, t.needsReview]), [
    ['acc_1', 'UPI/SWIGGY/Order 8841', undefined],
    ['acc_1', 'NEFT CR-ACME CORP-SALARY SEP', undefined],
    ['acc_1', 'POS 4411 AMAZON PAY INDIA', undefined],
    ['acc_1', 'ATM WDL 1850 MG ROAD', true],
  ])
  store.transactions.push(...txs)

  // The same file again: every row is recognized, nothing is ticked, nothing is added.
  const again = await run(file('hdfc-sep.csv', HDFC_CSV, 'text/csv'), '', store)
  assert.equal(again.rows.every((r) => r.duplicate && !r.include), true)
  assert.equal(buildTransactions(again.rows, 'acc_1').length, 0)
  assert.match(again.stages.find((s) => s.id === 'dedupe')?.detail ?? '', /^4 already in HDFC Savings$/)
  // Into another account it is all new.
  const elsewhere = await run(file('hdfc-sep.csv', HDFC_CSV, 'text/csv'), '', store, 'acc_2')
  assert.equal(elsewhere.rows.every((r) => !r.duplicate && r.include), true)
})

test('what is set in review is remembered for the next file', async () => {
  const store = freshStore()
  const first = await run(file('hdfc-sep.csv', HDFC_CSV, 'text/csv'), '', store)
  const reviewed = first.rows.map((r) => (r.description === 'ATM WDL 1850 MG ROAD' ? { ...r, merchant: 'Cash', categoryId: 'c_shop', edited: true } : r))
  store.importRules = learnRules(reviewed, store.importRules)
  // One rule, from the one row that was touched. The guesses for the other three taught nothing.
  assert.deepEqual(store.importRules.map((r) => [r.match, r.merchant, r.categoryId]), [['atm wdl mg road', 'Cash', 'c_shop']])

  const next = await run(null, '12/10/2026 ATM WDL 2200 MG ROAD 2,200.00', store)
  assert.deepEqual(next.rows.map((r) => [r.merchant, r.categoryId, r.source, r.amount]), [['Cash', 'c_shop', 'rule', -2200]])
})

test('the file name decides how a text file is split: .tsv by tabs, .txt not at all', async () => {
  const store = freshStore()
  const tsv = ['Date\tDescription\tAmount', '2026-09-27\tSWIGGY, BANGALORE\t-432.00', '2026-09-28\tAMAZON PAY\t-2,499.00'].join('\n')
  const fromTsv = await run(file('export.tsv', tsv), '', store)
  assert.equal(fromTsv.input.kind, 'csv')
  assert.deepEqual(fromTsv.rows.map((r) => [r.description, r.amount]), [['SWIGGY, BANGALORE', -432], ['AMAZON PAY', -2499]])

  const txt = ['Statement of account', '27/09/2026 SWIGGY, BANGALORE 1,432.00', '28/09/2026 AMAZON PAY, INDIA 12,499.00'].join('\n')
  const fromTxt = await run(file('statement.txt', txt), '', store)
  assert.equal(fromTxt.input.kind, 'text')
  assert.deepEqual(fromTxt.rows.map((r) => [r.description, r.amount]), [['SWIGGY, BANGALORE', -1432], ['AMAZON PAY, INDIA', -12499]])
})

test('a card export that lists charges as positive is read as spending and flagged for the review screen', async () => {
  const store = freshStore()
  const csv = ['Date,Description,Amount', '2026-09-27,TRADER JOES,84.27', '2026-09-28,SHELL OIL,40.00', '2026-09-29,PAYMENT RECEIVED - THANK YOU,-500.00', '2026-09-30,NETFLIX,15.99'].join('\n')
  const state = await run(file('card.csv', csv, 'text/csv'), '', store)
  assert.equal(state.signsFlipped, true)
  assert.deepEqual(state.rows.map((r) => r.amount), [-84.27, -40, 500, -15.99])
  assert.equal(state.rows[2].transfer, true)
  assert.match(state.stages.find((s) => s.id === 'extract')?.detail ?? '', /positive amounts read as spending/)
})

test('a bare dollar sign is read in the currency of the account being imported into', async () => {
  const store = freshStore()
  const text = '27/09/2026 WOOLWORTHS METRO $84.27\n28/09/2026 OPAL TOP UP $40.00'
  assert.equal((await run(null, text, store, 'acc_2')).format?.currency, 'AUD')
  assert.equal((await run(null, text, store, 'acc_1')).format?.currency, 'USD')
})

/** A one-page PDF holding the given lines of text, built by hand so no fixture file is needed. */
function tinyPdf(lines: string[]): ArrayBuffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => '\\' + c)
  const stream = ['BT', '/F1 10 Tf', '40 740 Td', ...lines.flatMap((l, i) => (i === 0 ? [`(${esc(l)}) Tj`] : ['0 -14 Td', `(${esc(l)}) Tj`])), 'ET'].join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out).buffer as ArrayBuffer
}

test('a PDF statement is read page by page into the same rows', async () => {
  const store = freshStore()
  const pdf = tinyPdf(['HDFC BANK Statement of account', 'Date Narration Withdrawal Amt. Deposit Amt. Closing Balance', '26/09/2026 OPENING BALANCE 1,372.00', '27/09/2026 UPI/SWIGGY/Order 8841 432.00 0.00 940.00', '28/09/2026 NEFT CR-ACME CORP-SALARY SEP 0.00 85,000.00 85,940.00'])
  const progress: string[] = []
  const state = await runPipeline(file('sep.pdf', pdf, 'application/pdf'), '', store, (m) => progress.push(m), undefined, { accountId: 'acc_1' })
  assert.equal(state.input.kind, 'pdf')
  assert.equal(state.input.ocrUsed, false)
  assert.deepEqual(progress, ['Reading page 1 of 1'])
  assert.equal(state.format?.bank, 'HDFC Bank')
  assert.deepEqual(brief(state.rows), [['2026-09-27', 'Swiggy', -432], ['2026-09-28', 'Salary', 85000]])
  assert.deepEqual(state.rows.map((r) => r.balanceAfter), [940, 85940])
})

test('a file with nothing readable in it gives no rows and says which stage came up empty', async () => {
  const state = await run(file('notes.txt', 'Remember to call the bank about the new card.\nNothing else here.'), '', freshStore())
  assert.equal(state.rows.length, 0)
  assert.equal(state.stages.find((s) => s.id === 'extract')?.ok, false)
})
