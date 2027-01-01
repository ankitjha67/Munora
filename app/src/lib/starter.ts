// What a brand-new, empty store starts with: a base currency, a region and a set of
// everyday categories, so the first transaction can be categorized without a detour
// through Settings.

import type { Category, CategoryGroup, Store } from './types'
import type { Region } from './terms'
import { CURRENCIES } from './constants'

const STARTER: { id: string; name: string; kind: CategoryGroup['kind']; color: string; categories: string[] }[] = [
  { id: 'grp_income', name: 'Income', kind: 'income', color: '#2F9E44', categories: ['Salary', 'Interest', 'Dividends', 'Refunds', 'Other income'] },
  { id: 'grp_housing', name: 'Housing', kind: 'expense', color: '#3B82F6', categories: ['Rent', 'Home loan', 'Maintenance', 'Property tax'] },
  { id: 'grp_food', name: 'Food & Dining', kind: 'expense', color: '#F59E0B', categories: ['Groceries', 'Restaurants', 'Coffee shops'] },
  { id: 'grp_bills', name: 'Bills', kind: 'expense', color: '#10B981', categories: ['Utilities', 'Internet', 'Phone', 'Insurance', 'Loan payments'] },
  { id: 'grp_transport', name: 'Transportation', kind: 'expense', color: '#EC4899', categories: ['Fuel', 'Public transport', 'Taxi & rideshare', 'Parking & tolls', 'Vehicle upkeep'] },
  { id: 'grp_shopping', name: 'Shopping', kind: 'expense', color: '#8B5CF6', categories: ['Household', 'Clothing', 'Electronics'] },
  { id: 'grp_health', name: 'Health', kind: 'expense', color: '#EF4444', categories: ['Medical', 'Pharmacy', 'Fitness'] },
  { id: 'grp_family', name: 'Family', kind: 'expense', color: '#14B8A6', categories: ['Childcare', 'Education', 'Gifts & donations'] },
  { id: 'grp_travel', name: 'Travel', kind: 'expense', color: '#06B6D4', categories: ['Flights', 'Hotels & stays', 'Holiday spending'] },
  { id: 'grp_lifestyle', name: 'Lifestyle', kind: 'expense', color: '#64748B', categories: ['Entertainment', 'Subscriptions', 'Personal care', 'Fees & charges', 'Taxes'] },
]

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

/** The starter category groups and categories, with stable ids. */
export function starterCategories(): { groups: CategoryGroup[]; categories: Category[] } {
  const groups: CategoryGroup[] = []
  const categories: Category[] = []
  for (const g of STARTER) {
    groups.push({ id: g.id, name: g.name, kind: g.kind, color: g.color })
    for (const name of g.categories) categories.push({ id: `cat_${slug(name)}`, groupId: g.id, name })
  }
  return { groups, categories }
}

/** Add the starter categories to a store that has none. Leaves an existing set alone. */
export function addStarterCategories(s: Store): boolean {
  if (s.categoryGroups.length > 0 || s.categories.length > 0) return false
  const { groups, categories } = starterCategories()
  s.categoryGroups = groups
  s.categories = categories
  return true
}

export const REGION_CURRENCY: Record<Region, string> = { US: 'USD', IN: 'INR', UK: 'GBP', INTL: 'EUR' }

const isSupported = (code: string | undefined): code is string => !!code && (CURRENCIES as readonly string[]).includes(code)

/** Countries that use the euro, for guessing a base currency from the device locale. */
const EURO = new Set(['AT', 'BE', 'CY', 'DE', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PT', 'SI', 'SK'])
const COUNTRY_CURRENCY: Record<string, string> = {
  US: 'USD', IN: 'INR', GB: 'GBP', CA: 'CAD', AU: 'AUD', NZ: 'NZD', JP: 'JPY', CN: 'CNY', SG: 'SGD', HK: 'HKD', CH: 'CHF',
  AE: 'AED', SA: 'SAR', QA: 'QAR', KW: 'KWD', BH: 'BHD', OM: 'OMR', IL: 'ILS', TR: 'TRY', SE: 'SEK', NO: 'NOK', DK: 'DKK',
  PL: 'PLN', CZ: 'CZK', HU: 'HUF', RO: 'RON', BG: 'BGN', IS: 'ISK', UA: 'UAH', BR: 'BRL', MX: 'MXN', AR: 'ARS', CL: 'CLP',
  CO: 'COP', PE: 'PEN', UY: 'UYU', ZA: 'ZAR', NG: 'NGN', KE: 'KES', EG: 'EGP', GH: 'GHS', TZ: 'TZS', UG: 'UGX', MA: 'MAD',
  DZ: 'DZD', TN: 'TND', KR: 'KRW', TW: 'TWD', TH: 'THB', MY: 'MYR', ID: 'IDR', PH: 'PHP', VN: 'VND', BD: 'BDT', PK: 'PKR',
  LK: 'LKR', NP: 'NPR', MM: 'MMK', KH: 'KHR', RU: 'RUB', KZ: 'KZT', GE: 'GEL', AM: 'AMD', AZ: 'AZN', UZ: 'UZS',
}

/**
 * A first guess at region and base currency from the device's language tag
 * ("en-IN", "de-DE"). Only a default for the welcome screen: the person confirms it.
 */
export function guessLocale(tag: string | undefined): { region: Region; currency: string } {
  const country = /[-_]([A-Za-z]{2})\b/.exec(tag ?? '')?.[1]?.toUpperCase()
  if (country === 'US') return { region: 'US', currency: 'USD' }
  if (country === 'IN') return { region: 'IN', currency: 'INR' }
  if (country === 'GB') return { region: 'UK', currency: 'GBP' }
  if (country && EURO.has(country)) return { region: 'INTL', currency: 'EUR' }
  const currency = country ? COUNTRY_CURRENCY[country] : undefined
  if (isSupported(currency)) return { region: 'INTL', currency }
  return { region: 'US', currency: 'USD' }
}
