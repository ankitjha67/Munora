// The desktop half of `npm run journey` (scripts/journey.mjs starts it and explains it).
// It loads the real main process against the built dist/ and uses the app the way a
// person does: by clicking and typing in the page. Which part it plays comes from
// MUNORA_JOURNEY_STAGE:
//
//   own       a new data folder: "Start with my own data" must open Quick setup, and
//             the front door must lead there until something has been entered
//   erase     that folder again: "Erase all data" in Settings must leave nothing of
//             the app behind, in the folder or in the page's own storage
//   first     a new data folder: start on the demo household, open every screen, enter
//             an account and a recurring investment on Quick setup, add a transaction,
//             then close the window before the save delay has passed
//   second    the same folder again: the transaction must be there, and a second copy
//             of the app started beside this one must step aside
//   intruder  that second copy
//
// Every line it prints starts with JOURNEY. A line with FAIL fails the run.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const STAGE = process.env.MUNORA_JOURNEY_STAGE;
const DATA_DIR = process.env.MUNORA_USER_DATA;
if (!DATA_DIR || !['own', 'erase', 'first', 'second', 'intruder'].includes(STAGE || '')) {
  console.error('JOURNEY FAIL start this through `npm run journey`');
  process.exit(1);
}

const { app, BrowserWindow } = require('electron');

require('../electron/main.cjs'); // registers schemes, IPC and creates the window

const DATA_FILE = path.join(DATA_DIR, 'munora-data.json');
const MERCHANT = 'Journey Check Cafe';
const AMOUNT = '12.34';
const ACCOUNT = 'Journey Check Savings';
const BALANCE = '4321.5';
const CONTRIBUTION = 'Journey Check Deposit';
const OWN_ACCOUNT = 'Journey Check Current';
const STAGE_TIMEOUT_MS = 120000;

const say = (line) => {
  try { console.log('JOURNEY ' + line); } catch { /* nobody is reading */ }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An error nobody caught makes Electron put up a dialog and wait for a click.
process.on('uncaughtException', (err) => {
  say('FAIL the check itself threw: ' + (err && err.stack ? err.stack : String(err)));
  app.exit(1);
});
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => app.exit(1));

if (STAGE === 'intruder') {
  // main.cjs has already found the data folder taken and asked to quit. Nothing to do
  // but leave; still being here after a while means this copy did not step aside.
  setTimeout(() => {
    say(`FAIL the second copy was still running after 15 s with ${BrowserWindow.getAllWindows().length} window(s)`);
    app.exit(3);
  }, 15000);
} else {
  const hang = setTimeout(() => {
    say(`FAIL stage ${STAGE} did not finish in ${STAGE_TIMEOUT_MS / 1000} s`);
    app.exit(1);
  }, STAGE_TIMEOUT_MS);

  app.whenReady().then(async () => {
    const problems = [];
    const check = (ok, what) => {
      say(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
      if (!ok) problems.push(what);
    };

    try {
      if (app.getPath('userData') !== DATA_DIR) {
        say(`FAIL not using the throwaway data folder (using ${app.getPath('userData')})`);
        return app.exit(1);
      }
      const [win] = BrowserWindow.getAllWindows();
      if (!win) {
        say('FAIL no window was created');
        return app.exit(1);
      }

      // What the page logs, kept with the screen it was logged on.
      let where = 'start';
      const logged = [];
      win.webContents.on('console-message', (details, oldLevel, oldMessage) => {
        const level = typeof details.level === 'string' ? details.level : ['debug', 'info', 'warning', 'error'][oldLevel] || 'info';
        const message = String(details.message ?? oldMessage ?? '');
        logged.push({ where, level, message });
      });
      win.webContents.on('did-fail-load', (_e, code, desc, url) => {
        say(`FAIL did-fail-load ${code} ${desc} ${url}`);
        app.exit(1);
      });
      win.webContents.on('render-process-gone', (_e, d) => {
        say('FAIL the page process went away: ' + d.reason);
        app.exit(1);
      });
      if (win.webContents.isLoading()) await new Promise((res) => win.webContents.once('did-finish-load', res));

      // Runs in the page. `tools` gives each snippet the same few helpers; nothing is
      // left behind in the page between calls.
      const tools = `
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const label = (b) => (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        const button = (text, root) => [...(root || document).querySelectorAll('button')].find((b) => label(b) === text);
        const type = (el, text) => {
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, text);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const choose = (el, value) => {
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const fieldIn = (root, text) => {
          const l = [...root.querySelectorAll('label')].find((x) => x.innerText.trim().startsWith(text));
          return l && l.htmlFor ? document.getElementById(l.htmlFor) : null;
        };
        const bodyText = () => (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
      `;
      const inPage = (body) => win.webContents.executeJavaScript(`(async () => { ${tools} ${body} })()`, true);
      const until = async (body, ms = 15000) => {
        const end = Date.now() + ms;
        for (;;) {
          const got = await inPage(body);
          if (got || Date.now() > end) return got;
          await sleep(200);
        }
      };
      const onDisk = () => {
        try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return null; }
      };

      // What counts against the app in the page's own log: a rule of the content
      // security policy being hit, or an error nothing caught. A feed that did not
      // answer is the network's business and is only noted.
      const POLICY = /Content Security Policy|Refused to (load|connect|execute|apply|frame|create|run)/i;
      const UNCAUGHT = /Uncaught|Unhandled|The above error occurred|Minified React error|outside provider/i;
      const reportLog = () => {
        const policy = logged.filter((m) => POLICY.test(m.message));
        const uncaught = logged.filter((m) => !POLICY.test(m.message) && m.level === 'error' && UNCAUGHT.test(m.message));
        const short = (m) => `[${m.where}] ${m.message.replace(/\s+/g, ' ').slice(0, 220)}`;
        check(policy.length === 0, policy.length ? `nothing the app does is stopped by its content security policy: ${policy.map(short).join(' | ')}` : 'nothing the app does is stopped by its content security policy');
        check(uncaught.length === 0, uncaught.length ? `no error goes uncaught: ${uncaught.map(short).join(' | ')}` : 'no error goes uncaught');
        const other = logged.filter((m) => m.level === 'error' && !POLICY.test(m.message) && !UNCAUGHT.test(m.message));
        for (const m of other.slice(0, 8)) say('note ' + short(m));
      };

      const mounted = await until(`return !!document.getElementById('root') && document.getElementById('root').children.length > 0 && bodyText().length > 0;`);
      check(!!mounted, 'the app draws its first screen');

      if (STAGE === 'own') {
        // ---- start with nothing, through the welcome screen ----
        const welcome = await until(`return !!button('Start with my own data');`);
        check(!!welcome, `a new data folder opens on the welcome screen${welcome ? '' : ` (showing: "${(await inPage(`return bodyText().slice(0, 120);`))}")`}`);
        if (!welcome) throw new Error('cannot go on without the welcome screen');
        await inPage(`button('Start with my own data').click(); return true;`);
        where = '/setup';
        const landed = await until(`return location.hash === '#/setup' && document.querySelectorAll('form.quick-add').length >= 5;`, 8000);
        check(!!landed, `starting with own data opens Quick setup${landed ? '' : ` (it opened ${await inPage(`return location.hash;`)})`}`);
        // A redirect that arrives late would move the page now.
        await sleep(800);
        const stayed = await inPage(`return location.hash;`);
        check(stayed === '#/setup', `and the page stays there (${stayed})`);

        const hashAfter = async (hash) => {
          await inPage(`location.hash = ${JSON.stringify(hash)}; return true;`);
          await sleep(700);
          return inPage(`return location.hash;`);
        };
        const door = await hashAfter('#/');
        check(door === '#/setup', `while nothing has been entered the front door leads to Quick setup (${door})`);
        const elsewhere = await hashAfter('#/transactions');
        check(elsewhere === '#/transactions', `every other page can still be opened (${elsewhere})`);

        // ---- one account, and the front door is the transactions list again ----
        await hashAfter('#/setup');
        const entered = await inPage(`
          const form = document.querySelector('form.quick-add');
          const name = form && fieldIn(form, 'Name');
          const balance = form && fieldIn(form, 'Balance today');
          if (!name || !balance) return { ok: false, why: 'the first form has no name or balance field' };
          type(name, ${JSON.stringify(OWN_ACCOUNT)});
          type(balance, '250');
          await sleep(200);
          const add = button('Add', form);
          if (!add || add.disabled) return { ok: false, why: 'the Add button is missing or disabled' };
          add.click();
          await sleep(500);
          return { ok: bodyText().includes(${JSON.stringify(OWN_ACCOUNT)}), why: 'the new account is not listed' };
        `);
        check(entered.ok, `an account can be typed into the empty app${entered.ok ? '' : ` (${entered.why})`}`);
        const after = await hashAfter('#/');
        check(after === '#/transactions', `once there is an account the front door is the transactions list (${after})`);

        // The edit is written a moment later; wait for it so the file can be read afterwards.
        let written = false;
        for (let i = 0; i < 40 && !written; i++) {
          const file = onDisk();
          written = !!file && Array.isArray(file.accounts) && file.accounts.some((a) => a.name === OWN_ACCOUNT);
          if (!written) await sleep(150);
        }
        check(written, 'the account is written to the data file');

        reportLog();
        clearTimeout(hang);
        say(problems.length ? `stage own failed ${problems.length}` : 'stage own done');
        return app.exit(problems.length ? 1 : 0);
      }

      if (STAGE === 'erase') {
        // ---- the folder the own-data start left: erase everything, through Settings ----
        const dataFiles = () => fs.readdirSync(DATA_DIR).filter((n) => n.startsWith('munora-data.'));
        const pageKeys = () => inPage(`return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).sort();`);
        where = '/settings';
        await inPage(`location.hash = '#/settings'; return true;`);
        const offered = await until(`return !!button('Erase all data');`, 10000);
        check(!!offered, `Settings offers to erase everything${offered ? '' : ` (showing: "${(await inPage(`return bodyText().slice(0, 120);`))}")`}`);
        if (!offered) throw new Error('cannot go on without the erase button');
        check(dataFiles().includes('munora-data.json'), 'before erasing, the folder holds the data file');

        // What the app keeps beside the data says which funds, tickers and currencies
        // were looked at. One key that is not the app's must be left alone.
        await inPage(`
          for (const key of ['munora-market-watch-v1', 'munora-mf-watch-sum-v1', 'munora-mf-explore-armed', 'munora-fx-history-v1', 'munora-macro-v2']) localStorage.setItem(key, '{"journey":"check"}');
          localStorage.setItem('journey-not-the-apps', 'kept');
          window.confirm = () => true; // the "are you sure" box cannot be answered from here
          button('Erase all data').click();
          return true;
        `);
        where = 'welcome';
        const welcome = await until(`return !!button('Start with my own data');`, 10000);
        check(!!welcome, `after erasing, the app is back on the welcome screen${welcome ? '' : ` (showing: "${(await inPage(`return bodyText().slice(0, 120);`))}")`}`);
        const left = dataFiles();
        check(left.length === 0, `no data file is left in the folder${left.length ? ` (${left.join(', ')})` : ''}`);
        const keys = await pageKeys();
        check(keys.length === 1 && keys[0] === 'journey-not-the-apps', `nothing of the app is left in the page's own storage, and what is not the app's is still there (${keys.join(', ') || 'empty'})`);

        // Nothing may be written again by something that was still running: wait past
        // the save delay and look once more.
        await sleep(1500);
        const later = dataFiles();
        const keysLater = (await pageKeys()).filter((k) => k.startsWith('munora-'));
        check(later.length === 0 && keysLater.length === 0, `and nothing comes back afterwards${later.length || keysLater.length ? ` (${[...later, ...keysLater].join(', ')})` : ''}`);

        reportLog();
        clearTimeout(hang);
        say(problems.length ? `stage erase failed ${problems.length}` : 'stage erase done');
        return app.exit(problems.length ? 1 : 0);
      }

      if (STAGE === 'first') {
        // ---- start on the demo household, through the welcome screen ----
        // The first thing drawn is a short "loading" screen while the data folder is read.
        const welcome = await until(`return !!button('Explore with demo data');`);
        check(!!welcome, `a new data folder opens on the welcome screen${welcome ? '' : ` (showing: "${(await inPage(`return bodyText().slice(0, 120);`))}")`}`);
        if (!welcome) throw new Error('cannot go on without the welcome screen');
        await inPage(`button('Explore with demo data').click(); return true;`);
        const started = await until(`return location.hash.startsWith('#/transactions') && !!button('Add transaction');`);
        check(!!started, 'choosing the demo opens the transactions list');

        // ---- every screen ----
        const ROUTES = ['/transactions', '/cashflow', '/spending', '/networth', '/accounts', '/household', '/loans', '/investments', '/funds', '/planning', '/assistant', '/setup', '/import', '/property/prp_linden', '/property/prp_maple', '/settings'];
        for (const route of ROUTES) {
          where = route;
          await inPage(`location.hash = ${JSON.stringify('#' + route)}; return true;`);
          await sleep(900);
          const seen = await inPage(`
            const text = bodyText();
            const h1 = document.querySelector('h1');
            return {
              hash: location.hash,
              heading: h1 ? h1.innerText.trim() : '',
              crashed: /This page ran into a problem|Something went wrong/.test(text),
              detail: (document.querySelector('.recovery-detail') || {}).innerText || '',
              length: text.length,
            };
          `);
          const good = seen.hash === '#' + route && !seen.crashed && seen.heading !== '' && seen.length > 200;
          check(good, `${route} opens${good ? ` ("${seen.heading}")` : `: ${JSON.stringify(seen)}`}`);
        }
        where = 'after the tour';

        const demo = onDisk();
        check(!!demo && Array.isArray(demo.accounts) && demo.accounts.length > 0 && Array.isArray(demo.transactions) && demo.transactions.length > 0, `the demo household was saved by the app itself (${demo ? `${demo.accounts.length} accounts, ${demo.transactions.length} transactions` : 'no readable file'})`);
        const before = demo ? demo.transactions.length : 0;

        // ---- enter an account as it stands today, and how it is added to ----
        where = '/setup';
        await inPage(`location.hash = '#/setup'; return true;`);
        const forms = await until(`return document.querySelectorAll('form.quick-add').length >= 5;`);
        check(!!forms, 'Quick setup shows its add forms');
        const entered = await inPage(`
          const form = document.querySelector('form.quick-add');
          const name = fieldIn(form, 'Name');
          const balance = fieldIn(form, 'Balance today');
          if (!name || !balance) return { ok: false, why: 'the first form has no name or balance field' };
          const had = (document.querySelector('.stat-grid') || {}).innerText || '';
          type(name, ${JSON.stringify(ACCOUNT)});
          type(balance, ${JSON.stringify(BALANCE)});
          await sleep(200);
          const add = button('Add', form);
          if (!add || add.disabled) return { ok: false, why: 'the Add button is missing or disabled' };
          add.click();
          await sleep(500);
          const text = bodyText();
          const now = (document.querySelector('.stat-grid') || {}).innerText || '';
          return { ok: text.includes(${JSON.stringify(ACCOUNT)}) && text.includes('$4,321.50'), why: 'the new account is not listed with its balance', cleared: name.value === '' && balance.value === '', moved: had !== '' && had !== now };
        `);
        check(entered.ok, `an account typed on Quick setup is listed with its balance${entered.ok ? '' : ` (${entered.why})`}`);
        check(!!entered.cleared, 'the form is empty again for the next one');
        check(!!entered.moved, 'the totals at the top of the page take the new account in');

        const opened = await inPage(`
          const b = [...document.querySelectorAll('button')].find((x) => label(x) === 'Add recurring investment');
          if (!b) return false;
          b.click();
          return true;
        `);
        const editor = opened && (await until(`return !!document.querySelector('.drawer #rec-what');`, 5000));
        check(!!editor, 'the recurring-investment form opens from Quick setup');
        if (editor) {
          const planned = await inPage(`
            const drawer = document.querySelector('.drawer');
            choose(document.getElementById('rec-what'), 'k:cash');
            await sleep(200);
            const name = document.getElementById('rec-name');
            if (!name) return { ok: false, why: 'no name field for a fixed contribution' };
            type(name, ${JSON.stringify(CONTRIBUTION)});
            type(document.getElementById('rec-amount'), '150');
            choose(document.getElementById('rec-frequency'), 'fortnightly');
            await sleep(250);
            const save = button('Add recurring investment', drawer);
            if (!save || save.disabled) return { ok: false, why: 'the save button is missing or disabled' };
            save.click();
            await sleep(600);
            return { ok: !document.querySelector('.drawer') && bodyText().includes(${JSON.stringify(CONTRIBUTION)}), why: 'the form did not close, or the plan is not listed' };
          `);
          check(planned.ok, `a contribution every two weeks is saved and listed${planned.ok ? '' : ` (${planned.why})`}`);
        }

        // ---- add a transaction by hand ----
        where = '/transactions';
        await inPage(`location.hash = '#/transactions'; return true;`);
        const canAdd = await until(`return !!button('Add transaction');`);
        if (!canAdd) throw new Error('the transactions screen has no Add transaction button');
        await inPage(`button('Add transaction').click(); return true;`);
        const open = await until(`return !!document.querySelector('.drawer #tx-amount');`, 5000);
        check(!!open, 'the add-transaction form opens');
        const clicked = await inPage(`
          type(document.getElementById('tx-amount'), ${JSON.stringify(AMOUNT)});
          type(document.getElementById('tx-merchant'), ${JSON.stringify(MERCHANT)});
          await sleep(250);
          const save = button('Add transaction', document.querySelector('.drawer'));
          if (!save || save.disabled) return { ok: false, why: save ? 'the save button is disabled: ' + ((document.querySelector('.drawer [role=alert]') || {}).innerText || '') : 'no save button' };
          save.click();
          return { ok: true };
        `);
        check(clicked.ok, `the form takes an amount and a name and saves${clicked.ok ? '' : ` (${clicked.why})`}`);

        // The edit is written a moment later, not at once. Closing now, inside that
        // moment, is the case that used to lose the edit.
        const early = onDisk();
        const alreadyWritten = !!early && early.transactions.some((t) => t.merchant === MERCHANT);
        if (alreadyWritten) say('note the edit was on disk before the window closed, so this run did not exercise the save-on-close path');
        else say('ok   the edit is not on disk yet when the window is told to close');

        reportLog();
        say(`expect ${before + 1}`);
        say(problems.length ? `stage first failed ${problems.length}` : 'stage first closing');
        clearTimeout(hang);
        // No app.exit here: the window is closed the way a person closes it, and the
        // app must write what is pending and leave by itself.
        const stuck = setTimeout(() => {
          say('FAIL the app did not quit within 20 s of its window being closed');
          app.exit(1);
        }, 20000);
        app.on('quit', () => clearTimeout(stuck));
        win.close();
        return;
      }

      // ---- stage second: the same data folder, opened again ----
      const list = await until(`return location.hash.startsWith('#/transactions') && !!button('Add transaction');`);
      check(!!list, 'the second start goes straight to the app, not the welcome screen');
      const shown = await until(`return bodyText().includes(${JSON.stringify(MERCHANT)});`, 8000);
      check(!!shown, `the transaction added before closing is in the list ("${MERCHANT}")`);
      const row = await inPage(`
        const cell = [...document.querySelectorAll('.txrow')].find((r) => r.innerText.includes(${JSON.stringify(MERCHANT)}));
        return cell ? cell.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160) : '';
      `);
      check(row.includes(AMOUNT), `it carries the amount typed (${row || 'row not found'})`);

      // ---- a second copy of the app on the same data ----
      await sleep(1200); // let any save from start-up finish, so the file is quiet
      const stamp = () => {
        try { return fs.statSync(DATA_FILE).mtimeMs; } catch { return 0; }
      };
      const quiet = stamp();
      let noticed = false;
      app.on('second-instance', () => { noticed = true; });
      const env = { ...process.env, MUNORA_JOURNEY_STAGE: 'intruder' };
      const started = Date.now();
      const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, [__filename], { env, stdio: 'ignore' });
        child.on('exit', (c) => resolve(c));
        child.on('error', () => resolve(-1));
      });
      const took = Date.now() - started;
      check(code === 0, `a second copy started on the same data leaves by itself (exit ${code} after ${took} ms)`);
      for (let i = 0; i < 20 && !noticed; i++) await sleep(100);
      check(noticed, 'the copy already running is told, so it can come to the front');
      check(BrowserWindow.getAllWindows().length === 1, 'there is still exactly one window');
      check(stamp() === quiet, 'the second copy wrote nothing to the data file');

      reportLog();
      clearTimeout(hang);
      say(problems.length ? `stage second failed ${problems.length}` : 'stage second done');
      app.exit(problems.length ? 1 : 0);
    } catch (err) {
      say('FAIL the check threw: ' + ((err && err.stack) || err));
      app.exit(1);
    }
  });
}
