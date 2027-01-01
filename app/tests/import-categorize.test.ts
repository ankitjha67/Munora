// Naming and categorizing imported rows: rules, history, the merchant list, transfers
// and the optional model. Covers audit findings I10, I11, I12 and I18.
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { emptyStore } from '../src/lib/types'
import type { ImportRule, Store, Transaction } from '../src/lib/types'
import { applyAssignments, buildCategorizePrompt, categorizeRows, learnRules, readAssignments, ruleKeyFor, uncertainRows } from '../src/lib/statements/categorize'
import { llmCategorize } from '../src/lib/statements/llm'
import { flatKey, hasPhrase, kbMatch } from '../src/lib/statements/merchantKB'
import type { CategorizedRow, ParsedRow } from '../src/lib/statements/types'

function storeWith(over: Partial<Pick<Store, 'transactions' | 'importRules'>> = {}): Store {
  const s = emptyStore()
  s.categoryGroups = [
    { id: 'g_exp', name: 'Spending', kind: 'expense', color: '#000' },
    { id: 'g_inc', name: 'Income', kind: 'income', color: '#000' },
  ]
  s.categories = [
    { id: 'c_ride', groupId: 'g_exp', name: 'Rideshare' },
    { id: 'c_rent', groupId: 'g_exp', name: 'Rent' },
    { id: 'c_fun', groupId: 'g_exp', name: 'Fun' },
    { id: 'c_coffee', groupId: 'g_exp', name: 'Coffee shops' },
    { id: 'c_soda', groupId: 'g_exp', name: 'Soft drinks' },
    { id: 'c_pay', groupId: 'g_inc', name: 'Paycheck' },
    { id: 'c_int', groupId: 'g_inc', name: 'Interest' },
  ]
  s.accounts = [{ id: 'acc_1', name: 'Checking', type: 'checking', openingBalance: 0, openingDate: '2026-01-01' }]
  s.transactions = over.transactions ?? []
  s.importRules = over.importRules ?? []
  return s
}

let n = 0
const row = (description: string, amount = -10): ParsedRow => ({ id: `row_${++n}`, date: '2026-09-04', description, amount, raw: description })
const rule = (match: string, over: Partial<ImportRule> = {}): ImportRule => ({ id: `rule_${++n}`, match, createdAt: ++n, ...over })
const past = (merchant: string, categoryId: string): Transaction => ({ id: `t_${++n}`, date: '2026-08-01', merchant, amount: -5, accountId: 'acc_1', categoryId })
const one = (description: string, store: Store, amount = -10) => categorizeRows([row(description, amount)], store)[0]

// ---------- I11: rules ----------

test('I11 a rule for Ola does not fire on COCA COLA', () => {
  const store = storeWith({ importRules: [rule('ola', { merchant: 'Ola', categoryId: 'c_ride' })] })
  const cola = one('COCA COLA COMPANY 4471', store)
  assert.notEqual(cola.merchant, 'Ola')
  assert.equal(cola.categoryId, undefined)
  assert.equal(cola.source, 'none')

  const ride = one('OLA RIDE BLR 99812', store)
  assert.equal(ride.merchant, 'Ola')
  assert.equal(ride.categoryId, 'c_ride')
  assert.equal(ride.source, 'rule')
  assert.equal(ride.confidence, 'high')
})

test('I11 the most specific rule wins, and punctuation in a rule does not matter', () => {
  const store = storeWith({ importRules: [rule('coffee', { merchant: 'Some coffee', categoryId: 'c_fun' }), rule('Blue Tokai Coffee', { merchant: 'Blue Tokai', categoryId: 'c_coffee' }), rule('APPLE.COM/BILL', { merchant: 'Apple', categoryId: 'c_fun' })] })
  assert.equal(one('POS 4411 BLUE TOKAI COFFEE ROASTERS', store).merchant, 'Blue Tokai')
  assert.equal(one('THIRD WAVE COFFEE', store).merchant, 'Some coffee')
  assert.equal(one('APPLE.COM BILL 866-712-7753', store).categoryId, 'c_fun')
})

test('I11 a rule whose category was deleted still names the merchant', () => {
  const store = storeWith({ importRules: [rule('blue tokai', { merchant: 'Blue Tokai', categoryId: 'c_gone' })] })
  const r = one('BLUE TOKAI INDIRANAGAR', store)
  assert.equal(r.merchant, 'Blue Tokai')
  assert.equal(r.categoryId, undefined)
})

test('I11 rules are learned only from rows that were set by hand in review', () => {
  const store = storeWith()
  const rows = categorizeRows([row('UPI/SWIGGY/Order 8841'), row('POS 4411 BLUE TOKAI COFFEE ROASTERS BLR'), row('NEW BOOKSHOP KORAMANGALA')], store)
  // Row 0 is a guess nobody looked at, row 1 was corrected, row 2 was corrected and then left out.
  rows[1] = { ...rows[1], merchant: 'Blue Tokai', categoryId: 'c_coffee', edited: true }
  rows[2] = { ...rows[2], merchant: 'Bookshop', categoryId: 'c_fun', edited: true, include: false }

  const rules = learnRules(rows, [], 1234)
  assert.equal(rules.length, 1)
  assert.equal(rules[0].match, 'blue tokai coffee roasters')
  assert.equal(rules[0].merchant, 'Blue Tokai')
  assert.equal(rules[0].categoryId, 'c_coffee')
  assert.equal(rules[0].createdAt, 1234)
  assert.deepEqual(learnRules(rows.slice(0, 1), []), [])
})

test('I11 a learned rule fires on the next statement, whatever the reference number', () => {
  const store = storeWith()
  const first = categorizeRows([row('POS 4411 BLUE TOKAI COFFEE ROASTERS BLR')], store)
  assert.equal(first[0].categoryId, undefined)
  store.importRules = learnRules([{ ...first[0], merchant: 'Blue Tokai', categoryId: 'c_coffee', edited: true }], store.importRules)

  const next = one('POS 9907 BLUE TOKAI COFFEE ROASTERS BLR', store)
  assert.equal(next.merchant, 'Blue Tokai')
  assert.equal(next.categoryId, 'c_coffee')
  assert.equal(next.source, 'rule')
  // and it is not so loose that another roaster picks it up
  assert.notEqual(one('POS 1200 GREEN TOKAI TEA', store).merchant, 'Blue Tokai')
})

test('I11 teaching the same wording again updates the rule in place', () => {
  const store = storeWith()
  const r = categorizeRows([row('UPI/SWIGGY/Order 8841')], store)[0]
  assert.equal(ruleKeyFor(r.description), 'swiggy')
  const once = learnRules([{ ...r, categoryId: 'c_fun', edited: true }], [])
  const twice = learnRules([{ ...r, merchant: 'Swiggy Instamart', categoryId: 'c_coffee', edited: true }], once)
  assert.equal(twice.length, 1)
  assert.equal(twice[0].id, once[0].id)
  assert.equal(twice[0].categoryId, 'c_coffee')
  assert.equal(twice[0].merchant, 'Swiggy Instamart')
})

test('I11 a description with nothing specific in it teaches no rule', () => {
  assert.equal(ruleKeyFor('UPI 627012345678'), '')
  assert.equal(ruleKeyFor('POS 12'), '')
  const r = categorizeRows([row('UPI 627012345678')], storeWith())[0]
  assert.deepEqual(learnRules([{ ...r, categoryId: 'c_fun', edited: true }], []), [])
})

// ---------- I12: history ----------

test('I12 history matches whole words, in one direction only', () => {
  const store = storeWith({ transactions: [past('Bar', 'c_fun'), past('Uber Eats', 'c_fun'), past('Blue Tokai', 'c_coffee')] })
  // "Bar" is not in RHUBARB, and a past "Uber Eats" says nothing about an Uber ride.
  assert.equal(one('RHUBARB BAKERY', store).categoryId, undefined)
  const ride = one('UBER TRIP HELP.UBER.COM', store)
  assert.equal(ride.categoryId, 'c_ride')
  assert.equal(ride.source, 'kb')

  const coffee = one('POS 4411 BLUE TOKAI COFFEE ROASTERS', store)
  assert.equal(coffee.categoryId, 'c_coffee')
  assert.equal(coffee.source, 'history')
  assert.equal(one('THE BAR 12 HIGH ST', store).categoryId, 'c_fun')
})

test('I12 a past merchant with no letters or digits in its name matches nothing', () => {
  const store = storeWith({ transactions: [past('---', 'c_fun'), past('', 'c_fun'), past('A', 'c_fun')] })
  assert.equal(one('SOMETHING NEW 12', store).categoryId, undefined)
  assert.equal(one('A NEW PLACE', store).categoryId, undefined)
})

test('I12 the category a merchant was filed under most often is the one suggested', () => {
  const store = storeWith({ transactions: [past('Blue Tokai', 'c_fun'), past('Blue Tokai', 'c_coffee'), past('Blue Tokai', 'c_coffee'), past('Blue Tokai', 'c_deleted')] })
  assert.equal(one('BLUE TOKAI', store).categoryId, 'c_coffee')
})

// ---------- I18: transfers and the merchant list ----------

test('I18 the word transfer alone does not make a row a transfer', () => {
  const store = storeWith()
  for (const d of ['NEFT TRANSFER TO LANDLORD RENT SEP', 'SALARY TRANSFER ACME CORP', 'CARD PAYMENT TO TESCO STORES 3297', 'BANK TRANSFER FROM J SMITH', 'WIRE TRANSFER FEE']) {
    assert.equal(one(d, store).transfer, false, d)
  }
  for (const d of ['CREDIT CARD PAYMENT', 'PAYMENT RECEIVED - THANK YOU', 'AUTOMATIC PAYMENT - THANK', 'CC BILLPAY HDFC 4321', 'TRANSFER TO SAVINGS 1234', 'TRF TO OWN A/C', 'INTERNAL TRANSFER', 'SWEEP IN FROM FD', 'TRANSFER FROM LINKED ACCOUNT']) {
    assert.equal(one(d, store).transfer, true, d)
  }
})

test('I18 merchants written with dots and other punctuation are recognized', () => {
  const store = storeWith()
  assert.equal(one('APPLE.COM/BILL 866-712-7753 CA', store).merchant, 'Apple')
  assert.equal(one('CULT.FIT MEMBERSHIP', store).merchant, 'cult.fit')
  assert.equal(one("MCDONALD'S #552", store).merchant, "McDonald's")
  assert.equal(one("TRADER JOE'S #552 SEATTLE", store).merchant, "Trader Joe's")
  assert.equal(one('AT&T*BILL PAYMENT', store).merchant, 'AT&T')
  assert.equal(flatKey('APPLE.COM/BILL'), 'apple com bill')
  assert.equal(flatKey("McDonald's #552"), 'mcdonalds 552')
})

test('I18 a short keyword is a word of its own, never part of a longer one', () => {
  assert.equal(kbMatch(flatKey('BPCL FUEL STATION')), undefined)
  assert.equal(kbMatch(flatKey('JIOMART GROCERIES'))?.entry.merchant, undefined)
  assert.equal(kbMatch(flatKey('SIPPING TEA HOUSE')), undefined)
  assert.equal(kbMatch(flatKey('CURRENT ACCOUNT FEE')), undefined)
  assert.equal(kbMatch(flatKey('COCA COLA'))?.entry.merchant, undefined)
  assert.equal(kbMatch(flatKey('BP 1234 LONDON'))?.entry.merchant, 'BP')
  assert.equal(kbMatch(flatKey('OLA*RIDE'))?.entry.merchant, 'Ola')
  assert.equal(kbMatch(flatKey('AMAZONPAY INDIA'))?.entry.merchant, 'Amazon')
  assert.equal(hasPhrase('coca cola', 'ola'), false)
  assert.equal(hasPhrase('ola ride', 'ola'), true)
  assert.equal(hasPhrase('anything', ''), false)
})

test('I18 an income category is never guessed for money going out', () => {
  const store = storeWith()
  assert.equal(one('INTEREST CHARGED ON PURCHASES', store, -41.2).categoryId, undefined)
  const earned = one('SAVINGS INTEREST', store, 41.2)
  assert.equal(earned.categoryId, 'c_int')
  assert.equal(earned.source, 'kb')
  assert.equal(earned.confidence, 'low')
  // "Paychecks" in the merchant list finds the category named "Paycheck".
  assert.equal(one('ACME CORP PAYROLL', store, 5000).categoryId, 'c_pay')
})

// ---------- I10: the optional model ----------

const categorized = (descriptions: string[], store: Store): CategorizedRow[] => categorizeRows(descriptions.map((d) => row(d)), store)

test('I10 only the rows nothing was sure of are sent to a model', () => {
  const store = storeWith({ importRules: [rule('blue tokai', { merchant: 'Blue Tokai', categoryId: 'c_coffee' })] })
  const rows = categorized(['BLUE TOKAI BLR', 'UBER TRIP', 'UNKNOWN SHOP ONE', 'UNKNOWN SHOP TWO', 'UNKNOWN SHOP THREE'], store)
  rows[3] = { ...rows[3], include: false }
  rows[4] = { ...rows[4], categoryId: 'c_fun', edited: true }
  // Sure by rule: no. Guessed from the merchant list: yes. Blank: yes. Unticked or set by hand: no.
  assert.deepEqual(uncertainRows(rows).map((r) => r.description), ['UBER TRIP', 'UNKNOWN SHOP ONE'])
})

test('I10 a reply can only reach the rows it was asked about', () => {
  const store = storeWith()
  const batch = categorized(['SHOP A', 'SHOP B', 'SHOP C'], store)
  const reply = {
    assignments: [
      { i: 0, category: 'Fun' },
      { i: '1', category: '  coffee SHOPS ' },
      { i: 3, category: 'Fun' }, // past the end of the batch
      { i: -1, category: 'Fun' },
      { i: 1.5, category: 'Fun' },
      { i: 2, category: 'Gambling' }, // not one of the user's categories
      { i: 0, category: 'Rent' }, // a second answer for a row already answered
      null,
      'nonsense',
    ],
  }
  const got = readAssignments(reply, batch, store)
  assert.deepEqual([...got], [[batch[0].id, 'c_fun'], [batch[1].id, 'c_coffee']])
  for (const bad of [null, undefined, 'text', 42, {}, { assignments: 'no' }, []]) assert.equal(readAssignments(bad, batch, store).size, 0)
  // The prompt numbers the lines from 0 inside the batch, which is what the reply is read against.
  assert.match(buildCategorizePrompt(batch, ['Fun', 'Rent']), /\n0: Shop A \| SHOP A \| -10\n1: Shop B \| SHOP B \| -10\n2: Shop C/)
})

test('I10 answers that arrive late never undo what was changed in the meantime', () => {
  const store = storeWith()
  const asked = categorized(['SHOP A', 'SHOP B', 'SHOP C', 'SHOP D'], store)
  const answers = new Map(asked.map((r) => [r.id, 'c_fun']))
  // While the model was thinking: B was given a category by hand, C was renamed, D was discarded.
  const now = [asked[0], { ...asked[1], categoryId: 'c_rent', edited: true }, { ...asked[2], merchant: 'Corner shop', edited: true }]
  const merged = applyAssignments(now, asked, answers)
  assert.equal(merged.length, 3)
  assert.equal(merged[0].categoryId, 'c_fun')
  assert.equal(merged[0].source, 'llm')
  assert.equal(merged[0].confidence, 'high')
  assert.equal(merged[1].categoryId, 'c_rent')
  assert.equal(merged[2].categoryId, undefined)
  assert.equal(merged[2].merchant, 'Corner shop')
  // No answers at all leaves the rows untouched, the very same array.
  assert.equal(applyAssignments(now, asked, new Map()), now)
})

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})
const withModel = (store: Store) => {
  store.settings.llm = { provider: 'ollama' }
  return store
}
const ollamaReply = (assignments: unknown) => new Response(JSON.stringify({ message: { content: JSON.stringify({ assignments }) } }), { status: 200 })

test('I10 a model that never answers is given up on', async () => {
  const store = withModel(storeWith())
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch
  const started = Date.now()
  await assert.rejects(llmCategorize(categorized(['SHOP A'], store), store, 40), /timed out/)
  assert.ok(Date.now() - started < 5000)
})

test('I10 rows are asked about in batches, and a failed batch keeps the answers already in', async () => {
  const store = withModel(storeWith())
  const rows = categorized(Array.from({ length: 61 }, (_, i) => `SHOP NUMBER ${String.fromCharCode(65 + (i % 26))}${i}`), store)
  const prompts: string[] = []
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] }
    prompts.push(body.messages[0].content)
    if (prompts.length === 1) return ollamaReply([{ i: 0, category: 'Fun' }, { i: 59, category: 'Rent' }, { i: 60, category: 'Rent' }])
    return new Response('upstream is down', { status: 503 })
  }) as typeof fetch

  const res = await llmCategorize(rows, store, 2000)
  assert.equal(prompts.length, 2)
  assert.equal(res.asked.length, 61)
  // Index 60 does not exist in a batch of sixty, so it reaches nothing.
  assert.deepEqual([...res.assignments], [[rows[0].id, 'c_fun'], [rows[59].id, 'c_rent']])
  assert.ok(res.incomplete && res.incomplete.length > 0)
  // The second batch is numbered from 0 again.
  assert.match(prompts[1], /\n0: /)
  assert.doesNotMatch(prompts[1], /\n1: /)

  const merged = applyAssignments(rows, res.asked, res.assignments)
  assert.equal(merged.filter((r) => r.source === 'llm').length, 2)
})

test('I10 a reply that is not JSON is reported in plain words, and nothing is asked when nothing is unsure', async () => {
  const store = withModel(storeWith())
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return new Response(JSON.stringify({ message: { content: 'Sure! Here are your categories.' } }), { status: 200 })
  }) as typeof fetch
  await assert.rejects(llmCategorize(categorized(['SHOP A'], store), store, 2000), /not in the expected format/)
  assert.equal(calls, 1)

  const sure = categorized(['SHOP A'], store).map((r) => ({ ...r, categoryId: 'c_fun', edited: true }))
  const res = await llmCategorize(sure, store, 2000)
  assert.equal(res.asked.length, 0)
  assert.equal(calls, 1)

  await assert.rejects(llmCategorize(sure, storeWith(), 2000), /No AI model configured/)
})
