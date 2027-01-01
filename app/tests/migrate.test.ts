import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { CURRENT_SCHEMA, migrateStore } from '../src/lib/migrate'
import { interpret } from '../src/lib/storage'
import { emptyStore } from '../src/lib/types'
import { keepDeviceSettings, readBackup, buildBackup } from '../src/lib/backup'
import { todayISO } from '../src/lib/dates'

const base = () => JSON.parse(JSON.stringify(emptyStore())) as Record<string, unknown>

test('anything that is not a store is rejected, never guessed at', () => {
  for (const raw of [null, 'x', 42, [], {}, { schemaVersion: 2 }, { schemaVersion: 2, accounts: [] }, { schemaVersion: 0, accounts: [], transactions: [] }]) {
    const r = migrateStore(raw)
    assert.equal(r.ok, false)
  }
})

test('a store written by a later version is refused rather than opened and trimmed', () => {
  const r = migrateStore({ ...base(), schemaVersion: CURRENT_SCHEMA + 1 })
  assert.deepEqual(r, { ok: false, reason: 'newer', version: CURRENT_SCHEMA + 1 })
})

test('missing lists are filled in so no page meets undefined', () => {
  const raw = base()
  for (const k of ['profiles', 'households', 'categoryGroups', 'categories', 'tags', 'properties', 'importRules']) delete raw[k]
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.deepEqual(r.store.categories, [])
  assert.deepEqual(r.store.importRules, [])
  assert.equal(r.store.profiles.length, 1, 'a default person is always present')
})

test('v1 stores gain account owners', () => {
  const raw = { ...base(), schemaVersion: 1, accounts: [{ id: 'a', name: 'A', type: 'checking', openingBalance: 5, openingDate: '2024-01-01' }] }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.equal(r.store.schemaVersion, 2)
  assert.equal(r.store.accounts[0].profileId, 'prof_self')
})

test('balance history is sorted, de-duplicated and stripped of junk', () => {
  const raw = {
    ...base(),
    accounts: [
      { id: 'a', name: 'Fund', type: 'investment', openingBalance: 0, openingDate: '2024-01-01', balanceHistory: [{ month: '2024-03', balance: 3 }, { month: '2024-01', balance: 1 }, { month: 'bad', balance: 9 }, { month: '2024-03', balance: 4 }, null] },
      { id: 'b', name: 'Empty', type: 'investment', openingBalance: 7, openingDate: '2024-01-01', balanceHistory: 'nope' },
    ],
  }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.deepEqual(r.store.accounts[0].balanceHistory, [{ month: '2024-01', balance: 1 }, { month: '2024-03', balance: 4 }])
  assert.equal(r.store.accounts[1].balanceHistory, undefined)
})

test('a transaction with an impossible date is kept, moved to today and flagged', () => {
  const raw = {
    ...base(),
    accounts: [{ id: 'a', name: 'A', type: 'checking', openingBalance: 0, openingDate: '2024-01-01' }],
    transactions: [
      { id: 't1', date: '0026-03-04', merchant: 'Shop', amount: -5, accountId: 'a' },
      { id: 't2', date: '2024-02-30', merchant: 'Shop', amount: -6, accountId: 'a' },
      { id: 't3', date: '2024-02-10', merchant: 'Shop', amount: -7, accountId: 'a' },
    ],
  }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  const [t1, t2, t3] = r.store.transactions
  assert.equal(t1.date, todayISO())
  assert.equal(t1.needsReview, true)
  assert.match(t1.notes ?? '', /0026-03-04/)
  assert.equal(t2.date, todayISO())
  assert.equal(t3.date, '2024-02-10')
  assert.equal(t3.needsReview, undefined)
})

test('duplicate ids are separated and rows without a usable amount are dropped', () => {
  const raw = {
    ...base(),
    accounts: [{ id: 'a', name: 'A', type: 'checking', openingBalance: 0, openingDate: '2024-01-01' }, { id: 'a', name: 'Twin', type: 'checking', openingBalance: 0, openingDate: '2024-01-01' }],
    transactions: [
      { id: 'dup', date: '2024-02-10', merchant: 'One', amount: -1, accountId: 'a' },
      { id: 'dup', date: '2024-02-11', merchant: 'Two', amount: -2, accountId: 'a' },
      { id: 'x', date: '2024-02-12', merchant: 'NaN', amount: 'ten', accountId: 'a' },
      'garbage',
    ],
  }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.equal(r.store.accounts.length, 1)
  assert.equal(r.store.transactions.length, 2)
  assert.notEqual(r.store.transactions[0].id, r.store.transactions[1].id)
})

test('holdings and goal links that point at a missing account are removed', () => {
  const raw = {
    ...base(),
    accounts: [{ id: 'a', name: 'Broker', type: 'investment', openingBalance: 0, openingDate: '2024-01-01' }],
    holdings: [
      { id: 'h1', accountId: 'a', kind: 'security', symbol: 'AAPL', name: 'Apple', quantity: 2, currency: 'USD' },
      { id: 'h2', accountId: 'gone', kind: 'security', symbol: 'MSFT', name: 'Microsoft', quantity: 1, currency: 'USD' },
    ],
    plans: [{ id: 'p', name: 'Goal', kind: 'other', targetAmount: 100, accountIds: ['a', 'gone'], funds: null, createdAt: 1 }],
  }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.deepEqual(r.store.holdings?.map((h) => h.id), ['h1'])
  assert.deepEqual(r.store.plans?.[0].accountIds, ['a'])
  assert.deepEqual(r.store.plans?.[0].funds, [])
})

test('migration does not modify the object it was given', () => {
  const raw = { ...base(), schemaVersion: 1, accounts: [{ id: 'a', name: 'A', type: 'checking', openingBalance: 5, openingDate: '2024-01-01' }] }
  const before = JSON.stringify(raw)
  migrateStore(raw)
  assert.equal(JSON.stringify(raw), before)
})

test('stored text: nothing is empty, bad JSON and newer data are unreadable, never empty', () => {
  assert.deepEqual(interpret(null), { status: 'empty' })
  assert.deepEqual(interpret('   '), { status: 'empty' })
  assert.deepEqual(interpret('{"schemaVersion":2,"accou'), { status: 'unreadable', reason: 'corrupt' })
  assert.deepEqual(interpret('{"hello":1}'), { status: 'unreadable', reason: 'corrupt' })
  assert.equal(interpret(JSON.stringify({ ...base(), schemaVersion: 99 })).status, 'unreadable')
  const ok = interpret(JSON.stringify(base()), true)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.status === 'ok' && ok.recovered, true)
})

test('restoring a backup without keys keeps this device signed in', () => {
  const device = emptyStore()
  device.settings.llm = { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-device' }
  device.settings.emailInbox = { host: 'imap.example.com', port: 993, secure: true, user: 'me@example.com', password: 'app-pw' }
  device.settings.statementPasswords = ['1234']

  const source = emptyStore()
  source.settings.llm = { provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-other' }
  const { store: restored, manifest } = readBackup(JSON.stringify(buildBackup(source)))
  assert.equal(manifest?.includesSecrets, false)
  assert.equal(restored.settings.llm?.apiKey, undefined, 'a normal backup carries no key')

  const merged = keepDeviceSettings(restored, device)
  assert.deepEqual(merged.settings.llm, { provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-device' })
  assert.equal(merged.settings.emailInbox?.password, 'app-pw')
  assert.deepEqual(merged.settings.statementPasswords, ['1234'])
  assert.equal(restored.settings.emailInbox, undefined, 'the input is left alone')
})

test('a backup that does include keys wins over the device', () => {
  const device = emptyStore()
  device.settings.llm = { provider: 'openai', apiKey: 'sk-device' }
  const source = emptyStore()
  source.settings.llm = { provider: 'anthropic', apiKey: 'sk-ant-backup' }
  const { store: restored } = readBackup(JSON.stringify(buildBackup(source, { includeSecrets: true })))
  assert.deepEqual(keepDeviceSettings(restored, device).settings.llm, { provider: 'anthropic', apiKey: 'sk-ant-backup' })
})

test('a different provider in a keyless backup does not get the device key', () => {
  const device = emptyStore()
  device.settings.llm = { provider: 'openai', apiKey: 'sk-device' }
  const source = emptyStore()
  source.settings.llm = { provider: 'anthropic', model: 'claude-haiku-4-5' }
  const { store: restored } = readBackup(JSON.stringify(buildBackup(source)))
  assert.deepEqual(keepDeviceSettings(restored, device).settings.llm, { provider: 'openai', apiKey: 'sk-device' })
})

test('a raw data file with keys encrypted for another account restores without them', () => {
  const raw = emptyStore()
  raw.settings.llm = { provider: 'openai', apiKey: 'enc1:AAAA' }
  raw.settings.emailInbox = { host: 'h', port: 993, secure: true, user: 'u', password: 'enc1:BBBB' }
  raw.settings.statementPasswords = ['enc1:CCCC', 'plain']
  const { store, warnings } = readBackup(JSON.stringify(raw))
  assert.equal(store.settings.llm?.apiKey, undefined)
  assert.equal(store.settings.emailInbox?.password, undefined)
  assert.deepEqual(store.settings.statementPasswords, ['plain'])
  assert.ok(warnings.some((w) => /left out/.test(w)))
})

test('backups from a newer version are refused with a clear reason', () => {
  const file = buildBackup(emptyStore())
  ;(file.data as unknown as { schemaVersion: number }).schemaVersion = 99
  assert.throws(() => readBackup(JSON.stringify(file)), /newer version/)
  assert.throws(() => readBackup('{not json'), /not valid JSON/)
  assert.throws(() => readBackup('{"a":1}'), /does not look like/)
})

test('accounts, properties and goals of a missing person are handed to someone who exists', () => {
  const raw = {
    ...base(),
    profiles: [{ id: 'prof_a', name: 'Asha', color: '#16A34A' }, { id: 'prof_a', name: 'Twin', color: '#16A34A' }, { id: 'prof_b', name: '', color: 'red' }],
    households: [{ id: 'hh', name: 'Home', profileIds: ['prof_a', 'prof_gone'] }],
    accounts: [
      { id: 'a1', name: 'No owner', type: 'checking', openingBalance: 0, openingDate: '2024-01-01' },
      { id: 'a2', name: 'Gone owner', type: 'checking', openingBalance: 0, openingDate: '2024-01-01', profileId: 'prof_gone' },
      { id: 'a3', name: 'Fine', type: 'checking', openingBalance: 0, openingDate: '2024-01-01', profileId: 'prof_b' },
    ],
    properties: [{ id: 'p1', name: 'Flat', profileId: 'prof_gone' }],
    plans: [{ id: 'g1', name: 'Goal', kind: 'other', targetAmount: 1, accountIds: [], funds: [], profileId: 'prof_gone', createdAt: 1 }],
  }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.deepEqual(r.store.profiles.map((p) => p.id), ['prof_a', 'prof_b'])
  assert.equal(r.store.profiles[1].name, 'Person')
  assert.equal(r.store.profiles[1].color, '#4F46E5')
  // The default person does not exist here, so the first person takes the strays.
  assert.deepEqual(r.store.accounts.map((a) => a.profileId), ['prof_a', 'prof_a', 'prof_b'])
  assert.equal(r.store.properties[0].profileId, 'prof_a')
  assert.equal(r.store.plans?.[0].profileId, undefined)
  assert.deepEqual(r.store.households[0].profileIds, ['prof_a'])
})

test('an account with no owner stays with the default person when that person exists', () => {
  const raw = { ...base(), accounts: [{ id: 'a1', name: 'Mine', type: 'checking', openingBalance: 0, openingDate: '2024-01-01' }] }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.equal(r.store.accounts[0].profileId, undefined)
})

test('references to categories that no longer exist are cleared, not left dangling', () => {
  const raw = {
    ...base(),
    categoryGroups: [{ id: 'g1', name: 'Food', kind: 'spend', color: 'blue' }],
    categories: [
      { id: 'c1', groupId: 'g1', name: 'Groceries' },
      { id: 'c2', groupId: 'g_gone', name: 'Orphan' },
    ],
    accounts: [{ id: 'a', name: 'A', type: 'checking', openingBalance: 0, openingDate: '2024-01-01' }],
    transactions: [
      { id: 't1', date: '2024-02-10', merchant: 'Shop', amount: -5, accountId: 'a', categoryId: 'c1' },
      { id: 't2', date: '2024-02-10', merchant: 'Shop', amount: -5, accountId: 'a', categoryId: 'c2' },
      { id: 't3', date: '2024-02-10', merchant: 'Shop', amount: -9, accountId: 'a', splits: [{ id: 's1', amount: -4, categoryId: 'c_gone' }, { id: 's2', amount: -5, categoryId: 'c1' }] },
    ],
    importRules: [
      { id: 'r1', match: 'shop', categoryId: 'c1', createdAt: 1 },
      { id: 'r2', match: 'cafe', categoryId: 'c2', createdAt: 1 },
      { id: 'r3', match: 'amzn', categoryId: 'c2', merchant: 'Amazon', createdAt: 1 },
    ],
  }
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.equal(r.store.categoryGroups[0].kind, 'expense')
  assert.equal(r.store.categoryGroups[0].color, '#64748B')
  assert.deepEqual(r.store.categories.map((c) => c.id), ['c1'])
  assert.deepEqual(r.store.transactions.map((t) => t.categoryId), ['c1', undefined, undefined])
  assert.deepEqual(r.store.transactions[2].splits?.map((s) => s.categoryId), [undefined, 'c1'])
  assert.deepEqual(r.store.importRules.map((x) => [x.id, x.categoryId]), [['r1', 'c1'], ['r3', undefined]])
})

test('notes and statement wording that are not text are dropped, and text ones are kept', () => {
  const raw = base()
  raw.accounts = [{ id: 'acc_1', name: 'Checking', type: 'checking', openingBalance: 0, openingDate: '2026-01-01' }]
  raw.transactions = [
    { id: 't1', date: '2026-03-01', merchant: 'A', amount: -1, accountId: 'acc_1', notes: 42, importedAs: { text: 'x' } },
    { id: 't2', date: '2026-03-02', merchant: 'B', amount: -2, accountId: 'acc_1', notes: 'kept', importedAs: 'POS B STORE 0042' },
  ]
  const r = migrateStore(raw)
  assert.ok(r.ok)
  if (!r.ok) return
  assert.deepEqual(r.store.transactions.map((t) => [t.notes, t.importedAs]), [[undefined, undefined], ['kept', 'POS B STORE 0042']])
})
