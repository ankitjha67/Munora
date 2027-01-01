const { app, BrowserWindow, dialog, ipcMain, shell, protocol, net, session, safeStorage } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const fsp = fs.promises;

// Only an unpackaged run may be pointed at a dev server. A packaged build that
// honoured this variable could be started with it set and made to load a remote
// page with the data bridge attached.
const DEV_URL = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;
const APP_SCHEME = 'app';
const APP_HOST = 'bundle';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const DIST_DIR = path.join(__dirname, '..', 'dist');

// Development and test runs must never touch the installed app's data. Electron names
// the user-data folder after productName even when unpackaged, so without this a
// `npm run dev` session reads and writes the same file as the real app. Scripts that
// need a specific folder (the smoke test, screenshots) pass MUNORA_USER_DATA.
if (process.env.MUNORA_USER_DATA) app.setPath('userData', process.env.MUNORA_USER_DATA);
else if (!app.isPackaged) app.setPath('userData', path.join(app.getPath('appData'), 'Munora-dev'));

// One window per data file. A second instance would hold its own copy of the store in
// memory and each would overwrite the other's saves, silently losing edits.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

// Window/taskbar icon. dist/ is what ships; build/ is the source and covers a dev
// run before the first build.
const ICON_PATH = [path.join(DIST_DIR, 'icon.png'), path.join(__dirname, '..', 'build', 'icon.png')].find((p) => fs.existsSync(p));

// The packaged app is served from a private, standard, secure scheme instead of
// file:// so same-origin rules, workers, fetch and the CSP all behave normally,
// and a compromised page cannot wander the filesystem.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const DATA_NAME = 'munora-data';
const dataDir = () => app.getPath('userData');
const dataFile = () => path.join(dataDir(), `${DATA_NAME}.json`);
const backupFile = () => dataFile() + '.bak';

// ---------- secrets at rest ----------
// API keys, the IMAP app password and statement-PDF passwords are encrypted with
// the OS keychain (DPAPI on Windows) before the store touches disk, and decrypted
// on load. The rest of the file stays plain JSON. If the file is copied to another
// machine/user, encrypted fields cannot be decrypted and are dropped (the user
// re-enters them); financial data is unaffected.
const ENC_PREFIX = 'enc1:';

function encField(v) {
  if (typeof v !== 'string' || v === '' || v.startsWith(ENC_PREFIX)) return v;
  try {
    if (!safeStorage.isEncryptionAvailable()) return v;
    return ENC_PREFIX + safeStorage.encryptString(v).toString('base64');
  } catch {
    return v; // never lose data over encryption trouble
  }
}

function decField(v) {
  if (typeof v !== 'string' || !v.startsWith(ENC_PREFIX)) return v;
  try {
    return safeStorage.decryptString(Buffer.from(v.slice(ENC_PREFIX.length), 'base64'));
  } catch {
    return undefined; // wrong machine/user profile: drop rather than feed garbage to providers
  }
}

/** Apply fn to every secret field in a parsed store. fn returning undefined removes the field. */
function mapSecretFields(store, fn) {
  const s = store && typeof store === 'object' ? store.settings : null;
  if (!s || typeof s !== 'object') return store;
  if (s.llm && typeof s.llm === 'object' && typeof s.llm.apiKey === 'string') {
    const v = fn(s.llm.apiKey);
    if (v === undefined) delete s.llm.apiKey;
    else s.llm.apiKey = v;
  }
  if (s.emailInbox && typeof s.emailInbox === 'object' && typeof s.emailInbox.password === 'string') {
    const v = fn(s.emailInbox.password);
    if (v === undefined) delete s.emailInbox.password;
    else s.emailInbox.password = v;
  }
  if (Array.isArray(s.statementPasswords)) {
    s.statementPasswords = s.statementPasswords.map(fn).filter((x) => typeof x === 'string' && x !== '');
  }
  return store;
}

// ---------- the data file ----------
// Whether the primary file on disk is known to hold a good store. Only a good primary
// is rotated into the backup copy: copying an unreadable file over the last good
// backup is how one bad write would become permanent data loss.
let primaryOk = false;

/** Read and parse one file: ok, missing, or bad (unreadable or not a JSON object). */
async function readStoreFile(file) {
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { state: 'missing' };
    return { state: 'bad', detail: String((err && err.message) || err) };
  }
  if (raw.trim() === '') return { state: 'bad', detail: 'the file is empty' };
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { state: 'bad', detail: 'the file does not hold a data store' };
    return { state: 'ok', value };
  } catch {
    return { state: 'bad', detail: 'the file is damaged or was cut short' };
  }
}

const exists = (file) => fsp.access(file).then(() => true, () => false);

async function loadStore() {
  const main = await readStoreFile(dataFile());
  if (main.state === 'ok') {
    primaryOk = true;
    return { status: 'ok', json: JSON.stringify(mapSecretFields(main.value, decField)) };
  }
  primaryOk = false;
  // The main file is missing or damaged: fall back to the copy kept from the last save.
  const bak = await readStoreFile(backupFile());
  if (bak.state === 'ok') return { status: 'ok', json: JSON.stringify(mapSecretFields(bak.value, decField)), recovered: true };
  if (main.state === 'missing' && bak.state === 'missing') return { status: 'empty' };
  return { status: 'unreadable', detail: main.detail || bak.detail };
}

// Saves are serialized: two overlapping writes would share one temp path and could
// interleave, leaving a truncated data file.
let saveQueue = Promise.resolve();
function saveStore(_event, json) {
  const run = saveQueue.then(() => writeStore(json), () => writeStore(json));
  saveQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function writeStore(json) {
  if (typeof json !== 'string') throw new Error('store:save expects a string');
  if (json.length > 64 * 1024 * 1024) throw new Error('store too large');
  let out = json;
  try {
    out = JSON.stringify(mapSecretFields(JSON.parse(json), encField));
  } catch {
    /* keep the payload untouched if it is not parseable JSON */
  }
  const file = dataFile();
  const tmp = file + '.tmp';
  await fsp.mkdir(dataDir(), { recursive: true });
  // Write beside the real file and flush to disk before swapping it in, so neither a
  // crash nor a power cut can leave the data file half written.
  const handle = await fsp.open(tmp, 'w');
  try {
    await handle.writeFile(out, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (primaryOk) {
    try { await fsp.copyFile(file, backupFile()); } catch { /* nothing to back up yet */ }
  } else if (await exists(file)) {
    // An unreadable primary is kept under another name, never discarded.
    await fsp.rename(file, path.join(dataDir(), `${DATA_NAME}.unreadable-${Date.now()}.json`)).catch(() => {});
  }
  await fsp.rename(tmp, file);
  primaryOk = true;
  return true;
}

/** Move the data file and its backup out of the way, keeping both. */
async function setAsideStore() {
  await saveQueue;
  const stamp = Date.now();
  if (await exists(dataFile())) await fsp.rename(dataFile(), path.join(dataDir(), `${DATA_NAME}.set-aside-${stamp}.json`)).catch(() => {});
  if (await exists(backupFile())) await fsp.rename(backupFile(), path.join(dataDir(), `${DATA_NAME}.set-aside-${stamp}.json.bak`)).catch(() => {});
  primaryOk = false;
  return true;
}

/** Delete every file this app wrote for the store: data, backup, temp and set-aside copies. */
async function eraseStore() {
  await saveQueue;
  let names = [];
  try { names = await fsp.readdir(dataDir()); } catch { /* nothing there */ }
  for (const name of names) {
    if (name.startsWith(`${DATA_NAME}.`)) await fsp.rm(path.join(dataDir(), name), { force: true }).catch(() => {});
  }
  primaryOk = false;
  return true;
}

// ---------- saving a file the user asked for ----------
// The page cannot write to disk, so an export goes through a Save dialog here. The
// user picks the place; the page only ever supplies a suggested name and the text.
const SAVE_MAX_BYTES = 64 * 1024 * 1024;
async function saveTextFile(event, req) {
  if (!req || typeof req !== 'object' || typeof req.text !== 'string' || typeof req.name !== 'string') return { ok: false, error: 'bad request' };
  if (req.text.length > SAVE_MAX_BYTES) return { ok: false, error: 'the file is too large to save' };
  // A suggested name only: no folders, nothing the filesystem would reject.
  const name = path.basename(req.name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120) || 'export.txt';
  const ext = path.extname(name).slice(1).toLowerCase();
  const win = BrowserWindow.fromWebContents(event.sender) || undefined;
  const options = {
    defaultPath: path.join(app.getPath('downloads'), name),
    filters: ext ? [{ name: ext.toUpperCase() + ' file', extensions: [ext] }] : [],
  };
  try {
    const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    await fsp.writeFile(picked.filePath, req.text, 'utf8');
    return { ok: true, path: picked.filePath };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

// ---------- window ----------
function sameAppOrigin(url, appUrl) {
  // URL.origin is the string "null" for custom schemes, so compare the parts instead.
  return url.protocol === appUrl.protocol && url.host === appUrl.host;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1120,
    minHeight: 700,
    backgroundColor: '#F7F5F1',
    autoHideMenuBar: true,
    title: 'Munora',
    ...(ICON_PATH ? { icon: ICON_PATH } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  const appUrl = new URL(DEV_URL || APP_ORIGIN + '/index.html');
  win.loadURL(appUrl.toString());

  // The window shows this app and nothing else. Any attempt to navigate the
  // window elsewhere is blocked (an external page here would inherit the
  // preload bridge, i.e. the user's financial data), and links open in the OS
  // browser only for plain web URLs.
  win.webContents.on('will-navigate', (e, url) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      e.preventDefault(); // unparseable: fail closed
      return;
    }
    if (sameAppOrigin(target, appUrl)) return;
    e.preventDefault();
    if (/^https?:$/.test(target.protocol)) shell.openExternal(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (/^https?:$/.test(new URL(url).protocol)) shell.openExternal(url);
    } catch { /* malformed URL: drop */ }
    return { action: 'deny' };
  });

  // Edits are saved a moment after they are made. Before the window goes, ask the
  // page to write anything still pending and wait for it, so closing straight after a
  // change cannot lose that change. The timer is only a guard against a hung page.
  let closing = false;
  win.on('close', (e) => {
    if (closing || win.webContents.isDestroyed() || win.webContents.isCrashed()) return;
    closing = true;
    e.preventDefault();
    const finish = () => {
      clearTimeout(timer);
      ipcMain.removeListener('app:close-ready', finish);
      if (!win.isDestroyed()) win.destroy();
    };
    const timer = setTimeout(finish, 2500);
    ipcMain.once('app:close-ready', finish);
    win.webContents.send('app:before-close');
  });
}

// ---------- outbound HTTP for the renderer ----------
// The renderer cannot call endpoints that send no CORS headers (AI providers the user
// configures, the market-price feed), so it asks the main process to. http(s) only,
// GET/POST only, bounded request and response sizes and a hard timeout.
const NET_METHODS = new Set(['GET', 'POST']);
const NET_TIMEOUT_MAX_MS = 300000;
const NET_MAX_BODY = 10 * 1024 * 1024;
const NET_MAX_RESPONSE = 32 * 1024 * 1024;
const NET_MAX_REDIRECTS = 3;

function validNetRequest(req) {
  if (!req || typeof req !== 'object' || typeof req.url !== 'string') return 'bad request';
  let u;
  try { u = new URL(req.url); } catch { return 'invalid URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'only http(s) endpoints are allowed';
  if (req.method !== undefined && typeof req.method !== 'string') return 'bad method';
  if (!NET_METHODS.has(netMethod(req))) return 'method not allowed';
  if (req.body !== undefined && (typeof req.body !== 'string' || req.body.length > NET_MAX_BODY)) return 'body too large';
  if (req.headers !== undefined) {
    if (req.headers === null || typeof req.headers !== 'object' || Array.isArray(req.headers)) return 'bad headers';
    const entries = Object.entries(req.headers);
    if (entries.length > 32) return 'too many headers';
    for (const [k, v] of entries) if (typeof k !== 'string' || typeof v !== 'string' || (k + v).length > 8192) return 'bad headers';
  }
  if (req.timeoutMs !== undefined && (typeof req.timeoutMs !== 'number' || !Number.isFinite(req.timeoutMs))) return 'bad timeout';
  return null;
}

const netMethod = (req) => (typeof req.method === 'string' && req.method ? req.method : req.body === undefined ? 'GET' : 'POST').toUpperCase();

/** The response body as text, or null once it passes `max` bytes. Stops reading there. */
async function readCapped(res, max) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    if (res.body) await res.body.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function netFetch(_event, req) {
  const bad = validNetRequest(req);
  if (bad) return { ok: false, status: 0, body: bad };
  try {
    const timeout = Math.min(NET_TIMEOUT_MAX_MS, Math.max(1000, req.timeoutMs === undefined ? NET_TIMEOUT_MAX_MS : req.timeoutMs));
    const signal = AbortSignal.timeout(timeout);
    let url = new URL(req.url);
    let method = netMethod(req);
    let body = req.body;
    for (let hop = 0; ; hop++) {
      const res = await fetch(url, { method, headers: req.headers || {}, body: method === 'GET' ? undefined : body, signal, redirect: 'manual' });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!location) {
        const text = await readCapped(res, NET_MAX_RESPONSE);
        if (text === null) return { ok: false, status: 0, body: 'response too large' };
        return { ok: res.ok, status: res.status, body: text };
      }
      if (res.body) await res.body.cancel().catch(() => {});
      const next = new URL(location, url);
      // Redirects are followed by hand and only within the same origin. Following one
      // to another host would re-send the request body, and any API key header, to a
      // server the user never chose.
      if (next.origin !== url.origin) return { ok: false, status: 0, body: `the server redirected to another site (${next.host}), which is not followed` };
      if (hop >= NET_MAX_REDIRECTS) return { ok: false, status: 0, body: 'too many redirects' };
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      url = next;
    }
  } catch (err) {
    return { ok: false, status: 0, body: String((err && err.message) || err) };
  }
}

// ---------- mailbox scan ----------
const MAIL_MAX_MESSAGES = 300;
const MAIL_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAIL_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

// Scan an IMAP mailbox for bank/card statement and alert emails. Direct to the
// user's mail server with an app password; nothing goes through any third party.
// Credentials are used for this one connection and never logged or echoed back.
async function scanEmail(_event, req) {
  if (!req || typeof req !== 'object') return { ok: false, error: 'bad request', messages: [] };
  const host = typeof req.host === 'string' ? req.host.trim() : '';
  const port = Number.isInteger(req.port) && req.port >= 1 && req.port <= 65535 ? req.port : 993;
  const user = typeof req.user === 'string' ? req.user : '';
  const password = typeof req.password === 'string' ? req.password : '';
  const sinceDays = Math.min(Math.max(Number(req.sinceDays) || 90, 1), 3650);
  const domains = Array.isArray(req.domains) ? req.domains.filter((d) => typeof d === 'string' && d.length <= 255).slice(0, 100) : [];
  if (!host || host.length > 255 || !/^[A-Za-z0-9.-]+$/.test(host)) return { ok: false, error: 'invalid mail server host', messages: [] };
  if (!user) return { ok: false, error: 'missing mailbox user', messages: [] };

  let client;
  try {
    const { ImapFlow } = require('imapflow');
    // TLS from the first byte unless explicitly turned off: an app password must not
    // cross the network in the clear by default.
    client = new ImapFlow({ host, port, secure: req.secure !== false, auth: { user, pass: password }, logger: false });
    // Without a listener, a connection reset after connect is an uncaught exception in
    // the main process instead of a failed scan.
    let dropped = null;
    client.on('error', (err) => { dropped = err; });
    await client.connect();
    const since = new Date(Date.now() - sinceDays * 86400000);
    const messages = [];
    let skipped = 0;
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uidSet = new Set();
      for (const d of domains) {
        try {
          const uids = await client.search({ since, from: d }, { uid: true });
          if (Array.isArray(uids)) for (const u of uids) uidSet.add(u);
        } catch { /* skip this domain */ }
      }
      const uids = [...uidSet].sort((a, b) => a - b).slice(-MAIL_MAX_MESSAGES);
      // Sizes first, so one message with a huge attachment cannot balloon the reply.
      const wanted = [];
      let total = 0;
      if (uids.length) {
        for await (const msg of client.fetch(uids, { uid: true, size: true }, { uid: true })) {
          const size = Number(msg.size) || 0;
          if (size > MAIL_MAX_MESSAGE_BYTES || total + size > MAIL_MAX_TOTAL_BYTES) skipped++;
          else {
            total += size;
            wanted.push(msg.uid);
          }
        }
      }
      if (wanted.length) {
        for await (const msg of client.fetch(wanted, { uid: true, envelope: true, source: true }, { uid: true })) {
          messages.push({
            from: (msg.envelope && msg.envelope.from && msg.envelope.from[0] && msg.envelope.from[0].address) || '',
            subject: (msg.envelope && msg.envelope.subject) || '',
            date: msg.envelope && msg.envelope.date ? new Date(msg.envelope.date).toISOString() : undefined,
            source: msg.source ? Buffer.from(msg.source).toString('base64') : '',
          });
        }
      }
    } finally {
      lock.release();
    }
    await client.logout().catch(() => {});
    if (dropped && messages.length === 0) return { ok: false, error: String(dropped.message || dropped), messages: [] };
    return { ok: true, messages, skipped };
  } catch (err) {
    try { if (client) await client.logout(); } catch { /* ignore */ }
    return { ok: false, error: String((err && err.message) || err), messages: [] };
  }
}

// Windows groups taskbar buttons and picks the icon by this id.
if (process.platform === 'win32') app.setAppUserModelId('com.munora.app');

app.whenReady().then(() => {
  if (!gotLock) return;

  // Serve the built app from dist/ over app:// with a path-traversal guard.
  if (!DEV_URL) {
    protocol.handle(APP_SCHEME, (req) => {
      let url;
      let pathname;
      try {
        url = new URL(req.url);
        pathname = decodeURIComponent(url.pathname);
      } catch { return new Response('bad request', { status: 400 }); }
      if (url.host !== APP_HOST) return new Response('not found', { status: 404 });
      if (pathname === '/' || pathname === '') pathname = '/index.html';
      const file = path.normalize(path.join(DIST_DIR, pathname));
      if (file !== DIST_DIR && !file.startsWith(DIST_DIR + path.sep)) return new Response('forbidden', { status: 403 });
      return net.fetch(pathToFileURL(file).toString()).catch(() => new Response('not found', { status: 404 }));
    });
  }

  // This app never needs camera, microphone, location, notifications or any
  // other Chromium permission. Deny everything, both the async request path and
  // the synchronous check path.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  // Nothing in this app embeds a <webview>; refuse any attempt to create one.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });

  ipcMain.handle('store:load', loadStore);
  ipcMain.handle('store:save', saveStore);
  ipcMain.handle('store:setAside', setAsideStore);
  ipcMain.handle('store:erase', eraseStore);
  ipcMain.handle('data:openFolder', async () => {
    await fsp.mkdir(dataDir(), { recursive: true });
    shell.openPath(dataDir());
    return true;
  });
  ipcMain.handle('net:fetch', netFetch);
  ipcMain.handle('file:saveText', saveTextFile);
  ipcMain.handle('app:secretsProtected', () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } });
  ipcMain.handle('email:scan', scanEmail);

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Do not let the process exit while a save is still being written.
let draining = false;
app.on('will-quit', (e) => {
  if (draining) return;
  draining = true;
  e.preventDefault();
  saveQueue.finally(() => app.quit());
});
