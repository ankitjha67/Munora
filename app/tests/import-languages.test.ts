// Statements from outside the English-speaking world: header names in German, French,
// Spanish, Italian, Portuguese and Dutch, dates with no separators, currencies written
// as R$ or kr, and the names given to payments whose description is mostly rail words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { coerceAmount, mapColumns, parseCsv, readCsvRows, readDate, tableCurrency } from '../src/lib/csv'
import { CURRENCIES } from '../src/lib/constants'
import { emptyStore } from '../src/lib/types'
import { categorizeRows } from '../src/lib/statements/categorize'
import { readStatement } from '../src/lib/statements/parse'
import type { ParsedRow } from '../src/lib/statements/types'

const read = (lines: string[]) => readStatement(lines.join('\n'), 'csv', { region: 'INTL', currency: 'USD' })
const brief = (rows: ParsedRow[]) => rows.map((r) => `${r.date} ${r.amount.toFixed(2)} ${r.description}`)

test('a header is matched without its accents, whatever the language', () => {
  assert.deepEqual(mapColumns(['Date opération', 'Date valeur', 'Libellé', 'Débit', 'Crédit', 'Solde']), {
    date: 0,
    description: [2],
    amount: undefined,
    debit: 3,
    credit: 4,
    balance: 5,
    indicator: undefined,
    fee: undefined,
    net: undefined,
    currency: undefined,
  })
  const es = mapColumns(['Fecha', 'Fecha valor', 'Concepto', 'Importe', 'Saldo', 'Divisa'])!
  assert.deepEqual([es.date, es.description, es.amount, es.balance, es.currency], [0, [2], 3, 4, 5])
  const pt = mapColumns(['Data', 'Histórico', 'Valor', 'Saldo'])!
  assert.deepEqual([pt.date, pt.description, pt.amount, pt.balance], [0, [1], 2, 3])
  const it = mapColumns(['Data contabile', 'Data valuta', 'Descrizione', 'Dare', 'Avere'])!
  assert.deepEqual([it.date, it.description, it.debit, it.credit], [0, [2], 3, 4])
  // English headers read exactly as before.
  const en = mapColumns(['Date', 'Description', 'Debit', 'Credit', 'Balance'])!
  assert.deepEqual([en.date, en.description, en.debit, en.credit, en.balance], [0, [1], 2, 3, 4])
})

test('a German export is read by its columns, the payee before the reference text', () => {
  const r = read([
    '"Auftragskonto";"Buchungstag";"Valutadatum";"Buchungstext";"Verwendungszweck";"Beguenstigter/Zahlungspflichtiger";"Kontonummer";"BLZ";"Betrag";"Waehrung";"Info"',
    '"DE89370400440532013000";"01.12.26";"02.12.26";"KARTENZAHLUNG";"2026-12-01T12:33 Debitk.1";"REWE Markt GmbH";"DE1234";"COBADEFF";"-54,30";"EUR";"Umsatz gebucht"',
    '"DE89370400440532013000";"03.12.26";"03.12.26";"LOHN GEHALT";"Gehalt 12/2026";"ACME GmbH";"DE5678";"DEUTDEFF";"3.250,00";"EUR";"Umsatz gebucht"',
    '"DE89370400440532013000";"15.12.26";"15.12.26";"DAUERAUFTRAG";"Miete Dezember";"Hausverwaltung Schmidt";"DE9999";"GENODEF1";"-1.150,00";"EUR";"Umsatz gebucht"',
  ])
  assert.equal(r.table, true)
  assert.equal(r.format.currency, 'EUR')
  assert.equal(r.format.dateOrder, 'dmy')
  // The booking day, not the value date beside it.
  assert.deepEqual(brief(r.rows), ['2026-12-01 -54.30 REWE Markt GmbH', '2026-12-03 3250.00 ACME GmbH', '2026-12-15 -1150.00 Hausverwaltung Schmidt'])
})

test('French debit and credit columns, with spaces for thousands', () => {
  const r = read([
    'Date opération;Date valeur;Libellé;Débit;Crédit;Solde',
    '01/12/2026;01/12/2026;SOLDE PRECEDENT;;;2 450,10',
    '02/12/2026;02/12/2026;CARTE X1234 CARREFOUR MARKET;42,18;;2 407,92',
    '05/12/2026;05/12/2026;VIREMENT SALAIRE ACME SAS;;2 900,00;5 307,92',
    '13/12/2026;13/12/2026;PRLV SEPA EDF;38,00;;5 269,92',
  ])
  assert.equal(r.table, true)
  // The balance line is a balance, not a payment.
  assert.deepEqual(brief(r.rows), ['2026-12-02 -42.18 CARTE X1234 CARREFOUR MARKET', '2026-12-05 2900.00 VIREMENT SALAIRE ACME SAS', '2026-12-13 -38.00 PRLV SEPA EDF'])
  assert.deepEqual(r.rows.map((x) => x.balanceAfter), [2407.92, 5307.92, 5269.92])
})

test('Spanish and Italian exports', () => {
  const es = read(['Fecha;Fecha valor;Concepto;Importe;Saldo', '02/12/2026;03/12/2026;COMPRA MERCADONA;-35,60;1.964,40', '13/12/2026;13/12/2026;NOMINA ACME SL;2.100,00;4.064,40'])
  assert.equal(es.table, true)
  assert.deepEqual(brief(es.rows), ['2026-12-02 -35.60 COMPRA MERCADONA', '2026-12-13 2100.00 NOMINA ACME SL'])
  const it = read(['Data contabile;Data valuta;Descrizione;Dare;Avere;Divisa', '02/12/2026;02/12/2026;PAGAMENTO POS ESSELUNGA;45,10;;EUR', '14/12/2026;14/12/2026;STIPENDIO ACME SRL;;1.980,00;EUR'])
  assert.equal(it.table, true)
  assert.equal(it.format.currency, 'EUR')
  assert.deepEqual(brief(it.rows), ['2026-12-02 -45.10 PAGAMENTO POS ESSELUNGA', '2026-12-14 1980.00 STIPENDIO ACME SRL'])
})

test('a Dutch export: dates without separators and an Af or Bij column for the direction', () => {
  const r = read([
    '"Datum","Naam / Omschrijving","Rekening","Tegenrekening","Code","Af Bij","Bedrag (EUR)","Mutatiesoort","Mededelingen"',
    '"20261201","Albert Heijn 1234","NL01INGB0001234567","","BA","Af","23,45","Betaalautomaat","Pasvolgnr: 001 01-12-2026 12:33"',
    '"20261215","ACME BV","NL01INGB0001234567","NL02RABO0123456789","OV","Bij","2.750,00","Overschrijving","Salaris december"',
  ])
  assert.equal(r.table, true)
  assert.equal(r.format.currency, 'EUR')
  assert.equal(r.flipped, false)
  assert.deepEqual(brief(r.rows), ['2026-12-01 -23.45 Albert Heijn 1234', '2026-12-15 2750.00 ACME BV'])
})

test('a Brazilian export: R$ in front of each figure names the currency', () => {
  const r = read(['Data;Histórico;Valor;Saldo', '02/12/2026;COMPRA CARTAO PAO DE ACUCAR;R$ -120,50;R$ 3.879,50', '13/12/2026;SALARIO ACME LTDA;R$ 5.200,00;R$ 9.079,50'])
  assert.equal(r.table, true)
  assert.equal(r.format.currency, 'BRL')
  assert.deepEqual(brief(r.rows), ['2026-12-02 -120.50 COMPRA CARTAO PAO DE ACUCAR', '2026-12-13 5200.00 SALARIO ACME LTDA'])
})

test('a date with no separators is read only when it is the whole value', () => {
  assert.equal(readDate('20261201')?.iso, '2026-12-01')
  assert.equal(readDate(' 20260229 '), null, '2026 is not a leap year')
  assert.equal(readDate('20261301'), null, 'there is no month 13')
  assert.equal(readDate('19891231'), null, 'too old to be a statement date')
  // A reference number in a line is not a date, even when its digits would make one.
  assert.equal(readDate('20261201 PAYMENT REF'), null)
  assert.equal(readDate('REF 20261201'), null)
  // The usual forms are untouched.
  assert.equal(readDate('2026-12-01 COFFEE')?.iso, '2026-12-01')
  assert.equal(readDate('01.12.2026')?.iso, '2026-12-01')
})

test('currencies written as a lettered dollar, a short name or a code', () => {
  assert.equal(coerceAmount('R$ 1.234,56'), 1234.56)
  assert.equal(coerceAmount('R$ -120,50'), -120.5)
  assert.equal(coerceAmount('A$45.10'), 45.1)
  assert.equal(coerceAmount('US$ 20.00'), 20)
  assert.equal(coerceAmount('1 234,50 kr'), 1234.5)
  assert.equal(coerceAmount('kr 99,00'), 99)
  assert.equal(coerceAmount('CHF 12.50'), 12.5)
  assert.equal(coerceAmount('12,50 EUR'), 12.5)
  assert.equal(coerceAmount('Fr. 7.20'), 7.2)
  // A Dr or Cr marker in front of the figure is a direction, never a currency.
  assert.equal(coerceAmount('Dr 500.00'), -500)
  assert.equal(coerceAmount('Cr 500.00'), 500)
  assert.equal(coerceAmount('500.00 Dr'), -500)
  // Words are still not amounts.
  assert.equal(coerceAmount('N/A'), null)
  assert.equal(coerceAmount('pending'), null)
})

test('a payment is named for who it went to, not for how it travelled', () => {
  const store = emptyStore()
  let n = 0
  const name = (description: string, amount = -10) => categorizeRows([{ id: `r${++n}`, date: '2026-12-01', description, amount, raw: description }], store)[0].merchant
  assert.equal(name('FASTER PAYMENT FROM J SMITH', 1250), 'J Smith')
  assert.equal(name('STANDING ORDER TO GREENLAKE LETTINGS'), 'Greenlake Lettings')
  assert.equal(name('DIRECT DEBIT NORTHSHIRE COUNCIL TAX'), 'Northshire Council Tax')
  // A card's own payment line names nobody.
  assert.equal(name('ONLINE PAYMENT - THANK YOU', 850), 'Card payment')
  assert.equal(name('PAYMENT RECEIVED - THANK YOU', 850), 'Card payment')
  // A merchant whose name happens to start with To or From keeps it when it is all there is.
  assert.equal(name('FROM'), 'From')
  // Ordinary descriptions are untouched.
  assert.equal(name('BLUE DOOR BAKERY 0042'), 'Blue Door Bakery 0042')
})

test('a direction column decides the sign of an unsigned amount, whatever the flip switch says', () => {
  const body = [
    ['2026-12-01', 'ALBERT HEIJN', '23,45', 'Af'],
    ['2026-12-15', 'ACME BV', '2.750,00', 'Bij'],
    ['2026-12-16', 'CHEQUE 0042', '100,00', 'Dr'],
    ['2026-12-17', 'REFUND', '-12,00', 'Credit'],
    ['2026-12-18', 'UNMARKED', '-5,00', ''],
  ]
  const cols = { date: 0, merchant: 1, amount: 2, direction: 3 }
  assert.deepEqual(readCsvRows(body, cols, { order: 'dmy', decimal: ',' }).map((r) => r.amount), [-23.45, 2750, -100, 12, -5])
  // Flipping only reaches the row whose direction cell says nothing.
  assert.deepEqual(readCsvRows(body, cols, { order: 'dmy', decimal: ',', flipSign: true }).map((r) => r.amount), [-23.45, 2750, -100, 12, 5])
  // Without the column chosen, the amounts stay as written.
  assert.deepEqual(readCsvRows(body, { date: 0, merchant: 1, amount: 2 }, { order: 'dmy', decimal: ',' }).map((r) => r.amount), [23.45, 2750, 100, -12, -5])
})

test('the currency a table names: its currency column, else a code in a money heading', () => {
  const of = (text: string) => {
    const table = parseCsv(text)
    const map = mapColumns(table[0], table.slice(1))
    return map ? tableCurrency(table[0], table.slice(1), map, CURRENCIES) : 'no header'
  }
  assert.equal(of('Date,Description,Amount,Currency\n2026-12-01,A,-1.00,EUR\n2026-12-02,B,-2.00,EUR\n2026-12-03,C,-3.00,GBP'), 'EUR')
  assert.equal(of('Datum;Naam;Bedrag (EUR)\n20261201;A;-1,00'), 'EUR')
  assert.equal(of('Date,Description,Amount (GBP),Balance\n2026-12-01,A,-1.00,9.00'), 'GBP')
  // Not a currency: a word in brackets, a code nobody uses, a column of something else.
  assert.equal(of('Date,Description,Amount (net)\n2026-12-01,A,-1.00'), undefined)
  assert.equal(of('Date,Description,Amount,Currency\n2026-12-01,A,-1.00,XYZ'), undefined)
  assert.equal(of('Date,Description,Amount\n2026-12-01,A,-1.00'), undefined)
})
