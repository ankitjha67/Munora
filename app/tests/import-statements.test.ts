// Reading rows out of statement text and tables: amounts, signs, dates, the issuer.
// Covers audit findings I1, I2, I3, I4, I5, I7 and I15.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { detectFormat, directionHint, extractRows, extractStatement } from '../src/lib/statements/banks'
import type { DetectOptions } from '../src/lib/statements/banks'
import { categorizeAndDedupe, readStatement, swapDayMonth } from '../src/lib/statements/parse'
import { emptyStore } from '../src/lib/types'

const rowsOf = (text: string, opts?: DetectOptions) => extractRows(text, detectFormat(text, opts))
const amounts = (text: string, opts?: DetectOptions) => rowsOf(text, opts).map((r) => r.amount)

// ---------- I1: amounts ----------

test('I1 an ungrouped amount of 1000 or more is read whole', () => {
  assert.deepEqual(amounts('2026-09-04 RENT PAYMENT -1850.00'), [-1850])
  assert.deepEqual(amounts('2026-09-04 CAR DEPOSIT -12345.67'), [-12345.67])
  assert.deepEqual(amounts('04/09/2026 FLAT RENT Rs.18500.00'), [-18500])
})

test('I1 grouped amounts, western and Indian, are read whole', () => {
  assert.deepEqual(amounts('27/09/2026 CROMA 45,990.00'), [-45990])
  assert.deepEqual(amounts('27/09/2026 CAR DEALER 1,23,456.78'), [-123456.78])
  assert.deepEqual(amounts('27/09/2026 LAPTOP 1,234,567.89'), [-1234567.89])
})

test('I1 percentages and reference numbers are not amounts', () => {
  const r = rowsOf('27/09/2026 FD INTEREST AT 7.25% REF 000123456789 1,250.00')
  assert.equal(r.length, 1)
  assert.equal(Math.abs(r[0].amount), 1250)
})

// ---------- I2: which number is the amount ----------

test('I2 zero-filled debit and credit columns with a balance', () => {
  const text = [
    'Date Narration Withdrawal Amt. Deposit Amt. Closing Balance',
    '26/09/2026 OPENING BALANCE 1,372.00',
    '27/09/2026 UPI/SWIGGY/Order 432.00 0.00 940.00',
    '28/09/2026 NEFT ACME CORP 0.00 85,000.00 85,940.00',
  ].join('\n')
  const r = rowsOf(text)
  assert.deepEqual(r.map((x) => x.amount), [-432, 85000])
  assert.deepEqual(r.map((x) => x.balanceAfter), [940, 85940])
})

test('I2 a single zero-filled row still reads the filled column', () => {
  const r = rowsOf('27/09/2026 UPI/SWIGGY/Order 432.00 0.00 940.00')
  assert.equal(r[0].amount, -432)
  assert.equal(r[0].balanceAfter, 940)
})

test('I2 zero-filled debit and credit columns without a balance', () => {
  const text = '27/09/2026 UPI/SWIGGY/Order 432.00 0.00\n28/09/2026 ACME CORP 0.00 85,000.00'
  assert.deepEqual(amounts(text), [-432, 85000])
})

test('I2 the header says when the credit column comes first', () => {
  const text = 'Date Details Credit Debit\n27/09/2026 SWIGGY 0.00 432.00\n28/09/2026 ACME CORP 85,000.00 0.00'
  assert.deepEqual(amounts(text), [-432, 85000])
})

test('I2 with three numbers the one the balance moved by is the amount', () => {
  const text = [
    '04/09/2026 Opening balance 1,00,000.00',
    '05/09/2026 AMAZON.COM USD 45.00 3,750.00 96,250.00',
    '06/09/2026 SWIGGY 432.00 95,818.00',
  ].join('\n')
  assert.deepEqual(amounts(text), [-3750, -432])
})

test('I2 a foreign amount next to the billed one is not a balance', () => {
  const text = ['05/09/2026 AMAZON.COM USD 45.00 3,750.00', '06/09/2026 SWIGGY 432.00', '07/09/2026 BIG BAZAAR 1,200.00', '08/09/2026 UBER 250.00'].join('\n')
  const r = rowsOf(text)
  assert.deepEqual(r.map((x) => x.amount), [-3750, -432, -1200, -250])
  assert.equal(r[0].balanceAfter, undefined)
})

// ---------- I3: signs ----------

test('I3 a credit card payment is money out, and Crate is not a credit marker', () => {
  assert.deepEqual(amounts('27/09/2026 CREDIT CARD PAYMENT 25,000.00'), [-25000])
  const crate = rowsOf('27/09/2026 45.00  Crate & Barrel')[0]
  assert.equal(crate.amount, -45)
  assert.equal(crate.description, 'Crate & Barrel')
})

test('I3 the running balance decides the direction, whatever the wording', () => {
  const text = [
    '01/09/2026 Balance brought forward 1,000.00',
    '02/09/2026 J SMITH 200.00 1,200.00',
    '03/09/2026 CREDIT ONE BANK 150.00 1,050.00',
    '04/09/2026 PAYMENT 75.00 1,125.00',
  ].join('\n')
  assert.deepEqual(amounts(text), [200, -150, 75])
})

test('I3 a balance printed once a day still gives every row its direction', () => {
  const text = [
    'Date Description Paid out Paid in Balance',
    '01 Sep 26 BALANCE BROUGHT FORWARD 1,000.00',
    '02 Sep 26 TESCO STORES 12.50',
    '02 Sep 26 VODAFONE 30.00 957.50',
    '03 Sep 26 J SMITH 200.00 1,157.50',
    '04 Sep 26 COSTA COFFEE 3.50',
    '04 Sep 26 ACME LTD 2,000.00',
    '04 Sep 26 AMAZON 45.00 3,109.00',
  ].join('\n')
  const r = rowsOf(text)
  assert.deepEqual(r.map((x) => x.amount), [-12.5, -30, 200, -3.5, 2000, -45])
  assert.deepEqual(r.map((x) => x.date), ['2026-09-02', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-04', '2026-09-04'])
})

test('I3 a statement listed newest first reads the balance the other way round', () => {
  const text = ['05/09/2026 ACME LTD 2,000.00 3,157.50', '04/09/2026 TESCO STORES 42.50 1,157.50', '03/09/2026 J SMITH 200.00 1,200.00', '02/09/2026 COSTA 4.00 1,000.00'].join('\n')
  // The oldest row has no earlier balance to compare with, so it falls back to money out.
  assert.deepEqual(amounts(text), [2000, -42.5, 200, -4])
})

test('I3 a Dr or Cr marker beats everything else', () => {
  assert.deepEqual(amounts('27/09/2026 SALARY ADVANCE RECOVERY 5,000.00 Dr\n28/09/2026 MISC 750.00 Cr'), [-5000, 750])
  assert.deepEqual(amounts('27/09/2026 ACME 5,000.00CR'), [5000])
})

test('I3 a minus sign or parentheses mean money out on a bank export', () => {
  const ex = extractStatement('2026-09-04 RENT -1850.00\n2026-09-05 SALARY ACME 4200.00\n2026-09-06 GROCER (62.10)\n2026-09-07 WATER 31.00-', detectFormat(''))
  assert.deepEqual(ex.rows.map((r) => r.amount), [-1850, 4200, -62.1, -31])
  assert.equal(ex.flipped, false)
})

test('I3 a card export that writes charges as positive is read as spending, and says so', () => {
  const text = ['09/01/2026 AMAZON MARKETPLACE 54.20', '09/03/2026 SHELL OIL 40.00', '09/05/2026 ONLINE PAYMENT - THANK YOU -500.00', '09/09/2026 WHOLE FOODS 82.15', '09/28/2026 DELTA AIR 310.40'].join('\n')
  const ex = extractStatement(text, detectFormat(text))
  assert.deepEqual(ex.rows.map((r) => r.amount), [-54.2, -40, 500, -82.15, -310.4])
  assert.equal(ex.flipped, true)
})

test('I3 with no wording to go on, the sign most rows carry is spending', () => {
  const text = ['09/01/2026 ACME 54.20', '09/03/2026 BRAVO 40.00', '09/05/2026 CHARLIE -500.00', '09/09/2026 DELTA 82.15', '09/28/2026 ECHO 310.40'].join('\n')
  assert.deepEqual(amounts(text), [-54.2, -40, 500, -82.15, -310.4])
  const bank = ['09/01/2026 ACME -54.20', '09/03/2026 BRAVO -40.00', '09/05/2026 CHARLIE 500.00', '09/09/2026 DELTA -82.15'].join('\n')
  assert.deepEqual(amounts(bank), [-54.2, -40, 500, -82.15])
})

test('I3 a card balance that rises with every purchase is read as money owed', () => {
  const text = [
    '09/01/2026 Previous balance 1,000.00',
    '09/02/2026 PURCHASE AMAZON 100.00 1,100.00',
    '09/03/2026 PURCHASE SHELL 40.00 1,140.00',
    '09/05/2026 PAYMENT RECEIVED - THANK YOU 500.00 640.00',
    '09/09/2026 LATE FEE 25.00 665.00',
    '09/12/2026 WHOLE FOODS 80.00 745.00',
  ].join('\n')
  const ex = extractStatement(text, detectFormat(text))
  assert.deepEqual(ex.rows.map((r) => r.amount), [-100, -40, 500, -25, -80])
  assert.equal(ex.flipped, true)
})

test('I3 wording only settles rows that carry no other evidence', () => {
  assert.equal(directionHint('NEFT CR-ACME PAYROLL'), 1)
  assert.equal(directionHint('ATM CASH DEPOSIT'), 1)
  assert.equal(directionHint('POS REFUND AMAZON'), 1)
  assert.equal(directionHint('ATM WDL 4521'), -1)
  assert.equal(directionHint('INTEREST CHARGED ON PURCHASES'), -1)
  assert.equal(directionHint('FIXED DEPOSIT BOOKING'), 0)
  assert.equal(directionHint('CREDIT CARD PAYMENT'), 0)
  assert.equal(directionHint('AUTOPAY PAYMENT'), 0)
  assert.deepEqual(amounts('27/09/2026 NEFT CR-ACME PAYROLL 85,000.00\n28/09/2026 ZOMATO 310.00'), [85000, -310])
})

// ---------- I5: issuer and date order ----------

test('I5 PURCHASE is not Chase and a citizen is not Citi', () => {
  assert.equal(detectFormat('Barclays Bank UK\n05/09/2026 CARD PURCHASE TESCO 12.50').bank, 'Barclays')
  assert.notEqual(detectFormat('Statement for a citizen of the world\n05/09/2026 PURCHASE 12.50 USD').bank, 'Citi')
  assert.notEqual(detectFormat('05/09/2026 CARD PURCHASE 12.50').bank, 'Chase')
})

test('I5 the issuer comes from the statement, not from a payee in a transaction row', () => {
  const text = 'HDFC BANK LIMITED\nStatement of account\n05/09/2026 PAYMENT TO AMEX CARD 12,000.00\n06/09/2026 CHASE THE SUN CAFE 450.00'
  const f = detectFormat(text)
  assert.equal(f.bank, 'HDFC Bank')
  assert.equal(f.region, 'IN')
  assert.equal(f.currency, 'INR')
})

test('I5 a global issuer takes its region from the currency the statement names', () => {
  const f = detectFormat('American Express Banking Corp\nAmount in INR\n05/09/2026 SWIGGY 432.00')
  assert.equal(f.bank, 'American Express')
  assert.equal(f.region, 'IN')
  assert.equal(f.currency, 'INR')
  assert.equal(detectFormat('American Express\n09/05/2026 STARBUCKS $4.50').region, 'US')
})

test('I5 the day and month order is decided once for the whole file', () => {
  const us = '09/05/2026 COFFEE 4.50\n09/27/2026 LUNCH 12.00'
  assert.equal(detectFormat(us).dateOrder, 'mdy')
  assert.deepEqual(rowsOf(us).map((r) => r.date), ['2026-09-05', '2026-09-27'])
  const uk = '05/09/2026 COFFEE 4.50\n27/09/2026 LUNCH 12.00'
  assert.equal(detectFormat(uk, { region: 'US' }).dateOrder, 'dmy')
  assert.deepEqual(rowsOf(uk, { region: 'US' }).map((r) => r.date), ['2026-09-05', '2026-09-27'])
  // One row with a day above 12 settles it even when the bank suggests the other order.
  assert.equal(detectFormat('Chase\n27/09/2026 LUNCH 12.00\n05/09/2026 COFFEE 4.50').dateOrder, 'dmy')
})

test('I5 when no row settles the order, the region decides and the file is marked ambiguous', () => {
  const text = '05/09/2026 COFFEE 4.50\n06/09/2026 LUNCH 12.00'
  const us = detectFormat(text, { region: 'US' })
  assert.equal(us.dateOrder, 'mdy')
  assert.equal(us.dateAmbiguous, true)
  const usRows = extractRows(text, us)
  assert.deepEqual(usRows.map((r) => r.date), ['2026-05-09', '2026-06-09'])
  assert.deepEqual(usRows.map((r) => r.altDate), ['2026-09-05', '2026-09-06'])
  const uk = detectFormat(text, { region: 'UK' })
  assert.equal(uk.dateOrder, 'dmy')
  assert.deepEqual(extractRows(text, uk).map((r) => r.date), ['2026-09-05', '2026-09-06'])
  assert.equal(detectFormat('27/09/2026 LUNCH 12.00').dateAmbiguous, undefined)
})

test('I5 a file that could be read either way can be turned round in review', () => {
  const open = readStatement('05/09/2026 COFFEE 4.50\n06/09/2026 LUNCH 12.00', 'text', { region: 'US' })
  assert.equal(open.format.dateAmbiguous, true)
  const rows = categorizeAndDedupe(open.rows, emptyStore())
  assert.deepEqual(rows.map((r) => r.date), ['2026-05-09', '2026-06-09'])
  const swapped = swapDayMonth(rows)
  assert.deepEqual(swapped.map((r) => r.date), ['2026-09-05', '2026-09-06'])
  assert.deepEqual(swapDayMonth(swapped).map((r) => r.date), ['2026-05-09', '2026-06-09'])

  // A file that settles the order itself offers no other reading, so there is nothing to swap.
  const settled = readStatement('05/09/2026 COFFEE 4.50\n27/09/2026 LUNCH 12.00', 'text', { region: 'US' })
  assert.equal(settled.format.dateAmbiguous, undefined)
  const fixed = categorizeAndDedupe(settled.rows, emptyStore())
  assert.deepEqual(fixed.map((r) => r.altDate), [undefined, undefined])
  assert.deepEqual(swapDayMonth(fixed).map((r) => r.date), ['2026-09-05', '2026-09-27'])
})

test('I5 a sort code or account number does not decide the date order', () => {
  const f = detectFormat('Sort code 20-11-45 Account 31-12-99\n03/04/2026 TESCO 5.00', { region: 'US' })
  assert.equal(f.dateOrder, 'mdy')
  assert.equal(f.dateAmbiguous, true)
})

test('I5 a bare dollar sign is the currency of the account being imported into', () => {
  assert.equal(detectFormat('05/09/2026 WOOLWORTHS $12.50', { currency: 'AUD' }).currency, 'AUD')
  assert.equal(detectFormat('05/09/2026 TARGET $12.50', { currency: 'INR' }).currency, 'USD')
  assert.equal(detectFormat('05/09/2026 TESCO £12.50').currency, 'GBP')
})

// ---------- I7: ids ----------

test('I7 row ids are unique within a file and across files', () => {
  const a = rowsOf('27/09/2026 BIG BAZAAR 1,200.00\n28/09/2026 DMART 800.00')
  const b = rowsOf('27/09/2026 CROMA 45,990.00')
  const ids = [...a, ...b].map((r) => r.id)
  assert.equal(new Set(ids).size, 3)
})

// ---------- I15: dates and balance lines ----------

test('I15 full month names, ISO times and year-first dates open a row', () => {
  assert.deepEqual(rowsOf('12 September 2026 TESCO 12.50').map((r) => r.date), ['2026-09-12'])
  assert.deepEqual(rowsOf('September 12, 2026 TESCO 12.50').map((r) => r.date), ['2026-09-12'])
  assert.deepEqual(rowsOf('2026-09-27T10:15:00Z TESCO 12.50').map((r) => [r.date, r.description, r.amount]), [['2026-09-27', 'TESCO', -12.5]])
  assert.deepEqual(rowsOf('2026/09/27 TESCO 12.50').map((r) => r.date), ['2026-09-27'])
  assert.deepEqual(rowsOf('27.09.2026 REWE MARKT 12,50').map((r) => [r.date, r.amount]), [['2026-09-27', -12.5]])
  assert.deepEqual(rowsOf('Fri 27-Sep-2026 TESCO 12.50').map((r) => r.date), ['2026-09-27'])
})

test('I15 a posting date after the transaction date is not part of the description', () => {
  const r = rowsOf('27/09/2026 28/09/2026 BIG BAZAAR 1,200.00')[0]
  assert.equal(r.date, '2026-09-27')
  assert.equal(r.description, 'BIG BAZAAR')
})

test('I15 balance lines are never transactions', () => {
  for (const line of ['01 Sep 2026 Balance brought forward 1,234.56', '01/09/2026 OPENING BALANCE 1,234.56', '30/09/2026 Closing Balance 2,000.00', '01/09/2026 B/F 1,234.56', '30/09/2026 BALANCE CARRIED FORWARD 2,000.00']) {
    assert.equal(rowsOf(line).length, 0, line)
  }
})

test('I15 a date without a year takes it from the statement, across a new year', () => {
  const text = 'Statement date: 15 January 2026\n28 Dec COFFEE SHOP 4.50\n02 Jan LUNCH PLACE 12.00'
  assert.deepEqual(rowsOf(text).map((r) => r.date), ['2025-12-28', '2026-01-02'])
  const slash = 'Statement period 12/01/2025 to 01/15/2026\n12/28 COFFEE SHOP 4.50\n01/02 LUNCH PLACE 12.00'
  assert.deepEqual(rowsOf(slash).map((r) => r.date), ['2025-12-28', '2026-01-02'])
})

test('I15 a two-digit number after the month is a year only when every row has one', () => {
  const noYears = 'Statement date: 30 September 2026\n27 Sep 24 HOUR FITNESS 39.99\n28 Sep TESCO 12.50'
  assert.deepEqual(rowsOf(noYears).map((r) => [r.date, r.description]), [['2026-09-27', '24 HOUR FITNESS'], ['2026-09-28', 'TESCO']])
  const years = '27 Sep 26 TESCO 12.50\n28 Sep 26 COSTA 3.20'
  assert.deepEqual(rowsOf(years).map((r) => [r.date, r.description]), [['2026-09-27', 'TESCO'], ['2026-09-28', 'COSTA']])
})

test('I15 an impossible date is not a row', () => {
  assert.equal(rowsOf('31/02/2026 GHOST 10.00').length, 0)
  assert.equal(rowsOf('00/00/0000 GHOST 10.00').length, 0)
})

// ---------- I4: what kind of file it is ----------

test('I4 a .txt statement is read line by line, commas and all', () => {
  const read = readStatement('27/09/2026 BIG BAZAAR 1,200.00\n28/09/2026 CROMA, PHOENIX MALL 45,990.00', 'text')
  assert.equal(read.table, false)
  assert.deepEqual(read.rows.map((r) => [r.description, r.amount]), [['BIG BAZAAR', -1200], ['CROMA, PHOENIX MALL', -45990]])
})

test('I4 a tab-separated export is read by its header', () => {
  const tsv = 'Date\tDescription\tAmount\n2026-09-01\tTESCO, EXPRESS\t-12.50\n2026-09-02\tACME PAYROLL\t2000.00'
  const read = readStatement(tsv, 'csv', { delimiter: '\t' })
  assert.equal(read.table, true)
  assert.deepEqual(read.rows.map((r) => [r.date, r.description, r.amount]), [['2026-09-01', 'TESCO, EXPRESS', -12.5], ['2026-09-02', 'ACME PAYROLL', 2000]])
})

test('I4 a table pasted as text is recognised by its header row', () => {
  const pasted = 'Date,Description,Debit,Credit,Balance\n01/09/2026,OPENING BALANCE,,,1000.00\n02/09/2026,RENT,850.00,,150.00\n03/09/2026,ACME LTD,,2000.00,2150.00'
  const read = readStatement(pasted, 'text')
  assert.equal(read.table, true)
  assert.deepEqual(read.rows.map((r) => [r.description, r.amount, r.balanceAfter]), [['RENT', -850, 150], ['ACME LTD', 2000, 2150]])
})

test('I4 a delimited file with no header falls back to reading lines', () => {
  const read = readStatement('2026-09-01,TESCO,-12.50\n2026-09-02,ACME PAYROLL,2000.00', 'csv')
  assert.equal(read.table, false)
  assert.deepEqual(read.rows.map((r) => [r.date, r.description, r.amount]), [['2026-09-01', 'TESCO', -12.5], ['2026-09-02', 'ACME PAYROLL', 2000]])
})
