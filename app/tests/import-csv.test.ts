// The CSV reader and the CSV dialog's logic: cells, delimiters, amounts, dates,
// column roles and the check against rows already held. Covers audit findings I16 and I17.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { coerceAmount, coerceDate, detectDateOrder, mapColumns, parseCsv, readCsvRows, sniffDecimalMark, sniffDelimiter } from '../src/lib/csv'
import { findDuplicates, readStatement } from '../src/lib/statements/parse'
import type { Transaction } from '../src/lib/types'

// ---------- I16: cells and delimiters ----------

test('I16 a quote in the middle of a cell is an ordinary character', () => {
  const rows = parseCsv(['Date,Description,Amount', '2026-09-04,SUBWAY 6" SUB,-8.50', '2026-09-05,TRADER JOES,-84.27', '2026-09-06,SHELL OIL,-40.00'].join('\n'))
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[1], ['2026-09-04', 'SUBWAY 6" SUB', '-8.50'])
  assert.deepEqual(rows[3], ['2026-09-06', 'SHELL OIL', '-40.00'])
})

test('I16 quoted cells keep their commas, quotes and line breaks', () => {
  const rows = parseCsv('Name,Note,Amount\r\n"Smith, John","He said ""hi""",1\r\n"Two\nlines",plain,"1,250.00"\r\n')
  assert.deepEqual(rows, [
    ['Name', 'Note', 'Amount'],
    ['Smith, John', 'He said "hi"', '1'],
    ['Two\nlines', 'plain', '1,250.00'],
  ])
})

test('I16 a quote that is never closed does not swallow the rest of the file', () => {
  const rows = parseCsv(['Date,Description,Amount', '2026-09-04,"UNCLOSED NAME,-8.50', '2026-09-05,TRADER JOES,-84.27'].join('\n'))
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[2], ['2026-09-05', 'TRADER JOES', '-84.27'])
})

test('I16 a byte order mark and blank lines are not data', () => {
  const rows = parseCsv('\uFEFFDate,Amount\n\n2026-09-04,-8.50\n\n')
  assert.deepEqual(rows, [['Date', 'Amount'], ['2026-09-04', '-8.50']])
})

test('I16 the delimiter is worked out from the file', () => {
  assert.equal(sniffDelimiter('Date;Description;Amount\n04.09.2026;REWE MARKT;-84,27\n05.09.2026;MIETE;-1.250,00'), ';')
  assert.equal(sniffDelimiter('Date\tDescription\tAmount\n2026-09-04\tTRADER JOES, SEATTLE\t-84.27'), '\t')
  assert.equal(sniffDelimiter('Date|Description|Amount\n2026-09-04|TRADER JOES|-84.27'), '|')
  assert.equal(sniffDelimiter('Date,Description,Amount\n2026-09-04,"TRADER JOES; SEATTLE","-1,084.27"'), ',')
  // A semicolon file whose amounts are full of commas is still a semicolon file.
  assert.deepEqual(parseCsv('Datum;Text;Betrag\n04.09.2026;REWE;-84,27\n05.09.2026;MIETE;-1.250,00')[2], ['05.09.2026', 'MIETE', '-1.250,00'])
  assert.deepEqual(parseCsv('a\tb\n1\t2'), [['a', 'b'], ['1', '2']])
})

// ---------- I16: amounts ----------

test('I16 a decimal comma is a decimal, and the file decides what 1.234 means', () => {
  assert.equal(coerceAmount('-84,27'), -84.27)
  assert.equal(coerceAmount('1.250,00'), 1250)
  assert.equal(coerceAmount('1,250.00'), 1250)
  assert.equal(coerceAmount('1,23,456.78'), 123456.78)
  assert.equal(coerceAmount('1.234.567'), 1234567)
  assert.equal(coerceAmount('12,5'), 12.5)
  // One group of three digits is the only shape that needs the rest of the file.
  assert.equal(coerceAmount('1,234'), 1234)
  assert.equal(coerceAmount('1,234', ','), 1.234)
  assert.equal(coerceAmount('1.234'), 1.234)
  assert.equal(coerceAmount('1.234', ','), 1234)
  assert.equal(sniffDecimalMark(['-84,27', '1.250,00', '12']), ',')
  assert.equal(sniffDecimalMark(['84.27', '1,250.00', '12']), '.')
  assert.equal(sniffDecimalMark(['12', '1250']), '.')
})

test('I16 the ways a file writes a negative, a currency and a direction', () => {
  assert.equal(coerceAmount('(1,234.56)'), -1234.56)
  assert.equal(coerceAmount('1,234.56-'), -1234.56)
  assert.equal(coerceAmount('\u2212 84.27'), -84.27)
  assert.equal(coerceAmount('+84.27'), 84.27)
  assert.equal(coerceAmount('\u20b91,23,456.78'), 123456.78)
  assert.equal(coerceAmount('$84.27'), 84.27)
  assert.equal(coerceAmount('Rs. 432.00'), 432)
  assert.equal(coerceAmount('USD 84.27'), 84.27)
  assert.equal(coerceAmount('84.27 EUR'), 84.27)
  assert.equal(coerceAmount("1'234.50"), 1234.5)
  assert.equal(coerceAmount('84.27 CR'), 84.27)
  assert.equal(coerceAmount('84.27 Dr'), -84.27)
  assert.equal(coerceAmount('-84.27 Cr'), 84.27)
  for (const not of ['', '  ', 'abc', '-', '12abc', 'N/A']) assert.equal(coerceAmount(not), null, JSON.stringify(not))
})

// ---------- I16: dates ----------

test('I16 dates with dots, slashes, month names and a time of day are read', () => {
  assert.equal(coerceDate('04.09.2026', 'dmy'), '2026-09-04')
  assert.equal(coerceDate('04.09.2026', 'mdy'), '2026-04-09')
  assert.equal(coerceDate('27.09.2026', 'mdy'), '2026-09-27') // only one way round is a date
  assert.equal(coerceDate('09/27/26', 'dmy'), '2026-09-27')
  assert.equal(coerceDate('2026/09/04', 'auto'), '2026-09-04')
  assert.equal(coerceDate('2026-09-04T10:30:00Z', 'auto'), '2026-09-04')
  assert.equal(coerceDate('2026-09-04 23:59:59', 'auto'), '2026-09-04')
  assert.equal(coerceDate('4 September 2026', 'auto'), '2026-09-04')
  assert.equal(coerceDate('04-Sep-26', 'auto'), '2026-09-04')
  assert.equal(coerceDate('Sep 4, 2026', 'auto'), '2026-09-04')
  assert.equal(coerceDate('Friday, September 4, 2026', 'auto'), '2026-09-04')
  for (const not of ['', '31/02/2026', '2026-13-01', 'hello', '12.50', '00/00/0000']) assert.equal(coerceDate(not, 'auto'), null, JSON.stringify(not))
})

test('I16 day or month first is decided once for the whole column', () => {
  // One date with a 27 in it settles every row, including the ones that could go either way.
  assert.deepEqual(detectDateOrder(['05/09/2026', '06/09/2026', '27/09/2026'], 'mdy', true), { order: 'dmy', decided: true, ambiguous: false })
  assert.deepEqual(detectDateOrder(['09/05/2026', '09/27/2026'], 'dmy', true), { order: 'mdy', decided: true, ambiguous: false })
  // Nothing settles it: the fallback is used and the caller is told.
  assert.deepEqual(detectDateOrder(['05/09/2026', '06/09/2026'], 'mdy', true), { order: 'mdy', decided: false, ambiguous: true })
  assert.deepEqual(detectDateOrder(['2026-09-05', '4 Sep 2026'], 'dmy', true), { order: 'dmy', decided: false, ambiguous: false })

  const table = [['05/09/2026', 'TESCO', '-12.00'], ['06/09/2026', 'BOOTS', '-3.40'], ['27/09/2026', 'SHELL', '-40.00']]
  const order = detectDateOrder(table.map((r) => r[0]), 'mdy', true).order
  assert.deepEqual(readCsvRows(table, { date: 0, merchant: 1, amount: 2 }, { order }).map((r) => r.date), ['2026-09-05', '2026-09-06', '2026-09-27'])
})

// ---------- I16: rows by column ----------

test('I16 rows are read by the chosen columns, with one decimal mark for the file', () => {
  const table = parseCsv('Datum;Text;Betrag;Notiz\n04.09.2026;REWE MARKT;-84,27;Wocheneinkauf\n05.09.2026;MIETE;-1.250,00;\n06.09.2026;GEHALT;3.500;\n;LEER;-1,00;\n07.09.2026;;-1,00;\n08.09.2026;NULL;0,00;')
  const body = table.slice(1)
  const decimal = sniffDecimalMark(body.map((r) => r[2]))
  assert.equal(decimal, ',')
  const rows = readCsvRows(body, { date: 0, merchant: 1, amount: 2, notes: 3 }, { order: 'dmy', decimal })
  assert.deepEqual(rows.slice(0, 3), [
    { date: '2026-09-04', merchant: 'REWE MARKT', amount: -84.27, notes: 'Wocheneinkauf', ok: true },
    { date: '2026-09-05', merchant: 'MIETE', amount: -1250, notes: '', ok: true },
    { date: '2026-09-06', merchant: 'GEHALT', amount: 3500, notes: '', ok: true },
  ])
  // No date, no merchant, or an amount of zero: shown as not ready, never imported.
  assert.deepEqual(rows.slice(3).map((r) => r.ok), [false, false, false])
})

test('I16 money out and money in can sit in two columns, and signs can be flipped', () => {
  const body = [['2026-09-04', 'TESCO', '12.00', ''], ['2026-09-05', 'ACME PAYROLL', '', '2,500.00'], ['2026-09-06', 'NOTHING', '', '']]
  const two = readCsvRows(body, { date: 0, merchant: 1, amount: 2, credit: 3 }, { order: 'dmy', flipSign: true })
  assert.deepEqual(two.map((r) => r.amount), [-12, 2500, null])
  assert.deepEqual(two.map((r) => r.ok), [true, true, false])

  const one = readCsvRows([['2026-09-04', 'TESCO', '12.00']], { date: 0, merchant: 1, amount: 2 }, { order: 'dmy' })
  const flipped = readCsvRows([['2026-09-04', 'TESCO', '12.00']], { date: 0, merchant: 1, amount: 2 }, { order: 'dmy', flipSign: true })
  assert.equal(one[0].amount, 12)
  assert.equal(flipped[0].amount, -12)
})

test('I16 a header row says which column is which', () => {
  assert.deepEqual(mapColumns(['Date', 'Description', 'Amount']), { date: 0, description: [1], amount: 2, debit: undefined, credit: undefined, balance: undefined, indicator: undefined, fee: undefined, net: undefined, currency: undefined })

  const sbi = mapColumns(['Txn Date', 'Value Date', 'Description', 'Ref No./Cheque No.', 'Debit', 'Credit', 'Balance'])
  assert.deepEqual([sbi?.date, sbi?.description, sbi?.debit, sbi?.credit, sbi?.balance, sbi?.amount], [0, [2], 4, 5, 6, undefined])

  const capitalOne = mapColumns(['Transaction Date', 'Posted Date', 'Card No.', 'Description', 'Category', 'Debit', 'Credit'])
  assert.deepEqual([capitalOne?.date, capitalOne?.description, capitalOne?.debit, capitalOne?.credit], [0, [3], 5, 6])

  // A "Type" column is a direction flag only when its cells say Dr or Cr.
  const chase = mapColumns(['Transaction Date', 'Post Date', 'Description', 'Category', 'Type', 'Amount', 'Memo'], [['09/04/2026', '09/05/2026', 'TRADER JOES', 'Groceries', 'Sale', '-84.27', '']])
  assert.deepEqual([chase?.date, chase?.amount, chase?.indicator, chase?.description], [0, 5, undefined, [2, 6]])
  const flagged = mapColumns(['Date', 'Narration', 'Amount', 'Dr/Cr'], [['27/09/2026', 'SWIGGY', '432.00', 'DR'], ['28/09/2026', 'ACME', '85,000.00', 'CR']])
  assert.deepEqual([flagged?.amount, flagged?.indicator], [2, 3])

  assert.equal(mapColumns(['Name', 'Amount']), null) // no date column
  assert.equal(mapColumns(['Date', 'Description']), null) // nothing that holds money
  assert.equal(mapColumns(['2026-09-04', 'TRADER JOES', '-84.27']), null) // data, not a header
})

test('I16 a CSV dropped on the Import page is read through its header', () => {
  const csv = ['Date,Narration,Amount,Dr/Cr', '27/09/2026,"SWIGGY, BANGALORE",432.00,DR', '28/09/2026,ACME CORP SALARY,"85,000.00",CR', '05/09/2026,SUBWAY 6" SUB,250.00,DR'].join('\n')
  const read = readStatement(csv, 'csv', { region: 'IN', currency: 'INR' })
  assert.equal(read.table, true)
  assert.equal(read.format.dateOrder, 'dmy')
  assert.deepEqual(read.rows.map((r) => [r.date, r.description, r.amount]), [
    ['2026-09-27', 'SWIGGY, BANGALORE', -432],
    ['2026-09-28', 'ACME CORP SALARY', 85000],
    ['2026-09-05', 'SUBWAY 6" SUB', -250],
  ])
})

// ---------- I17: rows already in the account ----------

const held = (over: Partial<Transaction>): Transaction => ({ id: `t_${Math.random()}`, date: '2026-09-04', merchant: 'TFL TRAVEL', amount: -2.8, accountId: 'acc_1', ...over })
/** The dialog's own steps: read the rows, keep the ready ones, ask which the account already holds. */
function plan(csv: string, existing: Transaction[]) {
  const table = parseCsv(csv)
  const body = table.slice(1)
  const order = detectDateOrder(body.map((r) => r[0]), 'dmy', true).order
  const ready = readCsvRows(body, { date: 0, merchant: 1, amount: 2 }, { order })
    .filter((r) => r.ok)
    .map((r) => ({ date: r.date!, merchant: r.merchant, description: r.merchant, amount: r.amount! }))
  const already = findDuplicates(ready, existing.filter((t) => t.accountId === 'acc_1'), { near: false }).map((m) => !!m)
  return { ready, already, fresh: ready.filter((_, i) => !already[i]) }
}
const asTx = (rows: { date: string; merchant: string; amount: number }[]): Transaction[] => rows.map((r) => held({ date: r.date, merchant: r.merchant, amount: r.amount }))

const FARES = ['Date,Description,Amount', '2026-09-04,TFL TRAVEL,-2.80', '2026-09-04,TFL TRAVEL,-2.80', '2026-09-04,TFL TRAVEL,-2.80', '2026-09-05,COSTA,-3.40'].join('\n')

test('I17 identical lines in one CSV are all imported', () => {
  const p = plan(FARES, [])
  assert.equal(p.ready.length, 4)
  assert.deepEqual(p.already, [false, false, false, false])
  assert.equal(p.fresh.length, 4)
})

test('I17 importing the same CSV again adds nothing, and a longer one adds only what is new', () => {
  const store = asTx(plan(FARES, []).fresh)
  assert.deepEqual(plan(FARES, store).already, [true, true, true, true])

  const longer = FARES + '\n2026-09-04,TFL TRAVEL,-2.80\n2026-09-06,COSTA,-3.40'
  const p = plan(longer, store)
  // Three fares are held and the file has four: one is new.
  assert.deepEqual(p.already, [true, true, true, true, false, false])
  assert.equal(p.fresh.length, 2)
})

test('I17 rows held in another account, on another day or for another amount are new', () => {
  const store = [held({ accountId: 'acc_2' }), held({ date: '2026-09-03' }), held({ amount: -2.9 }), held({ amount: 2.8 })]
  assert.deepEqual(plan(FARES, store).already, [false, false, false, false])
  // A renamed merchant is found again through the notes, where a statement import keeps the wording.
  assert.deepEqual(plan(FARES, [held({ merchant: 'Commute', notes: 'TFL TRAVEL' })]).already, [true, false, false, false])
})
