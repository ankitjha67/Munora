// Uses the built desktop app end to end, the way a person does, and checks that what
// they did is still there afterwards.
//
//   npm run journey
//
// The app is started four times, on throwaway data folders:
//
//   0. A start with nothing, in a folder of its own. "Start with my own data" has to
//      open Quick setup, the page where a position is typed in, and the app's front
//      door has to lead there until something has been entered. Then that folder is
//      opened again and everything is erased through Settings: no data file may be
//      left, and nothing of the app in the page's own storage.
//   1. A first start on a second folder. The welcome screen, the demo household, every
//      screen opened in turn, a transaction added through the form, and the window
//      closed straight away, before the app's short save delay has passed.
//   2. A second start on that folder. The transaction has to be in the file and in the
//      list, and a second copy of the app started on the same data has to step aside
//      without touching the file.
//
// Two separate things keep that last edit: the window waits for the page to write what
// is pending before it goes, and the page writes by itself when it is hidden or
// unloaded. Either one is enough (tried by switching each off in turn), so this check
// fails when the edit is actually lost, which takes both being broken.
//
// Along the way the page's own log is watched: anything the content security policy
// stopped, or any error nothing caught, fails the run. `npm run smoke:electron` checks
// the walls (bridge, policy, encryption, proxy); this checks that the house is lived in.
//
// It needs the built app (the npm script builds it). Nothing here reads or writes the
// data of an installed copy or of a dev session. Exits 0 on success, 1 otherwise.

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(root, 'scripts', 'journey-electron.cjs')
const MERCHANT = 'Journey Check Cafe'
const AMOUNT = -12.34
const ACCOUNT = 'Journey Check Savings'
const BALANCE = 4321.5
const CONTRIBUTION = 'Journey Check Deposit'
const OWN_ACCOUNT = 'Journey Check Current'

if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
  console.error('JOURNEY FAIL there is no built app in dist/. Run `npm run journey`, which builds it first.')
  process.exit(1)
}

// Chromium can still hold files open when a run ends, so a folder that could not be
// removed then is removed now.
for (const name of fs.readdirSync(os.tmpdir())) {
  if (name.startsWith('munora-journey-')) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true })
}
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'munora-journey-'))
const dataFile = path.join(dataDir, 'munora-data.json')
const ownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'munora-journey-'))
process.on('exit', () => {
  for (const dir of [dataDir, ownDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* swept by the next run */ }
  }
})

// Asked of Node, the electron package answers with the path of its executable.
const electron = createRequire(import.meta.url)('electron')

const problems = []
const check = (ok, what) => {
  console.log(`JOURNEY ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) problems.push(what)
}

/** Start the app for one stage, on one data folder, and return what it printed. */
function stage(name, dir = dataDir) {
  const env = { ...process.env, MUNORA_USER_DATA: dir, MUNORA_JOURNEY_STAGE: name }
  delete env.ELECTRON_RUN_AS_NODE // set by some editors' terminals; it would start Node, not the app
  const res = spawnSync(electron, [script], { cwd: root, env, encoding: 'utf8', timeout: 180000 })
  const lines = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.split(/\r?\n/).filter((l) => l.startsWith('JOURNEY '))
  for (const line of lines) console.log(line)
  const failed = lines.filter((l) => l.startsWith('JOURNEY FAIL'))
  for (const line of failed) problems.push(line.slice('JOURNEY FAIL '.length))
  return { lines, status: res.status, error: res.error }
}

console.log(`JOURNEY data folders ${ownDir} and ${dataDir}`)

// ---- a start with nothing ----
const own = stage('own', ownDir)
check(own.lines.includes('JOURNEY stage own done'), 'the start with own data finished')
check(own.status === 0, `it exited cleanly (exit ${own.status}${own.error ? `, ${own.error.message}` : ''})`)
let ownSaved = null
try { ownSaved = JSON.parse(fs.readFileSync(path.join(ownDir, 'munora-data.json'), 'utf8')) } catch { /* reported below */ }
check(ownSaved !== null && ownSaved.transactions.length === 0 && ownSaved.accounts.length === 1 && ownSaved.accounts[0].name === OWN_ACCOUNT, `its file holds the one account that was typed and nothing made up (${ownSaved ? `${ownSaved.accounts.length} accounts, ${ownSaved.transactions.length} transactions` : 'no readable file'})`)

// ---- that folder again: erase everything ----
if (own.status === 0 && ownSaved !== null) {
  const erase = stage('erase', ownDir)
  check(erase.lines.includes('JOURNEY stage erase done'), 'the erase finished')
  check(erase.status === 0, `it exited cleanly (exit ${erase.status}${erase.error ? `, ${erase.error.message}` : ''})`)
  const leftBehind = fs.readdirSync(ownDir).filter((n) => n.startsWith('munora-data.'))
  check(leftBehind.length === 0, `with the app gone, the folder holds no data file (${leftBehind.join(', ') || 'none'})`)
} else {
  console.log('JOURNEY note the erase was skipped because the start with own data failed')
}

// ---- first start ----
const first = stage('first')
check(first.lines.includes('JOURNEY stage first closing'), 'the first start got as far as closing its window')
check(first.status === 0, `the app quit by itself once the window closed (exit ${first.status}${first.error ? `, ${first.error.message}` : ''})`)

// What the first start left on disk, read without the app.
let saved = null
try { saved = JSON.parse(fs.readFileSync(dataFile, 'utf8')) } catch { /* reported below */ }
check(saved !== null, 'the data file is readable after the app has gone')
if (saved) {
  const added = saved.transactions.filter((t) => t.merchant === MERCHANT)
  check(added.length === 1, `the transaction added just before closing was written (${added.length} found)`)
  check(added.length === 1 && added[0].amount === AMOUNT, `it was saved as money out of the amount typed (${added[0]?.amount})`)
  const expected = Number((first.lines.find((l) => l.startsWith('JOURNEY expect ')) ?? '').slice('JOURNEY expect '.length))
  check(saved.transactions.length === expected, `nothing else was added or lost (${saved.transactions.length} transactions, ${expected} expected)`)
  check(!fs.existsSync(dataFile + '.tmp'), 'no half-written temp file is left behind')

  // What was entered on Quick setup, as the file has it.
  const account = saved.accounts.filter((a) => a.name === ACCOUNT)
  check(account.length === 1 && account[0].openingBalance === BALANCE && account[0].type === 'checking', `the account typed on Quick setup was written with its balance (${JSON.stringify(account.map((a) => [a.type, a.openingBalance]))})`)
  check(account.length === 1 && /^\d{4}-\d{2}-\d{2}$/.test(account[0].openingDate ?? '') && !account[0].balanceHistory, `its balance is dated the day it was entered and follows its transactions from there (${account[0]?.openingDate})`)
  const plans = (saved.recurring ?? []).filter((p) => p.name === CONTRIBUTION)
  check(plans.length === 1 && plans[0].kind === 'cash' && plans[0].amount === 150 && plans[0].frequency === 'fortnightly', `the recurring investment was written with its amount and frequency (${JSON.stringify(plans.map((p) => [p.kind, p.amount, p.frequency]))})`)
  check(plans.length === 1 && saved.accounts.some((a) => a.id === plans[0].accountId && (a.type === 'investment' || a.type === 'retirement')), 'it goes into an investment or retirement account')
  check((saved.recurring ?? []).length === 6, `the demo household's five recurring investments are there beside it (${(saved.recurring ?? []).length} in all)`)
}

// ---- second start ----
if (problems.length === 0) {
  const second = stage('second')
  check(second.lines.includes('JOURNEY stage second done'), 'the second start finished')
  check(second.status === 0, `the second start exited cleanly (exit ${second.status}${second.error ? `, ${second.error.message}` : ''})`)
} else {
  console.log('JOURNEY note the second start was skipped because the first one failed')
}

if (problems.length) {
  console.error(`JOURNEY FAILED: ${problems.length} problem(s)\n  - ` + [...new Set(problems)].join('\n  - '))
  process.exit(1)
}
console.log('JOURNEY OK')
