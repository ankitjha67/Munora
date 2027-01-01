import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { resetStorage } from './setup'
import { getStorage } from '../src/lib/storage'
import type { LoadResult } from '../src/lib/storage'
import { emptyStore } from '../src/lib/types'
import type { Store } from '../src/lib/types'
import { calls, disk, onStep, reset, restart } from './fakes/capacitor-filesystem'

// The phone's storage adapter, run against an in-memory folder that behaves the way
// the file plugin's Android library does (see tests/fakes/capacitor-filesystem.ts).
// These prove the adapter's own logic. They do not prove a device: that needs a phone.

const host = globalThis as unknown as { Capacitor?: { isNativePlatform: () => boolean } }
const MAIN = 'munora-data.json'
const BAK = `${MAIN}.bak`
const TMP = `${MAIN}.tmp`
const CUT_SHORT = '{"schemaVersion":2,"settings":{"curr'

/** A store that can be told apart from the others by the name of its one profile. */
function state(n: number): Store {
  const s = emptyStore()
  s.profiles[0].name = `State ${n}`
  return s
}
const nameIn = (json: string | undefined) => (json === undefined ? undefined : (JSON.parse(json) as Store).profiles[0].name)
const loaded = (r: LoadResult) => (r.status === 'ok' ? r.store.profiles[0].name : r.status)
const flaggedRecovered = (r: LoadResult) => r.status === 'ok' && r.recovered === true
/** The app as it starts: a new adapter that knows nothing about the folder yet. */
const start = () => getStorage()
/** An app that has saved `n` times: the data file holds State n, the backup State n-1. */
async function appAfterSaves(n: number) {
  const app = start()
  await app.load()
  for (let i = 1; i <= n; i++) await app.save(state(i))
  return app
}

beforeEach(() => {
  reset()
  resetStorage()
  host.Capacitor = { isNativePlatform: () => true }
})
afterEach(() => {
  delete host.Capacitor
})

test('on a phone the store is one file, with the save before it kept as the backup', async () => {
  const app = start()
  assert.equal(app.kind, 'capacitor')
  assert.deepEqual(await app.load(), { status: 'empty' })

  await app.save(state(1))
  assert.deepEqual([...disk.keys()], [MAIN], 'one file, nothing left beside it')
  assert.equal(nameIn(disk.get(MAIN)), 'State 1')

  await app.save(state(2))
  assert.equal(nameIn(disk.get(MAIN)), 'State 2')
  assert.equal(nameIn(disk.get(BAK)), 'State 1', 'the backup is the file as it stood before this save')
  assert.equal(disk.has(TMP), false)

  const again = await start().load()
  assert.equal(loaded(again), 'State 2')
  assert.equal(flaggedRecovered(again), false)
})

test('a damaged data file is kept, and is never copied over the good backup', async () => {
  await appAfterSaves(2)
  disk.set(MAIN, CUT_SHORT)

  const app = start()
  const first = await app.load()
  assert.equal(loaded(first), 'State 1', 'opened from the backup')
  assert.equal(flaggedRecovered(first), true, 'and the person is told so')

  await app.save(state(3))
  assert.equal(nameIn(disk.get(MAIN)), 'State 3')
  assert.equal(nameIn(disk.get(BAK)), 'State 1', 'the last good copy was not replaced by the damaged file')
  const kept = [...disk.keys()].filter((k) => k.startsWith('munora-data.unreadable-'))
  assert.equal(kept.length, 1, 'the damaged file is kept under another name')
  assert.equal(disk.get(kept[0]), CUT_SHORT)
  assert.equal(disk.has(TMP), false)

  // The data file is good again, so from here on it is rotated into the backup as usual.
  await app.save(state(4))
  assert.equal(nameIn(disk.get(MAIN)), 'State 4')
  assert.equal(nameIn(disk.get(BAK)), 'State 3')
})

test('being killed in the middle of the rename loses nothing', async () => {
  let app = await appAfterSaves(2)
  onStep((step, path) => (step === 'rename:gap' && path === TMP ? 'die' : undefined))
  await assert.rejects(app.save(state(3)))
  assert.equal(disk.has(MAIN), false, 'the old file is gone and the new one has not taken its name')

  restart()
  app = start()
  const found = await app.load()
  assert.equal(loaded(found), 'State 3', 'the save that was cut off is finished on the next start')
  assert.equal(flaggedRecovered(found), false, 'nothing is missing, so there is nothing to warn about')
  assert.equal(nameIn(disk.get(MAIN)), 'State 3')
  assert.equal(nameIn(disk.get(BAK)), 'State 2')
  assert.equal(disk.has(TMP), false)

  await app.save(state(4))
  assert.equal(nameIn(disk.get(MAIN)), 'State 4')
  assert.equal(nameIn(disk.get(BAK)), 'State 3', 'and the file it finished is rotated like any other')
})

test('being killed while the new file is being written leaves the old one in charge', async () => {
  let app = await appAfterSaves(2)
  onStep((step, path) => (step === 'writeFile:half' && path === TMP ? 'die' : undefined))
  await assert.rejects(app.save(state(3)))
  assert.equal(nameIn(disk.get(MAIN)), 'State 2', 'the data file was not touched')

  restart()
  app = start()
  assert.equal(loaded(await app.load()), 'State 2')
  await app.save(state(4))
  assert.equal(nameIn(disk.get(MAIN)), 'State 4')
  assert.equal(nameIn(disk.get(BAK)), 'State 2')
  assert.equal(disk.has(TMP), false)
})

test('half a file left by a first save that was cut off is not taken for data', async () => {
  const app = start()
  await app.load()
  onStep((step) => (step === 'writeFile:half' ? 'die' : undefined))
  await assert.rejects(app.save(state(1)))
  assert.equal(disk.has(TMP), true)

  restart()
  assert.deepEqual(await start().load(), { status: 'empty' })
})

test('where renaming over the data file fails, the store is written in place', async () => {
  const app = await appAfterSaves(1)
  // Refused before anything is touched.
  onStep((step, path) => (step === 'rename' && path === TMP ? 'fail' : undefined))
  await app.save(state(2))
  assert.equal(nameIn(disk.get(MAIN)), 'State 2')
  assert.equal(nameIn(disk.get(BAK)), 'State 1')
  assert.equal(disk.has(TMP), false)

  // Failed after the old file had already been removed.
  onStep((step, path) => (step === 'rename:gap' && path === TMP ? 'fail' : undefined))
  await app.save(state(3))
  assert.equal(nameIn(disk.get(MAIN)), 'State 3')
  assert.equal(nameIn(disk.get(BAK)), 'State 2')
  assert.equal(disk.has(TMP), false)
})

test('a damaged file that cannot be moved aside is not written over', async () => {
  disk.set(MAIN, CUT_SHORT)
  disk.set(BAK, JSON.stringify(state(1)))
  const app = start()
  assert.equal(loaded(await app.load()), 'State 1')

  onStep((step, path) => (step === 'rename' && path === MAIN ? 'fail' : undefined))
  await assert.rejects(app.save(state(2)), 'the save fails where the person can see it')
  assert.equal(disk.get(MAIN), CUT_SHORT)
  assert.equal(nameIn(disk.get(BAK)), 'State 1')

  onStep(null)
  await app.save(state(2))
  assert.equal(nameIn(disk.get(MAIN)), 'State 2', 'once it can be moved, the save goes through')
  assert.equal([...disk.values()].includes(CUT_SHORT), true, 'and the damaged file is still there under its new name')
})

test('no data file but a backup that cannot be read is not a first run', async () => {
  disk.set(BAK, 'this is not a store')
  const found = await start().load()
  assert.equal(found.status, 'unreadable', 'the welcome screen would let the next save delete that backup')
})

test('data saved by a newer version is reported as such and nothing is touched', async () => {
  disk.set(MAIN, JSON.stringify({ ...emptyStore(), schemaVersion: 99 }))
  disk.set(BAK, JSON.stringify(state(1)))
  const before = new Map(disk)
  const found = await start().load()
  assert.deepEqual([found.status, found.status === 'unreadable' && found.reason], ['unreadable', 'newer'])
  assert.deepEqual(calls.filter((c) => !c.startsWith('readFile')), [], 'only read')
  assert.deepEqual(new Map(disk), before)
})

test('starting fresh keeps the data file, its backup and a half-finished save under other names', async () => {
  disk.set(MAIN, CUT_SHORT)
  disk.set(BAK, 'this is not a store')
  disk.set(TMP, 'half a save')
  const app = start()
  assert.equal((await app.load()).status, 'unreadable')

  await app.setAside()
  const names = [...disk.keys()]
  assert.equal(names.length, 3, 'nothing was deleted')
  assert.ok(names.every((n) => /^munora-data\.set-aside-\d+\.json(\.bak|\.tmp)?$/.test(n)), names.join(', '))
  assert.deepEqual([...disk.values()].sort(), [CUT_SHORT, 'half a save', 'this is not a store'].sort())
  assert.deepEqual(await start().load(), { status: 'empty' }, 'the next start is a first run')

  await app.save(state(1))
  assert.equal(nameIn(disk.get(MAIN)), 'State 1')
  assert.equal(disk.size, 4, 'the three old files are still there beside the new one')
})

test('erasing removes every file the app wrote and nothing else', async () => {
  const app = await appAfterSaves(2)
  disk.set(TMP, 'half a save')
  disk.set('munora-data.set-aside-1700000000000.json', 'set aside earlier')
  disk.set('munora-data.set-aside-1700000000000.json.bak', 'its backup')
  disk.set('munora-data.unreadable-1700000000001.json', 'kept as unreadable')
  disk.set('something-else.txt', 'not written by the store')

  await app.erase()
  assert.deepEqual([...disk.keys()], ['something-else.txt'])
  assert.deepEqual(await start().load(), { status: 'empty' })

  // A store saved afterwards starts clean: there is no old file to rotate or keep.
  await app.save(state(5))
  assert.deepEqual([...disk.keys()].sort(), [MAIN, 'something-else.txt'].sort())
})

test('if the folder cannot be listed, erasing still removes the data file and its backup', async () => {
  const app = await appAfterSaves(2)
  disk.set(TMP, 'half a save')
  onStep((step) => (step === 'readdir' ? 'fail' : undefined))
  await app.erase()
  assert.deepEqual([...disk.keys()], [])
})

test('in a browser, erasing removes the store and the copies set aside, and nothing else', async () => {
  delete host.Capacitor
  const app = getStorage()
  assert.equal(app.kind, 'browser')
  await app.save(state(1))
  await app.setAside()
  await app.save(state(2))
  localStorage.setItem('unrelated', 'kept')
  const keys = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
  assert.equal(keys().length, 3, 'the store, the copy set aside, and the unrelated key')

  await app.erase()
  assert.deepEqual(keys(), ['unrelated'])
  assert.deepEqual(await app.load(), { status: 'empty' })
})
