# Munora

Local-first household finance app for Windows (Electron) and Android (Capacitor),
built with React and TypeScript. All data lives in one JSON file on your device.

Docs: [Overview](../README.md) · [Releasing](../RELEASING.md) · [Android](../MOBILE.md)

## Run (development)

```bash
npm install
npm run dev        # Vite + Electron window with hot reload
```

Other commands:

| Command | What it does |
|---|---|
| `npm run dev:web` | Browser-only mode at http://localhost:5173 (data in localStorage) |
| `npm run typecheck` | TypeScript check over `src`, `tests` and the TypeScript in `scripts` |
| `npm test` | Unit tests on Node's test runner, once per time zone (UTC, Asia/Kolkata, America/Los_Angeles). `npm test -- holdings` runs the files whose name contains "holdings" |
| `npm run check:feeds` | One real request to every market-data feed through the app's own parsers. Needs a connection. `npm run check:feeds -- instalments` runs the checks whose name contains "instalments" |
| `npm run check:feeds:desktop` | Builds, then runs the same feed checks inside the desktop app, over its own request bridge |
| `npm run build` | Production renderer bundle → `dist/` |
| `npm run start` | Electron against the built `dist/` (no dev server) |
| `npm run smoke:electron` | Builds, then boots the real main process in a throwaway data folder and checks the sandbox, the content security policy, secret encryption, the data file, the request proxy, the app's own file server and that the window cannot be taken elsewhere |
| `npm run journey` | Builds, then uses the desktop app from empty data folders: a start with own data that must open Quick setup, an erase through Settings that must leave nothing behind, then the demo household, every page, an account and a recurring investment entered on Quick setup, a transaction, a close inside the save delay, a second start, and a second copy that must step aside |
| `npm run screenshots` | Builds, then redraws `docs/screenshots` from the demo household |
| `npm run dist` | Build + package NSIS Windows installer → `release/` |

First launch offers **demo data** (a realistic sample household: 2 earners,
2 properties, ~21 months of history) or your own data, which opens on Quick setup.

## Where your data lives

- Installed desktop app: `%APPDATA%/Munora/munora-data.json` (+ `.bak`, the last
  good copy, kept on every save). Settings → Your data → "Open data folder".
- A development run (`npm run dev`, `npm run start`) uses `%APPDATA%/Munora-dev`
  instead, so it can never touch the installed app's data. Set `MUNORA_USER_DATA`
  to point a run at any other folder.
- Backup = Settings → Your data → "Download all my data". API keys and passwords
  are left out unless you ask for them.
- Settings → Your data → "Erase all data" removes the data file, its backup, any
  copy set aside after a failed read, and everything cached from the market-data
  feeds, then returns to the welcome screen. Backup files you downloaded yourself
  are yours and are not touched.
- On Android the same file lives in the app's private storage. A save writes the
  new file beside the old one before swapping them, keeps the previous save as the
  backup, never copies a damaged file over that backup, and finishes a save that
  was cut off the next time the app starts.

## Features

- **Quick setup**: one page to enter where you stand today (bank accounts and
  cash, cards, loans, investment and retirement accounts, property) as a name and
  a figure each, with no history needed, plus how you invest on a schedule.
- **Transactions**, search, filter chips (needs review / uncategorized / split
  / hidden), type/account/category/tag filters, add/edit drawer with splits,
  bulk categorize/review/hide/delete, CSV import with column mapping, dedupe
  and merchant-category learning.
- **Cash flow**, Sankey (income sources → hub → savings + expense groups) or
  expandable Profit & Loss table with % of income; income/expense rankings by
  category, group, or merchant; click anything to see its transactions.
- **Spending**, stat cards, donut + ranked breakdown (groups/categories/
  merchants), monthly/cumulative trend, click-to-chart categories, click a
  month for its transactions.
- **Net worth**, assets/liabilities stat cards, net-worth-over-time area chart
  (or by-type lines), expandable asset/liability groups.
- **Accounts**, grouped by type, hidden toggle, add/edit drawer; valued
  accounts (investments/retirement/real estate/loans) track month-end balances.
- **Loans**, rate, detected monthly payment, paid-off %, balance history chart.
- **Investments**: holdings in any investment or retirement account (shares and
  ETFs, crypto, metals by weight and purity, Indian mutual funds, cash), priced
  from live feeds (Yahoo Finance, CoinGecko, gold-api.com, AMFI). The account's
  balance follows its holdings, so net worth follows the market. An editable
  markets strip, price history with a what-if calculator, and a currency
  converter with rate history (ECB reference rates via Frankfurter).
- **Recurring investments** (SIPs, auto-invest orders, payroll contributions):
  an amount, a frequency from weekly to yearly, an optional yearly step-up, an end
  date and pauses. Instalments that have come due are priced at that day's close
  from the same feeds and added to the holding when the app refreshes prices; a
  fixed contribution (no market price) adds its amount to the account. A plan
  can start today or be backdated, in which case the holding is worked out from
  the price history.
- **Properties**, per-property page: cash flow, income vs expenses, equity,
  biggest expenses, transactions.
- **Mutual Funds** (INVESTING): live AMFI/mfapi.in data: search all ~40k
  schemes, fund detail with NAV chart + 1M/6M/1Y/3Y/5Y returns, watchlist
  comparison, per-category top-performer screens, new-listing discovery. Data
  screens only, not investment advice.
- **Import statement** (DATA): drop a PDF, CSV or image bank/mutual-fund
  statement. Text via pdfjs, scanned pages via Tesseract OCR, a bank-format
  detector, then retrieval categorization (your rules, your history, a built-in
  merchant list) with an optional local Ollama / OpenAI-compatible model for the
  uncertain rows. Review, then commit; confirmed categories become rules.
- **Profiles & household**: each account has an owner; a sidebar switcher scopes
  every page to one person or the combined household. Net worth shows a
  per-person breakdown with a combined total.
- **Planning / FIRE**: goals funded by accounts and funds, FIRE number, savings
  rate, progress, years to independence, and a projected-net-worth chart.
- **Multi-currency** with live FX conversion, **regional terminology** (US / IN /
  UK), region-specific **investment vehicles**, and a **dark mode** (light / dark
  / system).

## How it fits together

- `src/lib/` holds the logic, with no React in it: `selectors.ts` (every figure
  on screen, memoized per store), `holdings.ts` and `quotes.ts` (positions and
  live prices), `recurring.ts` and `recurringSync.ts` (schedules, instalments and
  the price history that settles them), `position.ts` (as-is entry for Quick
  setup), `net.ts` (the one network transport), `migrate.ts` (schema upgrades and
  repair on load), `storage.ts` (Electron, Capacitor and browser adapters behind
  one interface).
- Only `imapflow` is a runtime dependency: the main process loads it to read a
  mailbox. Everything the page uses is bundled by Vite and sits in
  `devDependencies`, which keeps it out of the installer.
- `electron/main.cjs` owns the data file, encrypts secrets with the OS keychain,
  and proxies outbound requests for feeds that send no CORS headers. The page
  runs sandboxed and reaches it only through `electron/preload.cjs`.
- `tests/` covers the library code. The tests need no browser and no network.

## Notes

- If Electron says "failed to install correctly", run
  `node node_modules/electron/install.js` (or extract the cached zip from
  `%LOCALAPPDATA%/electron/Cache` into `node_modules/electron/dist` and write
  `path.txt` containing `electron.exe`).
- Vite is pinned to `127.0.0.1:5173` so the Electron dev launcher's `wait-on`
  works on machines where `localhost` resolves to IPv6 only.
