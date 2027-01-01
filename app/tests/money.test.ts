import { test } from 'node:test'
import assert from 'node:assert/strict'
import { roundMoney } from '../src/lib/money'

test('rounds half-cents on the decimal value, not its binary approximation', () => {
  assert.equal(roundMoney(1.005), 1.01)
  assert.equal(roundMoney(2250.555), 2250.56)
  assert.equal(roundMoney(8.345), 8.35)
  assert.equal(roundMoney(1.255), 1.26)
  // What the naive formula does with the same input, for contrast.
  assert.equal(Math.round(1.005 * 100) / 100, 1)
})

test('ordinary amounts pass through unchanged', () => {
  for (const n of [0, 1, 12.34, 99.99, 1234567.89, 0.01, 100, 19.9]) assert.equal(roundMoney(n), n)
  assert.equal(roundMoney(0.1 + 0.2), 0.3)
  assert.equal(roundMoney(12.3449), 12.34)
  assert.equal(roundMoney(12.3451), 12.35)
})

test('negatives round away from zero and never produce negative zero', () => {
  assert.equal(roundMoney(-1.005), -1.01)
  assert.equal(roundMoney(-12.34), -12.34)
  assert.ok(Object.is(roundMoney(-0.001), 0), 'no -0')
  assert.ok(Object.is(roundMoney(-0), 0))
})

test('other precisions and edge values', () => {
  assert.equal(roundMoney(1234.5, 0), 1235)
  assert.equal(roundMoney(1.23456, 4), 1.2346)
  assert.equal(roundMoney(1e21), 1e21)
  assert.equal(roundMoney(1e-9), 0)
  assert.ok(Number.isNaN(roundMoney(Number.NaN)))
  assert.equal(roundMoney(Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY)
})
