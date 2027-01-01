import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newId } from '../src/lib/ids'

test('ids made in one burst are all different, however fast they are made', () => {
  // An import makes thousands of records inside a few milliseconds. With the clock and
  // a random tail alone, a run this size repeats an id almost every time, and two
  // transactions that share an id are edited and deleted together.
  const count = 200_000
  const seen = new Set<string>()
  for (let i = 0; i < count; i++) seen.add(newId('txn'))
  assert.equal(seen.size, count)
})

test('an id keeps the prefix of its record type and is safe to use as a key', () => {
  for (const prefix of ['txn', 'acc', 'hld', 'rec']) {
    const id = newId(prefix)
    assert.match(id, new RegExp(`^${prefix}_[0-9a-z]{16,}$`))
  }
  assert.notEqual(newId('acc'), newId('acc'))
})
