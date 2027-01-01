import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localISO } from './setup'
import { emptyStore } from '../src/lib/types'
import type { Account, Holding, RecurringInvestment, Store } from '../src/lib/types'
import type { ChatMsg } from '../src/lib/statements/llm'
import { setCurrency, setDisplayConversion } from '../src/lib/format'
import { HISTORY_SENT, NO_ANSWER, assistantWindow, buildFinanceContext, cleanReply, createChat } from '../src/lib/assistant'
import type { ChatView } from '../src/lib/assistant'

// What the assistant is told about the user's money, and how the conversation with it
// behaves. Fixtures are dated in 2025 and the cash-flow window is passed in, so nothing
// here depends on the day the tests run, apart from the two tests that say so.

const RANGE = { start: '2025-01-01', end: '2025-12-31' }

/** A US-dollar household: two bank accounts, a brokerage, a closed card, a car loan. */
function household(): Store {
  const s = emptyStore()
  s.fx = { pivot: 'USD', rates: { USD: 1, INR: 90, EUR: 0.8 }, fetchedAt: Date.now() }
  s.categoryGroups.push(
    { id: 'g_home', name: 'Home', kind: 'expense', color: '#111111' },
    { id: 'g_transport', name: 'Transport', kind: 'expense', color: '#222222' },
    { id: 'g_income', name: 'Income', kind: 'income', color: '#333333' },
  )
  s.categories.push(
    { id: 'c_rent', groupId: 'g_home', name: 'Rent' },
    { id: 'c_fuel', groupId: 'g_transport', name: 'Fuel' },
    // A category with the same name as its group.
    { id: 'c_transport', groupId: 'g_transport', name: 'Transport' },
    { id: 'c_salary', groupId: 'g_income', name: 'Salary' },
  )
  s.accounts.push(
    { id: 'chk', name: 'Everyday 4417', type: 'checking', institution: 'First Harbor Bank', mask: '4417', openingBalance: 10000, openingDate: '2025-01-01' },
    { id: 'sav', name: 'Rainy day', type: 'savings', institution: 'First Harbor Bank', mask: '9020', openingBalance: 5000, openingDate: '2025-01-01' },
    { id: 'brk', name: 'Brokerage', type: 'investment', institution: 'Northwind Securities', openingBalance: 0, openingDate: '2025-01-01' },
    { id: 'old', name: 'Closed card', type: 'credit', institution: 'Old Card Co', openingBalance: -700, openingDate: '2025-01-01', hidden: true },
    { id: 'car', name: 'Car loan', type: 'loan', institution: 'Auto Finance Co', openingBalance: -12000, openingDate: '2025-01-01', originalPrincipal: 20000 },
  )
  s.transactions.push(
    { id: 't1', date: '2025-03-01', merchant: 'Acme Corp', amount: 6000, accountId: 'chk', categoryId: 'c_salary' },
    { id: 't2', date: '2025-03-05', merchant: 'Landlord', amount: -2000, accountId: 'chk', categoryId: 'c_rent' },
    { id: 't3', date: '2025-03-09', merchant: 'Shell', amount: -500, accountId: 'chk', categoryId: 'c_fuel' },
    { id: 't4', date: '2025-03-12', merchant: 'Metro', amount: -150, accountId: 'chk', categoryId: 'c_transport' },
    { id: 't5', date: '2025-03-15', merchant: 'Auto Finance Co', amount: -350, accountId: 'chk' },
  )
  setCurrency(s.settings.currencyCode)
  return s
}

/** The brief as lines, and the lines of one of its sections. */
function brief(s: Store) {
  const text = buildFinanceContext(s, RANGE)
  const lines = text.split('\n')
  const section = (title: string) => {
    const from = lines.findIndex((l) => l.startsWith(title))
    if (from < 0) return undefined
    const rest = lines.slice(from + 1)
    const end = rest.indexOf('')
    return end < 0 ? rest : rest.slice(0, end)
  }
  const lineWith = (part: string) => {
    const line = lines.find((l) => l.includes(part))
    assert.ok(line, `a line mentions "${part}"`)
    return line
  }
  return { text, lines, section, lineWith }
}

test('the brief gives net worth, cash flow, spending by category and income for the window', () => {
  const b = brief(household())
  assert.match(b.lines[0], /^Base currency: USD\. Figures below are in USD\. Today: \d{4}-\d{2}-\d{2}\.$/)
  assert.equal(b.lines[1], 'Cash-flow window: 2025-01-01 to 2025-12-31.')
  // Checking 10,000 + 6,000 - 3,000 and savings 5,000 against a 12,000 loan. The
  // closed card is hidden and counts for nothing.
  assert.deepEqual(b.section('NET WORTH'), ['Assets $18,000, Liabilities $12,000, Net worth $6,000.'])
  assert.deepEqual(b.section('CASH FLOW'), ['Income $6,000, Expenses $3,000, Net $3,000, Savings rate 50%.'])
  // A category carries its group, unless the two have the same name.
  assert.deepEqual(b.section('TOP SPENDING'), [
    '- Rent (Home): $2,000 (67% of spend)',
    '- Fuel (Transport): $500 (17% of spend)',
    '- Uncategorized: $350 (12% of spend)',
    '- Transport: $150 (5% of spend)',
  ])
  assert.deepEqual(b.section('INCOME SOURCES'), ['- Salary: $6,000'])
  assert.equal(b.text.includes('By person'), false, 'one person needs no split')
  assert.equal(b.text.includes('HOLDINGS'), false, 'no positions, no section')
  assert.equal(b.text.includes('Tracked mutual funds'), false)
})

test('the brief has no spending, income or loan section when there is nothing to put in it', () => {
  const s = emptyStore()
  setCurrency('USD')
  const b = brief(s)
  assert.deepEqual(b.section('NET WORTH'), ['Assets $0, Liabilities $0, Net worth $0.'])
  assert.deepEqual(b.section('CASH FLOW'), ['Income $0, Expenses $0, Net $0, Savings rate 0%.'])
  for (const title of ['TOP SPENDING', 'INCOME SOURCES', 'LOANS', 'HOLDINGS']) assert.equal(b.section(title), undefined, title)
})

test('accounts are counted by type, and no account name, number or bank goes into the brief', () => {
  const b = brief(household())
  assert.deepEqual(b.section('ACCOUNTS'), ['1 checking, 1 savings, 1 investment, 1 loan.'], 'the hidden card is not counted')
  for (const secret of ['Everyday', '4417', '9020', 'Rainy day', 'First Harbor Bank', 'Northwind Securities', 'Brokerage', 'Closed card', 'Old Card Co', 'Auto Finance Co']) {
    assert.equal(b.text.includes(secret), false, `"${secret}" is not sent`)
  }
  // The one name that does go out is the name the user gave a loan.
  assert.equal(b.text.includes('Car loan'), true)
})

test('each person in the household gets a net worth of their own', () => {
  const s = household()
  s.profiles.push({ id: 'p_asha', name: 'Asha', color: '#0EA5E9', relationship: 'Spouse' })
  s.accounts.push({ id: 'asha_sav', name: 'Asha savings', type: 'savings', profileId: 'p_asha', openingBalance: 40000, openingDate: '2025-01-01' })
  const b = brief(s)
  assert.deepEqual(b.section('NET WORTH'), ['Assets $58,000, Liabilities $12,000, Net worth $46,000.', 'By person: Asha $40,000, You $6,000.'])
})

test('a loan in the base currency reads as before: owed, payment, share paid off', () => {
  const s = household()
  assert.deepEqual(brief(s).section('LOANS'), ['- Car loan: owed $12,000, payment about $350/mo, 40% paid'])

  // Without the amount first borrowed, there is nothing to say about how much is paid.
  const noPrincipal = household()
  delete (noPrincipal.accounts.find((a) => a.id === 'car') as Account).originalPrincipal
  assert.deepEqual(brief(noPrincipal).section('LOANS'), ['- Car loan: owed $12,000, payment about $350/mo'])

  // Without a lender to match payments against, there is no payment to quote.
  const noLender = household()
  delete (noLender.accounts.find((a) => a.id === 'car') as Account).institution
  assert.deepEqual(brief(noLender).section('LOANS'), ['- Car loan: owed $12,000, 40% paid'])

  // A hidden loan is not listed at all.
  const hidden = household()
  ;(hidden.accounts.find((a) => a.id === 'car') as Account).hidden = true
  assert.equal(brief(hidden).section('LOANS'), undefined)
})

/** The household, plus a bank account and a home loan in India. */
function withIndianLoan(): Store {
  const s = household()
  s.accounts.push(
    { id: 'in_bank', name: 'India savings', type: 'savings', openingBalance: 900000, openingDate: '2025-01-01', currency: 'INR' },
    { id: 'in_loan', name: 'Home Loan (India)', type: 'loan', institution: 'HDFC Ltd', openingBalance: -4000000, openingDate: '2025-01-01', originalPrincipal: 5000000, currency: 'INR' },
  )
  s.transactions.push({ id: 't_emi', date: '2025-12-05', merchant: 'HDFC Ltd', amount: -45000, accountId: 'in_bank' })
  return s
}

test('a loan payment is quoted in the currency the loan is in', () => {
  const line = brief(withIndianLoan()).lineWith('Home Loan (India)')
  assert.match(line, /₹45,000\/mo/, line)
  assert.doesNotMatch(line, /\$45,000/, 'rupees must not be printed as dollars')
  // 4,000,000 rupees at 90 to the dollar; the payment in both currencies; a fifth paid.
  assert.equal(line, '- Home Loan (India): owed $44,444, payment about ₹45,000/mo in INR (about $500/mo), 20% paid')

  // A larger payment shows the rupee grouping the rest of the app uses: lakhs, not thousands.
  const larger = withIndianLoan()
  larger.transactions.push({ id: 't_emi2', date: '2025-12-20', merchant: 'HDFC Ltd', amount: -125000, accountId: 'in_bank' })
  assert.equal(brief(larger).lineWith('Home Loan (India)'), '- Home Loan (India): owed $44,444, payment about ₹1,25,000/mo in INR (about $1,389/mo), 20% paid')
})

test('the payment stays in the loan currency when the app is set to show everything in the base currency', () => {
  const s = withIndianLoan()
  // What the store installs for that setting: every formatted amount is converted.
  setDisplayConversion((code, n) => (code === 'INR' ? n / 90 : null))
  try {
    assert.equal(brief(s).lineWith('Home Loan (India)'), '- Home Loan (India): owed $44,444, payment about ₹45,000/mo in INR (about $500/mo), 20% paid')
  } finally {
    setDisplayConversion(null)
  }
})

test('a foreign payment is written with a comma for thousands, whatever the currency', () => {
  const s = household()
  s.accounts.push(
    { id: 'eu_bank', name: 'Euro account', type: 'checking', openingBalance: 20000, openingDate: '2025-01-01', currency: 'EUR' },
    { id: 'eu_loan', name: 'Flat in Lisbon', type: 'loan', institution: 'Banco Azul', openingBalance: -160000, openingDate: '2025-01-01', currency: 'EUR' },
  )
  s.transactions.push({ id: 't_eu', date: '2025-11-03', merchant: 'Banco Azul', amount: -1500, accountId: 'eu_bank' })
  // 160,000 euros at 0.8 to the dollar is 200,000 dollars; 1,500 euros is 1,875.
  assert.equal(brief(s).lineWith('Flat in Lisbon'), '- Flat in Lisbon: owed $200,000, payment about €1,500/mo in EUR (about $1,875/mo)')

  // The same loan seen from India: rupees the Indian way, the euro payment as before.
  // A change of settings makes a new store, as it does in the app.
  const fromIndia = structuredClone(s)
  fromIndia.settings.currencyCode = 'INR'
  setCurrency('INR')
  try {
    assert.equal(brief(fromIndia).lineWith('Flat in Lisbon'), '- Flat in Lisbon: owed ₹1,80,00,000, payment about €1,500/mo in EUR (about ₹1,68,750/mo)')
  } finally {
    setCurrency('USD')
  }
})

test('with no exchange rate, a foreign loan is given in its own currency and not as base-currency money', () => {
  const s = household()
  s.accounts.push(
    { id: 'ae_bank', name: 'Dubai account', type: 'checking', openingBalance: 50000, openingDate: '2025-01-01', currency: 'AED' },
    { id: 'ae_loan', name: 'Dubai car loan', type: 'loan', institution: 'Gulf Auto', openingBalance: -150000, openingDate: '2025-01-01', originalPrincipal: 200000, currency: 'AED' },
  )
  s.transactions.push({ id: 't_ae', date: '2025-10-02', merchant: 'Gulf Auto', amount: -4000, accountId: 'ae_bank' })
  const line = brief(s).lineWith('Dubai car loan')
  assert.doesNotMatch(line, /\$/, 'no dirham figure may carry a dollar sign')
  assert.match(line, /owed AED\s150,000 in AED \(no exchange rate to USD yet\)/, line)
  assert.match(line, /payment about AED\s4,000\/mo in AED, 25% paid$/, line)

  // A currency code no formatter knows, from a hand-edited file, still reads as an amount.
  const odd = household()
  odd.accounts.push(
    { id: 'x_bank', name: 'Odd account', type: 'checking', openingBalance: 100000, openingDate: '2025-01-01', currency: 'RUPEES' },
    { id: 'x_loan', name: 'Odd loan', type: 'loan', institution: 'Odd Lender', openingBalance: -900000, openingDate: '2025-01-01', currency: 'RUPEES' },
  )
  odd.transactions.push({ id: 't_x', date: '2025-10-02', merchant: 'Odd Lender', amount: -45000, accountId: 'x_bank' })
  assert.equal(brief(odd).lineWith('Odd loan'), '- Odd loan: owed 900,000 RUPEES in RUPEES (no exchange rate to USD yet), payment about 45,000 RUPEES/mo in RUPEES')
})

// Nine in the evening in Greenwich: already the 25th in India, still the 24th in California.
const PRICED_AT = Date.UTC(2026, 11, 24, 21)
const holding = (over: Partial<Holding>): Holding => ({ id: `h_${over.name}`, accountId: 'brk', kind: 'security', symbol: '', name: 'Unnamed', quantity: 1, currency: 'USD', ...over })

/** The household with a portfolio: shares in two currencies, a coin, gold, a fund, cash. */
function investor(): Store {
  const s = household()
  s.accounts.push(
    { id: 'demat', name: 'Demat', type: 'investment', openingBalance: 0, openingDate: '2025-01-01', currency: 'INR' },
    { id: 'gone', name: 'Old brokerage', type: 'investment', openingBalance: 0, openingDate: '2025-01-01', hidden: true },
  )
  s.holdings = [
    holding({ name: 'Apple', symbol: 'AAPL', quantity: 10, price: 200, prevClose: 190, costBasis: 1500, priceAt: PRICED_AT }),
    holding({ name: 'Reliance Industries', symbol: 'RELIANCE.NS', accountId: 'demat', currency: 'INR', quantity: 100, price: 1800, costBasis: 135000, priceAt: PRICED_AT + 86_400_000 }),
    holding({ name: 'Bitcoin', kind: 'crypto', symbol: 'bitcoin', ticker: 'BTC', quantity: 0.05, price: 60000 }),
    // Two troy ounces of 22 karat gold at 3,000 an ounce of pure gold.
    holding({ name: 'Gold coins', kind: 'metal', symbol: 'XAU', quantity: 2, unit: 'oz', purity: 22 / 24, price: 3000 }),
    holding({ name: 'UTI Nifty 50 Index Fund - Direct Plan - Growth', kind: 'mf', symbol: '120716', accountId: 'demat', currency: 'INR', quantity: 450, price: 200, costBasis: 72000 }),
    holding({ name: 'Uninvested cash', kind: 'cash', quantity: 500 }),
    holding({ name: 'Private Co', symbol: '', quantity: 300 }),
    holding({ name: 'Hidden Corp', symbol: 'HIDE', accountId: 'gone', quantity: 1000, price: 50 }),
  ]
  return s
}

test('investment positions are listed largest first, with totals, gains and what is left out', () => {
  const b = brief(investor())
  assert.deepEqual(b.section('HOLDINGS'), [
    '7 positions worth $14,000 in total.',
    'Where the cost is known: cost $3,800, gain $1,200 (+31.6%).',
    'Change since the previous close: $100 (+5.3%).',
    'By type: Gold & metals $5,500 (39%), Stocks & funds $4,000 (29%), Crypto $3,000 (21%), Mutual funds (India) $1,000 (7%), Cash $500 (4%).',
    '- Gold coins, Gold & metals: 2 oz at 22K, $5,500 (39% of holdings)',
    '- Bitcoin (BTC), Crypto: 0.05 BTC, $3,000 (21% of holdings)',
    '- Apple (AAPL), Stocks & funds: 10 shares, $2,000 (14% of holdings), gain +33.3%',
    '- Reliance Industries (RELIANCE.NS), Stocks & funds: 100 shares, $2,000 (14% of holdings), held in INR, gain +33.3%',
    '- UTI Nifty 50 Index Fund - Direct Plan - Growth, Mutual funds (India): 450 units, $1,000 (7% of holdings), held in INR, gain +25.0%',
    '- Uninvested cash, Cash: cash balance, $500 (4% of holdings)',
    '1 more position has no price or exchange rate yet and is not in these totals.',
    // The day on the user's own calendar, like every other date in the app.
    `Oldest price used is from ${localISO(new Date(PRICED_AT))}.`,
  ])
  // A position in a hidden account is in no total and is not named.
  assert.equal(b.text.includes('Hidden Corp'), false)
  assert.equal(b.text.includes('Private Co'), false, 'a position with no value is counted, not named')
})

const schedule = (over: Partial<RecurringInvestment>): RecurringInvestment => ({
  id: `rec_${over.name}`,
  accountId: 'brk',
  kind: 'security',
  symbol: '',
  name: 'Unnamed',
  currency: 'USD',
  amount: 100,
  amountAsOf: '2025-01-10',
  frequency: 'monthly',
  startDate: '2025-01-10',
  instalments: [],
  createdAt: 1,
  ...over,
})

test('recurring investments are listed with what goes in, how often, and what it has come to', () => {
  const s = investor()
  s.recurring = [
    // Two instalments into the Apple holding: 2.5 and 2 shares, now worth 200 each.
    schedule({
      name: 'Apple',
      symbol: 'AAPL',
      holdingId: 'h_Apple',
      amount: 400,
      instalments: [
        { date: '2025-01-10', amount: 400, units: 2.5, price: 160, pricedOn: '2025-01-10' },
        { date: '2025-02-10', amount: 400, units: 2, price: 200, pricedOn: '2025-02-10' },
      ],
    }),
    // In rupees, into the fund the demat account already holds.
    schedule({ name: 'UTI Nifty 50 Index Fund - Direct Plan - Growth', kind: 'mf', symbol: '120716', accountId: 'demat', currency: 'INR', amount: 9000, frequency: 'weekly', stepUp: 0.1, amountAsOf: '2025-01-10' }),
    // A fixed contribution: the name is the user's own, and there is no worth to report.
    schedule({ name: 'Provident fund', kind: 'cash', amount: 250, frequency: 'fortnightly', instalments: [{ date: '2025-01-10', amount: 250, units: 250, price: 1, pricedOn: '2025-01-10' }] }),
    schedule({ name: 'Paused plan', symbol: 'MSFT', pauses: [{ from: '2025-06-01' }] }),
    schedule({ name: 'Finished plan', symbol: 'GOOG', endDate: '2025-03-31' }),
    schedule({ name: 'Hidden plan', symbol: 'HIDE', accountId: 'gone', amount: 5000 }),
  ]
  const b = brief(s)
  const lines = b.section('RECURRING INVESTMENTS')!
  assert.match(lines[0], /^About \$[\d,]+ a month across 3 running\.$/)
  assert.match(lines[1], /^- Apple: \$400 a month, 2 instalments since 2025-01-10, \$800 put in, worth \$900 now \(\+12\.5%\), [+-][\d.]+% a year$/, lines[1])
  assert.match(lines[2], /^- UTI Nifty 50 Index Fund - Direct Plan - Growth: ₹[\d,]+ in INR a week, raised 10% a year$/, lines[2])
  assert.equal(lines[3], '- Provident fund: $250 every 2 weeks, 1 instalment since 2025-01-10, $250 put in')
  assert.equal(lines[4], '- Paused plan: $100 a month, paused')
  assert.equal(lines[5], '- Finished plan: $100 a month, ended')
  assert.equal(lines.length, 6)
  // What goes into a hidden account is in no total and is not named.
  assert.equal(b.text.includes('Hidden plan'), false)
  // No account name or bank comes along with a plan.
  for (const secret of ['Northwind', 'Demat', 'First Harbor']) assert.equal(lines.join('\n').includes(secret), false, secret)
  // With nothing recorded there is no section at all.
  assert.equal(brief(investor()).section('RECURRING INVESTMENTS'), undefined)
})

test('a recurring investment with no exchange rate is said to be outside the monthly total', () => {
  const s = investor()
  s.recurring = [schedule({ name: 'Dollar plan', symbol: 'AAA', amount: 300 }), schedule({ name: 'Odd plan', symbol: 'ODD', currency: 'XYZ', amount: 5000 })]
  const mixed = brief(s).section('RECURRING INVESTMENTS')!
  assert.equal(mixed[0], 'About $300 a month across 1 running.')
  assert.equal(mixed[1], '1 more is running in a currency with no exchange rate to USD yet, and is not in that figure.')
  // Its own line still gives the amount, in its own currency and never as dollars.
  assert.match(mixed[3], /^- Odd plan: XYZ\s5,000 in XYZ a month$/, mixed[3])

  s.recurring = [schedule({ name: 'Odd plan', symbol: 'ODD', currency: 'XYZ', amount: 5000 }), schedule({ name: 'Other odd plan', symbol: 'OD2', currency: 'XYZ', amount: 100 })]
  const none = brief(s).section('RECURRING INVESTMENTS')!
  assert.equal(none[0], '2 are running, in a currency with no exchange rate to USD yet, so there is no monthly total.')
  assert.equal(none.some((l) => l.startsWith('About')), false)
})

test('the first ten recurring investments are named, and the rest are counted', () => {
  const s = investor()
  const many = (n: number) => Array.from({ length: n }, (_, i) => schedule({ name: `Plan ${i + 1}`, symbol: `S${i}`, id: `rec_${i}` }))
  // Ten are all named.
  s.recurring = many(10)
  const ten = brief(s).section('RECURRING INVESTMENTS')!
  assert.equal(ten.length, 11)
  assert.equal(ten[10].startsWith('- Plan 10:'), true)
  // The eleventh is only counted.
  s.recurring = many(11)
  const lines = brief(s).section('RECURRING INVESTMENTS')!
  assert.equal(lines.length, 12)
  assert.equal(lines[1].startsWith('- Plan 1:'), true)
  assert.equal(lines[10].startsWith('- Plan 10:'), true)
  assert.equal(lines[11], '- 1 more not listed.')
})

test('a loss, pure metal weighed in grams, and positions with no rate read correctly', () => {
  const s = household()
  s.holdings = [
    holding({ name: 'Falling Knife Inc', symbol: 'FKI', quantity: 4, price: 50, prevClose: 80, costBasis: 400 }),
    holding({ name: 'Gold bar', kind: 'metal', symbol: 'XAU', quantity: 31.1034768, purity: 1, price: 3000 }),
    holding({ name: 'Dogecoin', kind: 'crypto', symbol: 'dogecoin', quantity: 1500.123456, price: 0.2 }),
    holding({ name: 'Emaar', symbol: 'EMAAR.AE', currency: 'AED', quantity: 100, price: 10 }),
    holding({ name: 'Aldar', symbol: 'ALDAR.AE', currency: 'AED', quantity: 100, price: 9 }),
  ]
  assert.deepEqual(brief(s).section('HOLDINGS'), [
    '5 positions worth $3,500 in total.',
    'Where the cost is known: cost $400, gain -$200 (-50.0%).',
    'Change since the previous close: -$120 (-37.5%).',
    'By type: Gold & metals $3,000 (86%), Crypto $300 (9%), Stocks & funds $200 (6%).',
    '- Gold bar, Gold & metals: 31.1035 g, $3,000 (86% of holdings)',
    '- Dogecoin, Crypto: 1,500.1235 coins, $300 (9% of holdings)',
    '- Falling Knife Inc (FKI), Stocks & funds: 4 shares, $200 (6% of holdings), gain -50.0%',
    '2 more positions have no price or exchange rate yet and are not in these totals.',
  ])
})

test('only the ten largest positions are named, and the rest are summed', () => {
  const many = (count: number) => {
    const s = household()
    // Position n is worth n hundred dollars.
    s.holdings = Array.from({ length: count }, (_, i) => holding({ name: `Stock ${i + 1}`, symbol: `S${i + 1}`, quantity: i + 1, price: 100 }))
    return brief(s).section('HOLDINGS') ?? []
  }
  const twelve = many(12)
  assert.equal(twelve[0], '12 positions worth $7,800 in total.')
  assert.deepEqual(twelve.filter((l) => l.startsWith('- Stock')).map((l) => l.slice(2, l.indexOf(' ('))), ['Stock 12', 'Stock 11', 'Stock 10', 'Stock 9', 'Stock 8', 'Stock 7', 'Stock 6', 'Stock 5', 'Stock 4', 'Stock 3'])
  assert.equal(twelve[twelve.length - 1], '- 2 smaller positions worth $300 together.')
  // Nothing is said about cost or the day's change when no position has either.
  assert.deepEqual(twelve.slice(0, 3), ['12 positions worth $7,800 in total.', 'By type: Stocks & funds $7,800 (100%).', '- Stock 12 (S12), Stocks & funds: 12 shares, $1,200 (15% of holdings)'])

  const eleven = many(11)
  assert.equal(eleven[eleven.length - 1], '- 1 smaller position worth $100 together.')
  const ten = many(10)
  assert.equal(ten.some((l) => l.includes('smaller position')), false)
  assert.equal(many(1)[0], '1 position worth $100 in total.')
})

test('the watchlist is mentioned by its size only', () => {
  const s = household()
  s.investing = { mfWatchlist: [120716, 118989] }
  assert.equal(brief(s).lines.at(-1), 'Tracked mutual funds: 2 on the watchlist (details on the Mutual funds page).')
  s.investing = { mfWatchlist: [] }
  assert.equal(buildFinanceContext(structuredClone(s), RANGE).includes('Tracked mutual funds'), false)
})

test('the assistant looks at the twelve months up to and including today', () => {
  const before = localISO(new Date())
  const w = assistantWindow()
  const after = localISO(new Date())
  assert.ok(w.end === before || w.end === after, `${w.end} is today`)
  const [y, m] = w.end.split('-').map(Number)
  // The first day of the month eleven months before this one: 2026-12-31 gives 2026-01-01.
  assert.equal(w.start, localISO(new Date(y, m - 1 - 11, 1)))
  assert.equal(w.start.slice(8), '01')
  // And the brief is dated today.
  assert.equal(buildFinanceContext(emptyStore(), w).split('\n')[0], `Base currency: USD. Figures below are in USD. Today: ${w.end}.`)
})

test('only the answer is kept from a reply, not the reasoning around it', () => {
  const cases: [reply: string, shown: string][] = [
    ['You saved 50% this year.', 'You saved 50% this year.'],
    ['<think>Income 6,000, expenses 3,000.</think>You saved 50% this year.', 'You saved 50% this year.'],
    ['<think>\nstep one\nstep two\n</think>\n\nYou saved 50% this year.\n', 'You saved 50% this year.'],
    ['<thinking>long\nworking</thinking>\nYes.', 'Yes.'],
    ['<THINK>shouting</THINK>Yes.', 'Yes.'],
    ['<think type="scratch">notes</think >Yes.', 'Yes.'],
    ['<think>one</think>First. <thinking>two</thinking>Second.', 'First. Second.'],
    // The opening tag was lost: everything up to the closing one is reasoning.
    ['Income is 6,000 so the rate is...</think>\n\nYou saved 50%.', 'You saved 50%.'],
    ['a</think>b</thinking>The answer.', 'The answer.'],
    // The reply was cut off while still reasoning.
    ['<think>Let me add up the', ''],
    ['Half of it. <think>but wait', 'Half of it.'],
    ['<think>done</think>Half. <thinking>second thoughts', 'Half.'],
    // Control tokens some local models leak.
    ['Half of it.<|im_end|>', 'Half of it.'],
    ['<|start_header_id|>assistant<|end_header_id|>\n\nHalf of it.<|eot_id|>', 'assistant\n\nHalf of it.'],
    ['<|end|>', ''],
    ['   \n ', ''],
    ['', ''],
    // Ordinary text that only looks a little like either is left alone.
    ['I think 3 < 5 and 7 > 2.', 'I think 3 < 5 and 7 > 2.'],
    ['Use <b>bold</b> or a|b <| not a token |> here.', 'Use <b>bold</b> or a|b <| not a token |> here.'],
    ['<thinker>not a tag we know</thinker>', '<thinker>not a tag we know</thinker>'],
  ]
  for (const [reply, shown] of cases) assert.equal(cleanReply(reply), shown, JSON.stringify(reply))
})

/** A model whose replies are sent by hand, and everything a conversation showed. */
function conversation() {
  const calls: { history: ChatMsg[]; resolve: (reply: string) => void; reject: (err: unknown) => void }[] = []
  const shown: ChatView[] = []
  const chat = createChat(
    (history) => new Promise<string>((resolve, reject) => calls.push({ history, resolve, reject })),
    (view) => shown.push(view),
  )
  return { chat, calls, shown, view: () => shown.at(-1) }
}
/** Let the promise callbacks of a reply run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
const user = (content: string): ChatMsg => ({ role: 'user', content })
const assistant = (content: string): ChatMsg => ({ role: 'assistant', content })

test('a question shows at once, waits for its reply, and the reply joins the conversation', async () => {
  const c = conversation()
  assert.equal(c.chat.ask('  How am I doing this year?  '), true)
  assert.deepEqual(c.view(), { msgs: [user('How am I doing this year?')], busy: true, error: null })
  assert.deepEqual(c.calls.map((x) => x.history), [[user('How am I doing this year?')]])

  c.calls[0].resolve('<think>Income 6,000, spending 3,000.</think>You kept half of what you earned.')
  await settle()
  assert.deepEqual(c.view(), { msgs: [user('How am I doing this year?'), assistant('You kept half of what you earned.')], busy: false, error: null })

  // The next question goes out with what was said so far: the answer, not the reasoning.
  assert.equal(c.chat.ask('And last month?'), true)
  assert.deepEqual(c.calls[1].history, [user('How am I doing this year?'), assistant('You kept half of what you earned.'), user('And last month?')])
  assert.equal(c.view()?.busy, true)
})

test('a blank question is not asked, and neither is a second one while the first is out', async () => {
  const c = conversation()
  assert.equal(c.chat.ask('   \n'), false)
  assert.equal(c.chat.ask(''), false)
  assert.equal(c.shown.length, 0, 'nothing changed on screen')
  assert.equal(c.calls.length, 0, 'nothing was sent')

  assert.equal(c.chat.ask('First'), true)
  assert.equal(c.chat.ask('Second'), false, 'the caller keeps the text in the box')
  assert.equal(c.calls.length, 1)
  assert.deepEqual(c.view(), { msgs: [user('First')], busy: true, error: null })
  c.calls[0].resolve('One.')
  await settle()
  assert.equal(c.chat.ask('Second'), true)
  assert.deepEqual(c.calls[1].history, [user('First'), assistant('One.'), user('Second')])
})

test('a reply that arrives after Clear does not bring the conversation back', async () => {
  const c = conversation()
  c.chat.ask('First')
  c.chat.clear()
  assert.deepEqual(c.view(), { msgs: [], busy: false, error: null })
  const shownBefore = c.shown.length

  c.calls[0].resolve('A late answer.')
  await settle()
  assert.equal(c.shown.length, shownBefore, 'the late reply changed nothing')
  assert.deepEqual(c.view(), { msgs: [], busy: false, error: null })

  // Cleared, then asked again before the first reply came back: only the second counts.
  const d = conversation()
  d.chat.ask('Old question')
  d.chat.clear()
  assert.equal(d.chat.ask('New question'), true, 'clearing frees the box at once')
  d.calls[0].resolve('Answer to the old question.')
  await settle()
  assert.deepEqual(d.view(), { msgs: [user('New question')], busy: true, error: null })
  d.calls[1].resolve('Answer to the new question.')
  await settle()
  assert.deepEqual(d.view(), { msgs: [user('New question'), assistant('Answer to the new question.')], busy: false, error: null })
  assert.deepEqual(d.calls[1].history, [user('New question')], 'the old question was not sent again')

  // A late failure is dropped the same way.
  const e = conversation()
  e.chat.ask('First')
  e.chat.clear()
  e.calls[0].reject(new Error('The assistant took too long to respond.'))
  await settle()
  assert.deepEqual(e.view(), { msgs: [], busy: false, error: null })
})

test('leaving the page stops the wait and drops the reply, and stopping twice is harmless', async () => {
  const c = conversation()
  // React runs an effect clean-up once on mount in development: nothing is out yet.
  c.chat.stop()
  assert.equal(c.shown.length, 0)

  c.chat.ask('First')
  c.chat.stop()
  assert.deepEqual(c.view(), { msgs: [user('First')], busy: false, error: null }, 'what was said is kept, the wait is over')
  const shownBefore = c.shown.length
  c.calls[0].resolve('A late answer.')
  await settle()
  c.chat.stop()
  assert.equal(c.shown.length, shownBefore)

  // The same conversation can go on if the page did not really go away.
  assert.equal(c.chat.ask('Again'), true)
  assert.deepEqual(c.calls[1].history, [user('First'), user('Again')])
})

test('a failed question stays in the conversation with the reason, and can be asked again', async () => {
  const c = conversation()
  c.chat.ask('How am I doing?')
  c.calls[0].reject(new Error('This provider needs an API key. Add it in Settings.'))
  await settle()
  assert.deepEqual(c.view(), { msgs: [user('How am I doing?')], busy: false, error: 'This provider needs an API key. Add it in Settings.' })

  // Asking again clears the message and sends both questions.
  assert.equal(c.chat.ask('How am I doing?'), true)
  assert.deepEqual(c.view(), { msgs: [user('How am I doing?'), user('How am I doing?')], busy: true, error: null })
  // Whatever is thrown becomes text.
  c.calls[1].reject('offline')
  await settle()
  assert.equal(c.view()?.error, 'offline')
  assert.equal(c.view()?.busy, false)

  // A model that fails before it even returns a promise is handled the same way.
  const shown: ChatView[] = []
  const broken = createChat(
    () => {
      throw new Error('No AI model configured. Add one in Settings.')
    },
    (view) => shown.push(view),
  )
  assert.equal(broken.ask('Hello'), true)
  await settle()
  assert.deepEqual(shown.at(-1), { msgs: [user('Hello')], busy: false, error: 'No AI model configured. Add one in Settings.' })
})

test('a reply with nothing but reasoning in it is reported, not shown as an empty bubble', async () => {
  const c = conversation()
  c.chat.ask('How am I doing?')
  c.calls[0].resolve('<think>Let me add up the months one by one and')
  await settle()
  assert.deepEqual(c.view(), { msgs: [user('How am I doing?')], busy: false, error: NO_ANSWER })
  assert.equal(NO_ANSWER, 'The model replied without an answer. Try asking again, or pick another model in Settings.')
})

test('only the latest dozen messages go out with a question', async () => {
  const c = conversation()
  assert.equal(HISTORY_SENT, 12)
  // Seven questions and answers, then an eighth question: fifteen messages in all.
  for (let i = 1; i <= 7; i++) {
    c.chat.ask(`Question ${i}`)
    c.calls[i - 1].resolve(`Answer ${i}`)
    await settle()
  }
  c.chat.ask('Question 8')
  const all = c.view()?.msgs ?? []
  assert.equal(all.length, 15, 'the page still shows everything')
  const sent = c.calls[7].history
  assert.equal(sent.length, 12)
  assert.deepEqual(sent, all.slice(3))
  assert.deepEqual(sent[0], assistant('Answer 2'))
  assert.deepEqual(sent[11], user('Question 8'))
  // Six exchanges and a question is thirteen: the first one sent whole was the sixth.
  assert.deepEqual(c.calls[5].history.length, 11)
  assert.deepEqual(c.calls[6].history.length, 12)
})
