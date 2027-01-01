// Runs the live-feed checks inside the real desktop app: the built page, its content
// security policy, the preload bridge and the main-process proxy, all as shipped.
// Started by `npm run check:feeds:desktop`, which builds the app and the check bundle
// first and passes the bundle's path as the first argument.
//
// It runs in a throwaway data folder, so it never reads or writes the data of an
// installed copy or of a dev session. Exits 0 when every check passed and the page was
// refused nothing, 1 otherwise.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [bundlePath, ...filters] = process.argv.slice(2);
if (!bundlePath || !fs.existsSync(bundlePath)) {
  console.error('FEEDS FAIL: no check bundle given. Run this through `npm run check:feeds:desktop`.');
  process.exit(1);
}
if (!fs.existsSync(path.join(__dirname, '..', 'dist', 'index.html'))) {
  console.error('FEEDS FAIL: the app is not built. Run `npm run build` first, or use `npm run check:feeds:desktop`.');
  process.exit(1);
}

// Leftovers from earlier runs: Chromium can still hold files open when this process
// exits, so a folder that could not be removed then is removed now.
for (const name of fs.readdirSync(os.tmpdir())) {
  if (name.startsWith('munora-feeds-')) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
}
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'munora-feeds-'));
process.env.MUNORA_USER_DATA = DATA_DIR; // read by main.cjs before the app is ready
process.on('exit', () => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* swept by the next run */ }
});

const { app, BrowserWindow } = require('electron');

require('../electron/main.cjs'); // registers schemes, IPC and creates the window

// The slowest checks download the full scheme list (about 6 MB) and the latest NAV of
// every scheme (about 11 MB), then rank a fund category one lookup at a time.
const TIMEOUT_MS = 8 * 60 * 1000;
const fail = (msg) => {
  try { console.error('FEEDS FAIL: ' + msg); } catch { /* nobody is reading */ }
  app.exit(1);
};
const timer = setTimeout(() => fail(`timed out after ${TIMEOUT_MS / 60000} minutes`), TIMEOUT_MS);

// An error nobody caught makes Electron put up a dialog and wait for a click. End the
// run instead, also when the reader of this output has gone away.
process.on('uncaughtException', (err) => fail(err && err.stack ? err.stack : String(err)));
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => app.exit(1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  try {
    if (app.getPath('userData') !== DATA_DIR) return fail(`not using the throwaway data folder (using ${app.getPath('userData')})`);

    // main.cjs also creates its window on whenReady; give it a moment.
    let win;
    for (let i = 0; i < 40 && !win; i++) {
      win = BrowserWindow.getAllWindows()[0];
      if (!win) await sleep(250);
    }
    if (!win) return fail('the app opened no window');
    if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));

    const where = win.webContents.getURL();
    if (!where.startsWith('app://bundle/')) return fail(`the page is not served from app:// (it is ${where})`);

    // Loading the bundle only defines the function; calling it starts the requests.
    await win.webContents.executeJavaScript(fs.readFileSync(bundlePath, 'utf8'), true);
    const report = await win.webContents.executeJavaScript(`window.__munoraFeedChecks(${JSON.stringify(filters)})`, true);
    clearTimeout(timer);

    for (const line of report.lines) console.log(line);
    if (report.total === 0) return fail('no check matched');

    console.log(`\n${report.direct} requests went out from the page itself; the rest went through the main-process proxy.`);
    let problems = report.failed;
    if (!report.bridge) {
      problems++;
      console.log('FAIL  the page has no bridge to the main-process proxy');
    }
    if (report.refused.length > 0) {
      problems += report.refused.length;
      console.log('FAIL  the page asked for these itself and was refused (no connection, the content security');
      console.log('      policy, or a reply without a cross-origin header):');
      for (const url of report.refused) console.log(`        ${url}`);
    } else if (report.direct > 0) {
      console.log('ok    the page was given every reply it asked for itself');
    }

    const verdict = [report.failed ? `${report.failed} of ${report.total} checks failed` : `All ${report.total} checks passed in the desktop app`];
    if (report.refused.length > 0) verdict.push(`${report.refused.length} ${report.refused.length === 1 ? 'address' : 'addresses'} refused to the page`);
    console.log(`\n${verdict.join('; ')}.`);
    app.exit(problems ? 1 : 0);
  } catch (err) {
    fail(err && err.stack ? err.stack : String(err));
  }
});
