<div align="center">

<img src="docs/icon.png" width="120" height="120" alt="Munora app icon" />

# Munora

**Your whole household, one clear number.**

A local-first personal-finance app for Windows, macOS, Android and iOS. Your accounts,
transactions, investments, loans and property in one place, and every figure stays on
your own device. No account to create, no server that holds your data.

</div>

![Cash flow with a Sankey view of where the money goes](docs/screenshots/cashflow.png)

> Not affiliated with any commercial finance product. Nothing here is financial advice.

---

## Contents

- [Install](#install) · [Upgrades keep your data](#upgrades-keep-your-data)
- [A closer look](#a-closer-look)
- [Features in detail](#features-in-detail)
- [Privacy &amp; security](#privacy--security)
- [Build from source](#build-from-source)
- [Docs](#docs)

---

## Install

Grab the latest build from the [**Releases**](../../releases) page:

| Platform | File | Notes |
| --- | --- | --- |
| **Windows** | `Munora Setup <version>.exe` | Download and run the installer. |
| **macOS** | `Munora-<version>.dmg` | Open the disk image and drag to Applications. |
| **Android** | `Munora-<version>.apk` | Allow installs from your browser, then open the file. |
| **iOS** | `Munora-<version>.ipa` | Install via AltStore, Sideloadly or TestFlight. |

Inside the app, **Settings → Updates** checks this repository for newer releases and links
you straight to the download. It only ever asks GitHub for the latest release number;
none of your financial data leaves the device, and the check is off until you enable it.

### Upgrades keep your data

Your data lives in your operating system's user profile, **not** inside the installed
program, so installing a new version over an old one keeps every account, transaction and
setting. To move to another machine, use **Settings → Your data → Download all my data**
and restore the file on the other device. The same file also moves data between desktop
and mobile. Details in [RELEASING.md](RELEASING.md).

---

## A closer look

|  |  |
| --- | --- |
| **Transactions**: search, group and filter, with inline categories and tags. | **Spending**: where it goes, by category and merchant. |
| ![Transactions](docs/screenshots/transactions.png) | ![Spending](docs/screenshots/spending.png) |
| **Net worth**: assets and liabilities over time. | **Accounts**: everything you hold, in its own currency. |
| ![Net worth](docs/screenshots/networth.png) | ![Accounts](docs/screenshots/accounts.png) |
| **Household**: each person's accounts, rolled up together. | **Planning**: goals, macro backdrop, and a FIRE projection. |
| ![Household](docs/screenshots/household.png) | ![Planning](docs/screenshots/planning.png) |
| **Property**: appreciation, yield and equity as an investment. | **Mutual funds**: explore, track and check overlap. |
| ![Property](docs/screenshots/property.png) | ![Mutual funds](docs/screenshots/funds.png) |
| **Import**: statements from files or email, on-device. | **Settings**: one place for currency, people, AI and data. |
| ![Import statement](docs/screenshots/import.png) | ![Settings](docs/screenshots/settings.png) |

**Quick setup** takes where you stand today, one line per account, card, loan,
investment and property, and totals it as you type. No statements needed:

![Quick setup](docs/screenshots/setup.png)

**Investments** prices what you hold from live market data and keeps your recurring
investments up to date, with a markets strip, price history and a currency converter:

![Investments](docs/screenshots/investments.png)

The built-in **Assistant** answers questions about your own numbers using an AI model you
bring and store locally:

![Assistant](docs/screenshots/assistant.png)

---

## Features in detail

### Starting out

- **Quick setup** is one page for where you stand today: bank accounts and cash, cards,
  loans, investment and retirement accounts, and property, each entered as a name and
  today's figure. No statements and no history are needed, and the page totals what you
  have, what you owe and your net worth as you go. Anything you import later for earlier
  dates leaves those figures as they are.
- Or explore first with a built-in demo household, and switch to your own data when
  you are ready.

### Everyday money

- **Transactions** with full-text search, group-by (date, category, merchant, account,
  tag, owner, review status), amount and type filters, split transactions, tags, and
  bulk edits. The "Needs review" and "Uncategorized" queues list every date, so they
  always match the counts in the sidebar, and anything dated in the future by mistake
  has a list of its own.
- **Cash flow** as an interactive Sankey (income sources flow into a hub and back out to
  spending groups) plus a profit-and-loss view. Every node shows its amount and share,
  and clicking one lists the transactions behind it with a total in your base currency.
- **Spending** broken down by category and merchant with trends over any date range.
  Click a month to see what was spent in it.
- **Net worth** over time, with assets and liabilities grouped by type, and a per-person
  breakdown.
- **Accounts and loans** for every vehicle: checking, savings, cash, cards, brokerage,
  retirement, real estate and loans. Loans track rate, EMI/payment, original principal
  and payoff progress. Edit or remove anything in place.

### Households and people

- Multiple people, each owning their own accounts with their own details.
- A **Household** view that rolls everyone up into one net worth, with each person's share
  and expandable account lists, plus combined investments and loans attributed by owner.

### Bringing data in

- **Statement import** from PDF, CSV, or image. Scanned PDFs are read with **on-device
  OCR**, with no cloud involved. Password-protected statement PDFs are supported.
- **Import from email**, the way CRED reads card statements: drop an `.eml`, paste an
  email, or connect an inbox over IMAP (desktop). Bank and card senders are recognised,
  and password-protected attachments are opened with saved passwords.
- **Always-on de-duplication** that is fuzzy across dates, so re-importing an overlapping
  period, or a statement a family member already added, never doubles anything up.
- Optional **AI categorization** fills only the rows the built-in engine is unsure about,
  using a model you configure.

### Investing, with live prices

- **Holdings** in any investment or retirement account: shares and ETFs on exchanges
  around the world, crypto, gold and other metals by weight and purity, Indian mutual
  funds, and cash. Search by name, enter how much you hold and what you paid, and the
  app prices it from live market data, shows the day's move and your gain, and keeps the
  account balance (and so your net worth) in step with the market. A holding no feed
  covers can be priced by hand.
- **Recurring investments** (SIPs, auto-invest orders, payroll and provident-fund
  contributions): record what you put in and how often, from weekly to yearly, with an
  optional yearly step-up, an end date and pauses. An instalment into a share, fund,
  coin or metal is priced at that day's closing price from the live feed and added to
  the holding by itself, so units, cost and value stay current without retyping. A
  fixed contribution adds its amount to the account. Start a plan from today, or give
  the date it began and choose: the app builds the holding from the price history, or
  leaves a holding you entered yourself as it is. Every instalment is listed with its
  price and units, and one that never went through can be removed.
- A **markets strip** you can edit: indices, metals and coins with live prices, set up
  for your region to begin with.
- **Price history** for anything on the page over one month to five years, with the
  high, low and change for the period and a what-if calculator: what a one-off or a
  monthly investment over that period would be worth today, with its annualised return.
- A **currency converter** on live rates, with up to five years of daily history for
  thirty major currencies from European Central Bank reference rates.
- **Mutual-fund explorer** over live AMFI data: search every scheme, see NAV history and
  trailing returns, keep a watchlist, and screen top performers by category.
- **Fund-overlap checker**: pick funds and see, as a matrix and ranked pairs, how much
  they likely hold in common, with an optional AI read and grounded alternatives.
- **Insurance as an investment** vehicle (ULIP, endowment, whole/universal life,
  annuities and more) alongside conventional accounts.

### Planning

- **Goals** funded by any mix of accounts and specific funds, with live progress, the
  monthly contribution actually required, an inflation-adjusted target option, and a
  projection chart with an honest on-pace / off-pace verdict. A goal can take its
  monthly saving from the recurring investments going into its accounts.
- A **FIRE** projection in real terms, showing the nominal return it implies at current
  inflation.
- A **macro backdrop**: inflation, GDP growth and interest rates for your currency's
  economy, from World Bank open data, adoptable into your planning assumptions with one
  click.

### Property

- Record a valuation, compute one from a **local rate per unit area** (circle/guidance
  rate), or get an **AI estimate**. Then track appreciation, annualised growth (CAGR),
  equity and loan-to-value, and gross and net rental yield over the last twelve months.

### Money that travels

- **Multi-currency** with live exchange rates, per-account currencies, and a "show
  everything in my base currency" mode so the whole app reads in one currency. Rates
  are fetched as soon as something is in another currency, and a currency with no rate
  yet is named on every page until one is loaded.
- 66 base currencies, with native symbols and grouping (₹ lakh/crore, and so on).

### The assistant

- A conversational assistant grounded in a private summary of your finances, plus
  AI-assisted statement categorization and fund analysis. All of it uses an API key you
  bring and store locally, across any major provider (OpenAI, Anthropic, Google, NVIDIA,
  or a fully local Ollama/LM Studio server). Nothing is required; the app is fully usable
  offline.

---

## Privacy &amp; security

- Data is stored on-device in a single JSON file. On desktop, API keys and passwords in
  it are encrypted with the OS keychain; exported backups exclude secrets by default.
- The packaged desktop app runs **sandboxed**, over a private `app://` scheme, with a
  strict **Content-Security-Policy**, no Node in the renderer, navigation locked to the
  app, and every Chromium permission prompt denied.
- **OCR runs entirely on-device.** The only network calls are for public market data
  (prices from Yahoo Finance, CoinGecko and gold-api.com, fund NAVs from AMFI, exchange
  rates, World Bank indicators), the GitHub release check if you turn it on, and the AI
  provider you configure.
- A market-data request carries a ticker, a fund code, a currency, a country or the text
  you typed into a search box. It never carries an amount, a balance or an account.
  Automatic price refresh can be switched off in Settings.
- The AI features are the one place your own figures leave the device, and only to the
  provider you chose, with the key you supplied, when you use them.
- Android builds set `allowBackup="false"` so finance data cannot leave via system backup.

---

## Build from source

Requires Node.js 20+. For Android you also need the Android SDK and JDK 21.
For iOS and macOS builds you need a Mac with Xcode installed.

```bash
cd app
npm install

# Desktop (Electron), development
npm run dev

# Windows installer  ->  app/release/
npm run dist

# macOS DMG (must run on macOS)
npm run dist:mac

# Android APK
npm run build && npx cap sync android
cd android && ./gradlew assembleDebug   # app/android/app/build/outputs/apk/debug/

# iOS (must run on macOS with Xcode)
npm run build && npx cap sync ios && npx cap open ios
```

Handy scripts:

| Command | What it does |
| --- | --- |
| `npm run typecheck` | TypeScript, strict, over the app, the tests and the scripts. |
| `npm test` | The unit tests, run once in each of three time zones. |
| `npm run check:feeds` | One real request to every market-data feed, through the app's own parsers. Needs a connection. |
| `npm run check:feeds:desktop` | The same checks from inside the built desktop app, over its own network bridge. |
| `npm run smoke:electron` | Boots the built desktop app in a throwaway data folder and checks the sandbox, the content security policy, secret encryption, the data file and its backup, and that the window cannot be taken to another address. |
| `npm run journey` | Drives the built desktop app like a person would: starts with own data, erases everything and checks nothing is left, then opens every page, enters an account and a recurring investment in Quick setup, adds a transaction, closes within the save delay, and checks the data file and a second launch. |
| `npm run screenshots` | Regenerates the images above from the demo household. |

---

## Docs

- [RELEASING.md](RELEASING.md): how to cut a release and why upgrades keep user data.
- [BRANDING.md](BRANDING.md) · [MOBILE.md](MOBILE.md)

## License

Released under the [MIT License](LICENSE).

<div align="center"><sub>Screenshots use built-in demo data (the fictional "Rivera household").</sub></div>
