// Store schema, schemaVersion 2.
// Amount convention everywhere: NEGATIVE = money out, POSITIVE = money in.

export type AccountType =
  | 'checking'
  | 'savings'
  | 'cash'
  | 'credit'
  | 'investment'
  | 'retirement'
  | 'real_estate'
  | 'loan'

/** Balance at the END of `month` (YYYY-MM). Used by valued (non-transactional) accounts. */
export interface BalancePoint {
  month: string
  balance: number
}

export interface Account {
  id: string
  name: string
  type: AccountType
  /** Optional vehicle key from lib/vehicles (e.g. 'ppf', 'roth_ira', 'isa'). Refines type for display. */
  subtype?: string
  /** Which person owns this account. Unset = the default profile. */
  profileId?: string
  institution?: string
  mask?: string
  openingBalance: number
  openingDate: string // YYYY-MM-DD
  interestRate?: number // annual %, for loans/savings display
  originalPrincipal?: number // loans
  hidden?: boolean
  /** ISO 4217 code. Unset = the base currency in settings. All the account's amounts are in this currency. */
  currency?: string
  /** Valued accounts (investment/retirement/real_estate/loan) track month-end balances here. */
  balanceHistory?: BalancePoint[]
}

export interface CategoryGroup {
  id: string
  name: string
  kind: 'income' | 'expense'
  color: string
}

export interface Category {
  id: string
  groupId: string
  name: string
  emoji?: string
}

export interface Tag {
  id: string
  name: string
}

export type AreaUnit = 'sqft' | 'sqm' | 'sqyd'

export interface Property {
  id: string
  name: string
  profileId?: string
  valuationAccountId?: string
  mortgageAccountId?: string
  incomeCategoryId?: string
  expenseGroupId?: string
  /** What it cost, so appreciation and CAGR can be measured against it. */
  purchasePrice?: number
  purchaseDate?: string // YYYY-MM-DD
  /** Size and location, used by the rate-per-area calculator and the AI estimate. */
  area?: number
  areaUnit?: AreaUnit
  locality?: string
  city?: string
  /** Last rate per unit area used for a valuation (circle/market rate). */
  lastRatePerArea?: number
}

export interface Split {
  id: string
  amount: number
  categoryId?: string
  notes?: string
}

export interface Transaction {
  id: string
  date: string // YYYY-MM-DD
  merchant: string
  notes?: string
  amount: number // negative = outflow
  accountId: string
  categoryId?: string
  tagIds?: string[]
  needsReview?: boolean
  hidden?: boolean
  /** Transfers between own accounts, excluded from income/spending analytics. */
  transfer?: boolean
  /** When present, splits replace the parent's category for analytics; must sum to amount. */
  splits?: Split[]
  /**
   * The description as the statement or file gave it, set once on import and never
   * edited. It is how the same line is recognized when it is imported again, whatever
   * the merchant and the notes have been changed to since.
   */
  importedAs?: string
}

/** A person whose accounts roll up under their name. */
export interface Profile {
  id: string
  name: string
  color: string
  relationship?: string // Self, Spouse, Partner, Child, Parent, Other
}

/** A group of profiles whose totals combine (a family). */
export interface Household {
  id: string
  name: string
  profileIds: string[]
}

/** A learned rule that categorizes and renames imported transactions. */
export interface ImportRule {
  id: string
  /** Words matched as a whole phrase against the statement description ("ola" never matches "COCA COLA"). */
  match: string
  categoryId?: string
  /** Canonical merchant name to display instead of the raw description. */
  merchant?: string
  createdAt: number
}

export interface LlmConfig {
  /** A provider key from lib/llmProviders, or 'none'. */
  provider: string
  /** Wire protocol; only needed to override a custom provider. */
  api?: 'openai' | 'anthropic' | 'ollama'
  baseUrl?: string // override the provider default
  model?: string
  apiKey?: string // bring-your-own key (stored locally only)
}

export interface Settings {
  /** Base currency: every aggregate (spending, cash flow, net worth) is reported in this. */
  currencyCode: string
  locale?: string
  appName?: string
  onboarded?: boolean
  /** Convert every per-account amount into `currencyCode` for display, so the whole
   * app reads in one currency. Off = each account shows its own currency. */
  displayInBase?: boolean
  /** Annual inflation %, as a fraction. Auto-filled from live data, editable. */
  inflationRate?: number
  /** Regional finance terminology (labels like Checking vs Current account, EMI, lakh/crore). */
  region?: 'US' | 'IN' | 'UK' | 'INTL'
  theme?: 'light' | 'dark' | 'system'
  llm?: LlmConfig
  /** Planning inputs (FIRE / retirement projection). */
  currentAge?: number
  fireWithdrawalRate?: number // default 0.04
  expectedReturn?: number // annual real return, default 0.05
  fireMonthlyExpenses?: number // override for target spend; else derived
  /** GitHub repository ("owner/repo") releases are published to, for update checks. */
  updateRepo?: string
  /** Check for a new release on launch. Off by default: this is the only request the
   * app makes that the user did not configure. */
  autoCheckUpdates?: boolean
  /** Release version the user chose to ignore, so they are not asked again. */
  skippedVersion?: string
  /** Candidate passwords tried when opening protected statement PDFs. */
  statementPasswords?: string[]
  /** IMAP mailbox for automatic email statement import (desktop only). */
  emailInbox?: EmailInboxConfig
  /** Instruments on the markets strip. Unset = the default list for the region. */
  marketWatch?: WatchItem[]
  /** Fetch live prices for holdings on launch and when they go stale. Unset = on. */
  autoRefreshPrices?: boolean
}

export interface EmailInboxConfig {
  host: string
  port: number
  secure: boolean
  user: string
  password?: string
  sinceDays?: number
}

/** Cached live FX rates. rates[C] = units of C per 1 pivot (USD). */
export interface FxTable {
  pivot: 'USD'
  rates: Record<string, number>
  fetchedAt: number
  source?: string
}

export interface InvestingState {
  /** AMFI scheme codes pinned by the user. */
  mfWatchlist: number[]
}

/** A mutual fund earmarked for a plan, with what the user has put into it. */
export interface PlanFund {
  /** AMFI scheme code. */
  code: number
  name?: string
  /** Amount invested so far, in the base currency. */
  invested: number
  /** Units held. When set, current value is marked to the live NAV. */
  units?: number
}

export type PlanKind = 'retirement' | 'education' | 'home' | 'vehicle' | 'travel' | 'emergency' | 'wealth' | 'other'

/**
 * A goal the household is saving towards, funded by any mix of existing accounts
 * and specific mutual funds. Progress is measured against the live value of those.
 */
export interface Plan {
  id: string
  name: string
  kind: PlanKind
  targetAmount: number
  /** YYYY-MM the money is needed by. */
  targetDate?: string
  monthlyContribution?: number
  /** Expected annual return as a fraction, e.g. 0.08. Falls back to settings. */
  expectedReturn?: number
  /** Treat targetAmount as today's money and grow it by inflation to the target
   * date, so the goal keeps its real purchasing power. */
  inflateTarget?: boolean
  /** Accounts whose balances count towards this goal. */
  accountIds: string[]
  funds: PlanFund[]
  /** Whose goal this is. Unset = the whole household. */
  profileId?: string
  notes?: string
  createdAt: number
}

/** What prices a position. `cash` is uninvested money sitting in the account. */
export type HoldingKind = 'security' | 'crypto' | 'metal' | 'mf' | 'cash'
/** The kinds that have a live price feed. */
export type PricedKind = Exclude<HoldingKind, 'cash'>
export type MetalUnit = 'g' | 'kg' | 'oz' | 'tola'

/**
 * A position inside an investment or retirement account, marked to a live price. The
 * account's balance follows the total of its holdings.
 */
export interface Holding {
  id: string
  accountId: string
  kind: HoldingKind
  /** Feed symbol: exchange ticker (AAPL, RELIANCE.NS), CoinGecko id (bitcoin), metal
   * code (XAU) or AMFI scheme code. Empty for cash and hand-priced holdings. */
  symbol: string
  name: string
  /** Short display ticker when it differs from `symbol` (BTC for "bitcoin"). */
  ticker?: string
  /** Shares, units, coins, or the weight of metal in `unit`. For cash, the amount. */
  quantity: number
  /** Metals only: what `quantity` is weighed in. */
  unit?: MetalUnit
  /** Metals only: fineness as a fraction, 1 = 24 karat, 22/24 = 22 karat. */
  purity?: number
  /** Currency the price and the cost basis are in. */
  currency: string
  /** Total paid for the position, in `currency`. */
  costBasis?: number
  /** Last known price in `currency`, kept so values survive being offline. Per unit, or
   * per troy ounce for metals. */
  price?: number
  /** The previous session's close, for the day's change. */
  prevClose?: number
  /** When `price` is from, epoch ms. */
  priceAt?: number
  /** True when the user typed the price because no feed covers the instrument. */
  manualPrice?: boolean
}

export type RecurringFrequency = 'weekly' | 'fortnightly' | 'monthly' | 'quarterly' | 'halfyearly' | 'yearly'

/** One purchase made by a recurring investment. */
export interface Instalment {
  /** The day it was due, YYYY-MM-DD. */
  date: string
  /** What was paid, in the plan's currency. */
  amount: number
  /** Units it bought, counted the way the holding counts them. For a fixed contribution, the amount. */
  units: number
  /** Price paid per unit, and the day that price is from: the next trading day when the due date had none. */
  price: number
  pricedOn: string
  /** From before the app began adding to the holding: counted in the plan's figures, never added to the holding. */
  earlier?: boolean
}

/**
 * A standing instruction to invest: a SIP, an auto-invest order, a payroll contribution.
 * Each instalment that falls due buys units at that day's price and adds them to a
 * holding, so a position entered once stays current without retyping it.
 */
export interface RecurringInvestment {
  id: string
  /** The investment or retirement account the money goes into. */
  accountId: string
  /** What is bought. `cash` is a fixed contribution with no market price (a provident
   * fund, a recurring deposit): it adds its amount to the account. */
  kind: HoldingKind
  /** Feed symbol, as on a holding. Empty for a fixed contribution. */
  symbol: string
  name: string
  ticker?: string
  /** Metals only, as on a holding. */
  unit?: MetalUnit
  purity?: number
  /** Currency of `amount`: the instrument's own, or the account's for a fixed contribution. */
  currency: string
  /** Paid each time, as of `amountAsOf`. */
  amount: number
  /** The day `amount` is the instalment for. A yearly step-up counts from here, forwards and backwards. */
  amountAsOf: string
  frequency: RecurringFrequency
  /** The first instalment. Later ones fall on the same weekday, or the same day of the month. */
  startDate: string
  /** No instalment falls after this day. */
  endDate?: string
  /** Raise of the instalment on each anniversary of the start, as a fraction (0.1 = 10% more). */
  stepUp?: number
  /** Stretches with no instalments, both days included. An open one (no `to`) means it is paused now. */
  pauses?: { from: string; to?: string }[]
  /** The holding its instalments add to, once there is one. */
  holdingId?: string
  /** The last due date already dealt with: added by the app, or already part of the holding. */
  settledThrough?: string
  /** Every instalment on record, oldest first. */
  instalments: Instalment[]
  notes?: string
  createdAt: number
}

/** An instrument pinned to the markets strip. */
export interface WatchItem {
  kind: PricedKind
  symbol: string
  name: string
  ticker?: string
}

export interface Store {
  schemaVersion: 2
  settings: Settings
  profiles: Profile[]
  households: Household[]
  accounts: Account[]
  categoryGroups: CategoryGroup[]
  categories: Category[]
  tags: Tag[]
  properties: Property[]
  transactions: Transaction[]
  importRules: ImportRule[]
  investing?: InvestingState
  /** Goal-based plans. Optional so older stores load unchanged. */
  plans?: Plan[]
  /** Positions held inside investment accounts. Optional so older stores load unchanged. */
  holdings?: Holding[]
  /** When live prices for the holdings were last fetched, epoch ms. */
  pricesCheckedAt?: number
  /** Standing instructions to invest. Optional so older stores load unchanged. */
  recurring?: RecurringInvestment[]
  fx?: FxTable
}

export const DEFAULT_PROFILE_ID = 'prof_self'

export function emptyStore(): Store {
  return {
    schemaVersion: 2,
    settings: { currencyCode: 'USD', onboarded: true, region: 'US', theme: 'system' },
    profiles: [{ id: DEFAULT_PROFILE_ID, name: 'You', color: '#4F46E5', relationship: 'Self' }],
    households: [],
    accounts: [],
    categoryGroups: [],
    categories: [],
    tags: [],
    properties: [],
    transactions: [],
    importRules: [],
  }
}
