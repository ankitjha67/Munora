// Entering where things stand today, with no history behind them: an account with the
// balance it has now, a debt with what is owed now, a property with what it is worth
// now. Statements imported later for earlier dates do not disturb these figures: a
// balance entered as of a day is anchored on that day.

import type { Account, AccountType, Property, Store } from './types'
import { LIABILITY_TYPES } from './constants'
import { upsertBalancePoint } from './balances'
import { assetsLiabilities } from './selectors'
import { recurringTotals } from './recurring'
import { roundMoney } from './money'
import { monthKey, todayISO } from './dates'
import { newId } from './ids'

export interface AsIsAccount {
  name: string
  type: AccountType
  /** Vehicle key from the catalogue, when one was picked. */
  subtype?: string
  /** Today's figure, typed the way people say it: what is owed is a positive number. */
  amount: number
  /** Omitted, or the base currency: the account uses the base currency. */
  currency?: string
  profileId?: string
  institution?: string
  /** Yearly interest rate in percent. */
  interestRate?: number
  /** Loans only: what was borrowed at the start. */
  originalPrincipal?: number
}

const owes = (type: AccountType) => (LIABILITY_TYPES as readonly string[]).includes(type)

/**
 * Add an account that holds `amount` today.
 *
 * A bank account, cash or a card starts from that balance and moves with its
 * transactions from now on. A loan or a property is only ever valued, so the figure
 * becomes this month's value. An investment account entered with no value is left to
 * be totalled from the holdings listed in it.
 */
export function addAccountAsIs(d: Store, input: AsIsAccount, today: string = todayISO()): Account {
  const signed = roundMoney((owes(input.type) ? -1 : 1) * input.amount) + 0
  const account: Account = { id: newId('acc'), name: input.name.trim(), type: input.type, openingBalance: signed, openingDate: today }
  if (input.subtype) account.subtype = input.subtype
  if (input.profileId) account.profileId = input.profileId
  if (input.currency && input.currency !== d.settings.currencyCode) account.currency = input.currency
  if (input.institution?.trim()) account.institution = input.institution.trim()
  if (input.interestRate !== undefined) account.interestRate = input.interestRate
  if (input.type === 'loan' && input.originalPrincipal !== undefined) account.originalPrincipal = input.originalPrincipal
  d.accounts.push(account)
  const byValue = input.type === 'loan' || input.type === 'real_estate' || ((input.type === 'investment' || input.type === 'retirement') && signed !== 0)
  if (byValue) upsertBalancePoint(account, monthKey(today), signed)
  return account
}

export interface AsIsProperty {
  name: string
  /** What it is worth today. */
  value: number
  currency?: string
  profileId?: string
  /** A loan already entered that is secured on it. */
  mortgageAccountId?: string
}

/** Add a property worth `value` today, with the account that carries its valuation. */
export function addPropertyAsIs(d: Store, input: AsIsProperty, today: string = todayISO()): Property {
  const account = addAccountAsIs(d, { name: input.name, type: 'real_estate', subtype: 'real_estate', amount: input.value, currency: input.currency, profileId: input.profileId }, today)
  const property: Property = { id: newId('prp'), name: input.name.trim(), valuationAccountId: account.id }
  if (input.profileId) property.profileId = input.profileId
  if (input.mortgageAccountId && d.accounts.some((a) => a.id === input.mortgageAccountId && a.type === 'loan')) property.mortgageAccountId = input.mortgageAccountId
  d.properties.push(property)
  return property
}

export interface Position {
  /** In the base currency. Debts are a positive figure. */
  assets: number
  debts: number
  netWorth: number
  /** What the running recurring investments put in over an average month. */
  investedMonthly: number
  /** Recurring investments running now. */
  running: number
  /** Those of them left out of `investedMonthly`, for want of an exchange rate. */
  unconverted: number
}

/** The household's figures as they stand on `today`. */
export function position(s: Store, today: string = todayISO()): Position {
  const { assets, liabilities } = assetsLiabilities(s, today)
  const recurring = recurringTotals(s, today)
  return { assets, debts: liabilities, netWorth: assets - liabilities, investedMonthly: recurring.monthly, running: recurring.running, unconverted: recurring.unconverted }
}
