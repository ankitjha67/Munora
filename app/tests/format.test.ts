import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { fmtCompact, fmtMoney, fmtMoneyIn, fmtMoneySigned, fmtNum, fmtPct, fmtPriceIn, percentInput, setCurrency, setDisplayConversion } from '../src/lib/format'
import { setRegion } from '../src/lib/terms'

// Intl inserts non-breaking and narrow spaces in some locales; compare on plain spaces.
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, ' ')

test('amounts that round to zero never show a minus sign', () => {
  setCurrency('USD')
  assert.equal(fmtMoney(-0.001), '$0.00')
  assert.equal(fmtMoney(-0), '$0.00')
  assert.equal(fmtMoneySigned(-0.001), '$0.00')
  assert.equal(fmtMoneySigned(0), '$0.00')
  assert.equal(fmtMoneySigned(-0.4, 0), '$0')
  assert.equal(fmtMoneySigned(1234.5), '+$1,234.50')
  assert.equal(fmtMoneySigned(-125.91), '-$125.91')
  assert.equal(fmtMoney(Number.NaN), '$0.00', 'a NaN never reaches the screen as "NaN"')
})

test('currencies without minor units are not given decimals', () => {
  setCurrency('JPY')
  assert.equal(plain(fmtMoney(1234)), '￥1,234')
  setCurrency('USD')
  assert.equal(plain(fmtMoneyIn('JPY', 1234.4)), '￥1,234')
  assert.equal(plain(fmtMoneyIn('KRW', 5000)), '₩5,000')
  assert.equal(fmtMoneyIn('INR', 1250000), '₹12,50,000.00')
  assert.equal(fmtMoneyIn(undefined, 5), '$5.00')
})

test('compact axis labels carry into the next unit instead of printing 1000k', () => {
  setCurrency('USD')
  setRegion('US')
  assert.equal(fmtCompact(999_950), '$1M')
  assert.equal(fmtCompact(950_000), '$950k')
  assert.equal(fmtCompact(660_000), '$660k')
  assert.equal(fmtCompact(1_400_000), '$1.4M')
  assert.equal(fmtCompact(999.6), '$1k')
  assert.equal(fmtCompact(2_500_000_000), '$2.5B')
  assert.equal(fmtCompact(-0.4), '$0')
  assert.equal(fmtCompact(-1500), '-$1.5k')
  assert.equal(fmtCompact(0), '$0')
  setCurrency('INR')
  setRegion('IN')
  assert.equal(fmtCompact(9_999_950), '₹1Cr')
  assert.equal(fmtCompact(120_000), '₹1.2L')
  assert.equal(fmtCompact(75_000_000), '₹7.5Cr')
  setCurrency('USD')
  setRegion('US')
})

test('unit prices keep enough decimals to mean something', () => {
  setCurrency('USD')
  assert.equal(fmtPriceIn('USD', 339.98), '$339.98')
  assert.equal(fmtPriceIn('USD', 0.5321), '$0.5321')
  assert.equal(fmtPriceIn('USD', 0.00001234), '$0.00001234')
  assert.equal(fmtPriceIn('USD', 0), '$0.00')
  assert.equal(fmtPriceIn('INR', 1218.5), '₹1,218.50')
})

test('the display conversion applies to amounts and prices alike, and never guesses', () => {
  setCurrency('USD')
  setDisplayConversion((code, n) => (code === 'INR' ? n / 90 : null))
  assert.equal(fmtMoneyIn('INR', 9000), '$100.00')
  assert.equal(fmtPriceIn('INR', 180), '$2.00')
  assert.equal(plain(fmtMoneyIn('EUR', 10)), '10,00 €', 'no rate known: shown in its own currency')
  setDisplayConversion(null)
  assert.equal(fmtMoneyIn('INR', 9000), '₹9,000.00')
})

test('percentages and plain numbers', () => {
  assert.equal(fmtPct(0.035, 0), '4%', 'the old behaviour that hid a 3.5% rate')
  assert.equal(fmtPct(0.035, 1, true), '3.5%')
  assert.equal(fmtPct(0.04, 1, true), '4%')
  assert.equal(fmtPct(0.1234), '12.3%')
  assert.equal(fmtPct(Number.NaN), '0.0%')
  assert.equal(fmtNum(1234.5678), '1,234.57')
  assert.equal(fmtNum(25085.35, 0), '25,085')
  // A column of units keeps its decimal places, so 1.4, 1.4071 and 2 line up.
  assert.equal(fmtNum(1.4, 4, 4), '1.4000')
  assert.equal(fmtNum(1.40712345, 4, 4), '1.4071')
  assert.equal(fmtNum(2, 4, 4), '2.0000')
  assert.equal(fmtNum(2, 4), '2', 'without a minimum nothing is padded')
  assert.equal(fmtNum(1.5, 2, 6), '1.50', 'a minimum above the maximum is held to the maximum instead of throwing')
})

test('a stored rate goes into a percentage field without floating-point noise', () => {
  // The cases that go wrong when the fraction is only multiplied by a hundred.
  assert.equal(String(0.07 * 100), '7.000000000000001')
  assert.equal(percentInput(0.07), '7')
  assert.equal(percentInput(0.14), '14')
  assert.equal(percentInput(0.0725), '7.25')
  assert.equal(percentInput(0.123456), '12.3456')
  assert.equal(percentInput(0.035, 2), '3.5')
  assert.equal(percentInput(0.0333333, 2), '3.33')
  assert.equal(percentInput(0), '0')
  assert.equal(percentInput(-0.021), '-2.1')
  // What comes out reads back as the same rate.
  for (const rate of [0.07, 0.085, 0.1, 0.0425, 0.12]) assert.equal(Number(percentInput(rate)) / 100, rate)
})

test('an unknown currency code formats without throwing', () => {
  assert.doesNotThrow(() => fmtMoneyIn('RUPEES', 12))
})
