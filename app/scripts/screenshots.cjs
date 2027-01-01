// Captures real PNG screenshots of each screen for the README/docs.
//
//   npm run screenshots
//
// Reuses electron/main.cjs so the window loads the built app over app://, starts it on
// the demo household, then drives it route by route with capturePage(). It runs in a
// throwaway data folder: the pictures never show, and the run never touches, the data
// of an installed copy.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

for (const name of fs.readdirSync(os.tmpdir())) {
  if (name.startsWith('munora-shots-')) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true })
}
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'munora-shots-'))
process.env.MUNORA_USER_DATA = DATA_DIR // read by main.cjs before the app is ready
process.on('exit', () => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }) } catch { /* swept by the next run */ }
})

const { app, BrowserWindow, nativeTheme } = require('electron')

nativeTheme.themeSource = 'light' // consistent light-mode shots

require('../electron/main.cjs') // registers scheme + IPC, creates the window

const OUT = path.join(__dirname, '..', '..', 'docs', 'screenshots')
fs.mkdirSync(OUT, { recursive: true })

// The fund explorer loads nothing until asked, then checks a few hundred funds one
// after another. Ask, and wait until every category has its list.
const LOAD_FUNDS = `
  (async () => {
    const button = [...document.querySelectorAll('button')].find((b) => /load fund data/i.test(b.textContent || ''))
    if (button) button.click()
    for (let i = 0; i < 360; i++) {
      await new Promise((r) => setTimeout(r, 500))
      const checking = /Checked \\d+ of \\d+/.test(document.body.innerText)
      if (!checking && document.querySelectorAll('.mf-row').length >= 20) return true
    }
    return false
  })()
`

// [route, file, wait-ms, optional script to run in the page before the wait]
const SHOTS = [
  ['/setup', 'setup', 2200],
  ['/transactions', 'transactions', 2200],
  ['/cashflow', 'cashflow', 2600],
  ['/spending', 'spending', 2400],
  ['/networth', 'networth', 2400],
  ['/accounts', 'accounts', 1800],
  ['/household', 'household', 2000],
  ['/planning', 'planning', 2600],
  ['/property/prp_linden', 'property', 2600],
  // The two pages below draw live prices, so they wait for the feeds to answer.
  ['/investments', 'investments', 7000],
  ['/funds', 'funds', 1500, LOAD_FUNDS],
  ['/assistant', 'assistant', 1800],
  ['/import', 'import', 1800],
  ['/settings', 'settings', 2000],
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// An error nobody caught makes Electron put up a dialog and wait for a click. End the
// run instead, also when the reader of this output has gone away.
process.on('uncaughtException', (err) => {
  try { console.error('SHOT FAIL:', err && err.stack ? err.stack : String(err)) } catch { /* nobody is reading */ }
  app.exit(1)
})
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => app.exit(1))

async function run(win) {
  win.setContentSize(1400, 880)
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r))
  await sleep(1500)

  // A new data folder opens on the welcome screen. Start the demo household from it,
  // the same way a person would.
  const started = await win.webContents.executeJavaScript(`
    (() => {
      const button = [...document.querySelectorAll('button')].find((b) => /demo data/i.test(b.textContent || ''))
      if (!button) return false
      button.click()
      return true
    })()
  `, true)
  if (!started) throw new Error('the welcome screen has no demo-data button to start from')
  await sleep(2500)

  for (const [route, name, wait, setup] of SHOTS) {
    await win.webContents.executeJavaScript(`
      (() => {
        location.hash = ${JSON.stringify('#' + route)};
        // force light theme and scroll to top for a clean frame
        document.documentElement.dataset.theme = 'light';
        const c = document.querySelector('.content'); if (c) c.scrollTo(0, 0);
        return true;
      })()
    `)
    if (setup) {
      await sleep(800)
      const ready = await win.webContents.executeJavaScript(setup, true)
      if (!ready) console.log(`SHOT note: ${name} was captured before its data finished loading`)
    }
    await sleep(wait)
    const img = await win.webContents.capturePage()
    const file = path.join(OUT, `${name}.png`)
    fs.writeFileSync(file, img.toPNG())
    console.log(`SHOT ${name}.png ${img.getSize().width}x${img.getSize().height} ${Math.round(fs.statSync(file).size / 1024)}KB`)
  }
}

app.whenReady().then(async () => {
  // main.cjs also runs on whenReady; give it a tick to create the window.
  await sleep(600)
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) {
    console.error('SHOT FAIL: no window')
    app.exit(1)
    return
  }
  try {
    await run(win)
    console.log('SHOT OK')
    app.exit(0)
  } catch (e) {
    console.error('SHOT FAIL:', e && e.message)
    app.exit(1)
  }
})
