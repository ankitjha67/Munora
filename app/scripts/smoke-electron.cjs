// Boots the real main process against the built dist/ and checks the things an
// Electron upgrade, a packaging change or a careless edit is most likely to break:
// the privileged app:// scheme and its handler, the sandboxed preload bridge, the
// content security policy, encrypted secrets, the data file with its backup copy,
// and the fence around the outbound-request proxy.
//
//   npm run smoke:electron
//
// It runs in a throwaway data folder, so it never reads or writes the data of an
// installed copy or of a dev session. Exits 0 on success, 1 with the reasons on failure.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Leftovers from earlier runs: Chromium can still hold files open when this process
// exits, so a folder that could not be removed then is removed now.
for (const name of fs.readdirSync(os.tmpdir())) {
  if (name.startsWith('munora-smoke-')) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
}
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'munora-smoke-'));
process.env.MUNORA_USER_DATA = DATA_DIR; // read by main.cjs before the app is ready
process.on('exit', () => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* swept by the next run */ }
});

const { app, BrowserWindow, net, safeStorage } = require('electron');

require('../electron/main.cjs'); // registers schemes, IPC and creates the window

const TIMEOUT_MS = 45000;
const fail = (msg) => {
  try { console.error('SMOKE FAIL: ' + msg); } catch { /* nobody is reading */ }
  app.exit(1);
};
const timer = setTimeout(() => fail(`timed out after ${TIMEOUT_MS}ms`), TIMEOUT_MS);

// An error nobody caught makes Electron put up a dialog and wait for a click, which
// on a build machine is forever. The usual cause here is the reader of this output
// going away (`... | head`), which turns the next line printed into a write error.
process.on('uncaughtException', (err) => fail(err && err.stack ? err.stack : String(err)));
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => app.exit(1));

// What the page may call. A function added to or dropped from preload.cjs has to be
// added or dropped here too, which is the point: the bridge is the security boundary.
const BRIDGE = ['loadStore', 'saveStore', 'setAsideStore', 'eraseStore', 'openDataFolder', 'netFetch', 'saveTextFile', 'secretsProtected', 'scanEmail', 'onBeforeClose'];
const SECRET = 'smoke-secret-do-not-ship';
const DATA_FILE = path.join(DATA_DIR, 'munora-data.json');

app.whenReady().then(async () => {
  const problems = [];
  const check = (ok, what) => {
    console.log(`SMOKE ${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok) problems.push(what);
  };

  try {
    if (app.getPath('userData') !== DATA_DIR) return fail(`not using the throwaway data folder (using ${app.getPath('userData')})`);

    const [win] = BrowserWindow.getAllWindows();
    if (!win) return fail('no window was created');
    win.webContents.on('did-fail-load', (_e, code, desc, url) => fail(`did-fail-load ${code} ${desc} ${url}`));
    win.webContents.on('render-process-gone', (_e, d) => fail('renderer gone: ' + d.reason));
    if (win.webContents.isLoading()) await new Promise((res) => win.webContents.once('did-finish-load', res));
    const inPage = (source) => win.webContents.executeJavaScript(source, true);

    // ---- the page ----
    // React mounts a moment after the document finishes loading.
    let page = null;
    for (let i = 0; i < 40; i++) {
      page = await inPage(`(() => {
        const root = document.getElementById('root');
        const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
        let evalRuns = false;
        try { evalRuns = new Function('return 1')() === 1; } catch { evalRuns = false; }
        return {
          url: location.href,
          mounted: !!root && root.children.length > 0,
          bridgeKeys: window.munora && typeof window.munora === 'object' ? Object.keys(window.munora).sort() : null,
          bridgeTypes: window.munora ? Object.fromEntries(Object.entries(window.munora).map(([k, v]) => [k, typeof v])) : {},
          nodeLeak: typeof window.require !== 'undefined' || typeof window.process !== 'undefined' || typeof window.module !== 'undefined',
          csp: csp ? csp.getAttribute('content') : null,
          evalRuns,
          text: (document.body.innerText || '').slice(0, 160).replace(/\\s+/g, ' ').trim(),
        };
      })()`);
      if (page.mounted && page.text) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    check(/^app:\/\/bundle\//.test(page.url), `served from app:// (${page.url})`);
    check(page.mounted, 'React mounted');
    check(page.text.length > 0, `the first screen has text ("${page.text.slice(0, 70)}")`);
    check(!page.nodeLeak, 'no Node globals in the page');

    const expected = ['platform', ...BRIDGE].sort();
    check(JSON.stringify(page.bridgeKeys) === JSON.stringify(expected), `bridge exposes exactly ${expected.length} members (got ${JSON.stringify(page.bridgeKeys)})`);
    check(BRIDGE.every((k) => page.bridgeTypes[k] === 'function') && page.bridgeTypes.platform === 'string', 'bridge members have the expected types');

    const prefs = win.webContents.getLastWebPreferences() || {};
    check(prefs.contextIsolation === true && prefs.nodeIntegration === false && prefs.sandbox === true, 'window is sandboxed, context-isolated, without Node');

    // ---- content security policy ----
    const csp = page.csp || '';
    const directive = (name) => (csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' ')) || '').slice(name.length).trim();
    check(csp !== '', 'the page carries a content security policy');
    check(/'self'/.test(directive('script-src')) && !/unsafe-inline|unsafe-eval|https?:|\*/.test(directive('script-src').replace("'wasm-unsafe-eval'", '')), `scripts load from the app only (script-src ${directive('script-src')})`);
    check(directive('default-src') === "'self'", `default-src is 'self' (${directive('default-src')})`);
    check(page.evalRuns === false, 'the policy is enforced: code built from a string does not run');

    // ---- secrets and the data file ----
    const store = { schemaVersion: 2, settings: { currencyCode: 'USD', llm: { apiKey: SECRET }, emailInbox: { password: SECRET }, statementPasswords: [SECRET] }, accounts: [], transactions: [] };
    const first = await inPage(`window.munora.loadStore()`);
    check(first && first.status === 'empty', `a new data folder reads as empty (${first && first.status})`);

    check((await inPage(`window.munora.saveStore(${JSON.stringify(JSON.stringify(store))})`)) === true, 'the store saves');
    const raw = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : '';
    check(raw !== '', 'the data file is written in the data folder');
    const protectedNow = safeStorage.isEncryptionAvailable();
    check((await inPage(`window.munora.secretsProtected()`)) === protectedNow, `the page is told whether secrets are protected (${protectedNow})`);
    if (protectedNow) {
      const onDisk = raw ? JSON.parse(raw).settings : {};
      check(!raw.includes(SECRET), 'no secret is written to disk in the clear');
      check([onDisk.llm.apiKey, onDisk.emailInbox.password, onDisk.statementPasswords[0]].every((v) => typeof v === 'string' && v.startsWith('enc1:')), 'the API key, mail password and statement passwords are encrypted');
    } else {
      console.log('SMOKE note this machine has no secure storage, so the encryption checks were skipped');
    }
    const back = await inPage(`window.munora.loadStore()`);
    const loaded = back && back.status === 'ok' ? JSON.parse(back.json).settings : null;
    check(!!loaded && loaded.llm.apiKey === SECRET && loaded.emailInbox.password === SECRET && loaded.statementPasswords[0] === SECRET, 'secrets come back readable to the app');

    await inPage(`window.munora.saveStore(${JSON.stringify(JSON.stringify({ ...store, transactions: [{ id: 't1' }] }))})`);
    check(fs.existsSync(DATA_FILE + '.bak'), 'the previous good file is kept as a backup on the next save');
    check(!fs.existsSync(DATA_FILE + '.tmp'), 'no half-written temp file is left behind');

    // A damaged main file must fall back to the backup, not to an empty app.
    fs.writeFileSync(DATA_FILE, '{"settings":', 'utf8');
    const recovered = await inPage(`window.munora.loadStore()`);
    check(recovered && recovered.status === 'ok' && recovered.recovered === true, `a damaged data file falls back to the backup (${recovered && recovered.status})`);

    check((await inPage(`window.munora.eraseStore()`)) === true && fs.readdirSync(DATA_DIR).every((n) => !n.startsWith('munora-data.')), 'erasing removes every data file');
    const afterErase = await inPage(`window.munora.loadStore()`);
    check(afterErase && afterErase.status === 'empty', 'after erasing, the folder reads as empty again');

    // ---- the outbound-request proxy ----
    const refuse = async (req, why) => {
      const res = await inPage(`window.munora.netFetch(${JSON.stringify(req)})`);
      check(res && res.ok === false && res.status === 0, `the proxy refuses ${why} (${res && res.body})`);
    };
    await refuse({ url: 'file:///C:/Windows/win.ini' }, 'a file:// address');
    await refuse({ url: 'app://bundle/index.html' }, 'the app scheme');
    await refuse({ url: 'https://example.com/', method: 'DELETE' }, 'methods other than GET and POST');
    await refuse({ url: 'not a url' }, 'an unparseable address');

    // ---- the app's own file server, and the fence around the window ----
    // Asked from the main process: the page's own policy would stop these requests
    // before they reached the handler, and it is the handler that is being checked.
    const served = async (url) => {
      try { return (await net.fetch(url)).status; } catch (err) { return 'threw: ' + ((err && err.message) || err); }
    };
    const own = await served('app://bundle/index.html');
    check(own === 200, `the app scheme serves the built page (${own})`);
    const otherHost = await served('app://elsewhere/index.html');
    check(otherHost === 404, `the app scheme answers for one host only (${otherHost})`);
    const climbed = await served('app://bundle/..%2F..%2Fpackage.json');
    check(climbed === 403, `a path that climbs out of the app's folder is refused (${climbed})`);

    // A page that got the window to go elsewhere would inherit the bridge, and with it
    // the data. Neither target is a web address, so nothing is handed to the browser.
    // Each attempt ends one of three ways: the window arrives somewhere else (the fence
    // failed), the attempt is stopped, or it never begins. Waiting for the ending
    // itself is what makes this reliable: a new page can take over a second to arrive.
    const home = win.webContents.getURL();
    const attempt = (target) => new Promise((resolve) => {
      const wc = win.webContents;
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(waited);
        wc.removeListener('did-navigate', arrived);
        wc.removeListener('did-fail-provisional-load', stopped);
        resolve(outcome);
      };
      const arrived = (_e, url) => finish('it went to ' + url);
      const stopped = () => finish('it was stopped');
      const waited = setTimeout(() => finish('it never began'), 3000);
      wc.on('did-navigate', arrived);
      wc.on('did-fail-provisional-load', stopped);
      inPage(`setTimeout(() => { location.href = ${JSON.stringify(target)}; }, 0); true`).catch(() => finish('the page could not be asked'));
    });
    for (const [target, what] of [['app://elsewhere/index.html', 'another host under the app scheme'], ['file:///C:/Windows/win.ini', 'a file on the disk']]) {
      const outcome = await attempt(target);
      const now = win.webContents.getURL();
      const held = !outcome.startsWith('it went to') && outcome !== 'the page could not be asked' && now === home;
      check(held, `the window cannot be taken to ${what} (${held ? outcome : now === home ? outcome : 'it is at ' + now})`);
      if (!held) break; // the page is no longer the app, so nothing after this would mean anything
    }
    check((await inPage(`typeof window.munora === 'object' && !!document.getElementById('root') && document.getElementById('root').children.length > 0`)) === true, 'the app is still running after those attempts');

    // ---- assets ----
    // BrowserWindow has no icon getter, so check the file main.cjs resolves.
    const iconPath = [path.join(__dirname, '..', 'dist', 'icon.png'), path.join(__dirname, '..', 'build', 'icon.png')].find((p) => fs.existsSync(p));
    check(!!iconPath, `the window icon exists (${iconPath ? path.basename(path.dirname(iconPath)) + '/icon.png' : 'missing'})`);
    for (const asset of ['ocr/worker.min.js', 'ocr/core/tesseract-core-simd-lstm.wasm', 'ocr/lang/eng.traineddata.gz']) {
      check(fs.existsSync(path.join(__dirname, '..', 'dist', asset)), `the local OCR asset ships: ${asset}`);
    }

    clearTimeout(timer);
    if (problems.length) return fail(`${problems.length} check(s) failed:\n  - ` + problems.join('\n  - '));
    console.log('SMOKE OK');
    app.exit(0);
  } catch (err) {
    fail('the smoke test threw: ' + ((err && err.stack) || err));
  }
});
