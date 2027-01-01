// Builds a compact, current snapshot of the user's finances to give the AI
// assistant grounding. Everything is computed locally from the store and sent
// only to the provider the user configured (their own key). Kept small on purpose.

import type { Holding, Store } from './types'
import { addMonths, localISODate, monthKey, monthStartISO, todayISO } from './dates'
import type { DateRange } from './dates'
import {
  totals,
  spendingRows,
  incomeRows,
  assetsLiabilities,
  netWorthByProfile,
  loanRows,
} from './selectors'
import type { RankRow } from './selectors'
import { fmtMoney, fmtNum } from './format'
import { fxRate } from './fx'
import { KIND_LABEL, portfolio } from './holdings'
import { amountOn, countedIn, everyLabel, planFigures, planHolding, planUnitPrice, recurringStatus, recurringTotals } from './recurring'
import type { ChatMsg } from './statements/llm'

/**
 * The twelve months up to and including today, the window the assistant reasons over.
 * Not `trailingYear` from ./dates: that one stops at the end of last month, and the
 * assistant is asked about this month too.
 */
export function assistantWindow(): DateRange {
  const end = todayISO()
  return { start: monthStartISO(addMonths(monthKey(end), -11)), end }
}

const pct = (n: number) => `${Math.round(n * 100)}%`
const signedPct = (n: number) => `${n >= 0 ? '+' : '-'}${(Math.abs(n) * 100).toFixed(1)}%`

/** A category with the group it sits under, so "Fuel" reads as "Fuel (Transport)". */
const named = (r: RankRow) => (r.sub && r.sub !== r.name ? `${r.name} (${r.sub})` : r.name)

/** No more positions than this are listed one by one; the rest are summed up. */
const MAX_POSITIONS = 10

/**
 * An amount in a currency of its own, never converted: "₹45,000". Not fmtMoneyIn,
 * which follows the "show everything in my base currency" setting and would print the
 * base-currency figure, and that one is given next to this anyway.
 */
function ownMoney(code: string, n: number): string {
  try {
    // Rupees are grouped the Indian way, as in the rest of the app. Every other currency
    // gets a comma for thousands, so that "45.000 €" cannot be read as forty-five.
    return new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency: code, minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(n)
  } catch {
    // A currency code Intl does not accept, from a hand-edited file.
    return `${fmtNum(n, 0)} ${code}`
  }
}

/** How much of something a position is: "12 shares", "50 g at 22K", "0.5 BTC". */
function positionSize(h: Holding): string {
  const qty = fmtNum(h.quantity, 4)
  if (h.kind === 'cash') return 'cash balance'
  if (h.kind === 'metal') {
    const karat = h.purity !== undefined && h.purity < 1 ? ` at ${Math.round(h.purity * 24)}K` : ''
    return `${qty} ${h.unit ?? 'g'}${karat}`
  }
  if (h.kind === 'crypto') return `${qty} ${h.ticker || 'coins'}`
  return `${qty} ${h.kind === 'mf' ? 'units' : 'shares'}`
}

/**
 * A short text brief of net worth, cash flow, top spending, loans, investment
 * positions, recurring investments and tracked funds, in the base currency. `range`
 * scopes the cash-flow / spending numbers. Accounts are only counted by type: no
 * account names, numbers or institutions go into the brief, apart from the name the
 * user gave each loan and each fixed contribution.
 */
export function buildFinanceContext(store: Store, range: DateRange): string {
  const cur = store.settings.currencyCode
  const m = (n: number) => fmtMoney(n, 0)
  const today = todayISO()
  const lines: string[] = []

  lines.push(`Base currency: ${cur}. Figures below are in ${cur}. Today: ${today}.`)
  lines.push(`Cash-flow window: ${range.start} to ${range.end}.`)

  const al = assetsLiabilities(store, today)
  lines.push('', 'NET WORTH')
  lines.push(`Assets ${m(al.assets)}, Liabilities ${m(al.liabilities)}, Net worth ${m(al.assets - al.liabilities)}.`)
  const perProfile = netWorthByProfile(store, today)
  if (perProfile.length > 1) {
    lines.push('By person: ' + perProfile.map((p) => `${p.profile.name} ${m(p.net)}`).join(', ') + '.')
  }

  const t = totals(store, range)
  const savingsRate = t.income > 0 ? (t.income - t.expense) / t.income : 0
  lines.push('', 'CASH FLOW (window)')
  lines.push(`Income ${m(t.income)}, Expenses ${m(t.expense)}, Net ${m(t.net)}, Savings rate ${pct(savingsRate)}.`)

  const spend = spendingRows(store, range, 'categories').slice(0, 8)
  if (spend.length) {
    lines.push('', 'TOP SPENDING (window)')
    for (const r of spend) lines.push(`- ${named(r)}: ${m(r.amount)} (${pct(r.share)} of spend)`)
  }

  const inc = incomeRows(store, range, 'categories').slice(0, 4)
  if (inc.length) {
    lines.push('', 'INCOME SOURCES (window)')
    for (const r of inc) lines.push(`- ${named(r)}: ${m(r.amount)}`)
  }

  const loans = loanRows(store, today)
  if (loans.length) {
    lines.push('', 'LOANS')
    for (const l of loans) {
      // A loan's amounts are in its own currency, which need not be the base one. That
      // currency is named as well as shown, because two currencies can share a symbol.
      const loanCur = l.account.currency || cur
      const rate = loanCur === cur ? 1 : fxRate(loanCur, cur, store.fx)
      // With no rate there is no base-currency figure: the balance would be the foreign
      // number under the base currency's sign.
      let line = `- ${l.account.name}: owed ${rate ? m(l.balanceBase) : `${ownMoney(loanCur, l.balance)} in ${loanCur} (no exchange rate to ${cur} yet)`}`
      if (l.monthlyPayment) {
        if (loanCur === cur) line += `, payment about ${m(l.monthlyPayment)}/mo`
        else {
          line += `, payment about ${ownMoney(loanCur, l.monthlyPayment)}/mo in ${loanCur}`
          if (rate) line += ` (about ${m(l.monthlyPayment * rate)}/mo)`
        }
      }
      // Without the amount first borrowed there is no way to say how much is paid off.
      if (l.account.originalPrincipal) line += `, ${Math.round(l.paidPct * 100)}% paid`
      lines.push(line)
    }
  }

  const pf = portfolio(store)
  if (pf.totals.count > 0) {
    const t = pf.totals
    lines.push('', 'HOLDINGS (investment positions, already counted in net worth above)')
    lines.push(`${t.count} position${t.count === 1 ? '' : 's'} worth ${m(t.value)} in total.`)
    if (t.cost > 0) lines.push(`Where the cost is known: cost ${m(t.cost)}, gain ${m(t.gain)}${t.gainPct !== undefined ? ` (${signedPct(t.gainPct)})` : ''}.`)
    if (t.dayChangePct !== undefined) lines.push(`Change since the previous close: ${m(t.dayChange)} (${signedPct(t.dayChangePct)}).`)
    const kinds = [...pf.byKind.entries()].sort((a, b) => b[1] - a[1])
    if (kinds.length && t.value > 0) lines.push('By type: ' + kinds.map(([kind, value]) => `${KIND_LABEL[kind]} ${m(value)} (${pct(value / t.value)})`).join(', ') + '.')

    const valued = pf.rows
      .filter((r) => !r.account.hidden && r.valueBase !== undefined)
      .sort((a, b) => (b.valueBase ?? 0) - (a.valueBase ?? 0))
    for (const r of valued.slice(0, MAX_POSITIONS)) {
      const h = r.holding
      const tag = h.ticker || (h.kind === 'security' ? h.symbol : '')
      let line = `- ${h.name}${tag && tag !== h.name ? ` (${tag})` : ''}, ${KIND_LABEL[h.kind]}: ${positionSize(h)}, ${m(r.valueBase ?? 0)} (${pct(r.weight)} of holdings)`
      if (h.currency !== cur) line += `, held in ${h.currency}`
      if (r.gainPct !== undefined) line += `, gain ${signedPct(r.gainPct)}`
      lines.push(line)
    }
    const rest = valued.slice(MAX_POSITIONS)
    if (rest.length) lines.push(`- ${rest.length} smaller position${rest.length === 1 ? '' : 's'} worth ${m(rest.reduce((sum, r) => sum + (r.valueBase ?? 0), 0))} together.`)
    if (t.unvalued > 0) lines.push(`${t.unvalued} more position${t.unvalued === 1 ? ' has' : 's have'} no price or exchange rate yet and ${t.unvalued === 1 ? 'is' : 'are'} not in these totals.`)
    if (t.oldestPriceAt !== undefined) lines.push(`Oldest price used is from ${localISODate(new Date(t.oldestPriceAt))}.`)
  }

  const hiddenAccounts = new Set(store.accounts.filter((a) => a.hidden).map((a) => a.id))
  const schedules = (store.recurring ?? []).filter((p) => !hiddenAccounts.has(p.accountId))
  if (schedules.length) {
    const sums = recurringTotals({ ...store, recurring: schedules }, today)
    lines.push('', 'RECURRING INVESTMENTS (money put in on a schedule; what it bought is already in the holdings and net worth above)')
    // A plan in a currency with no exchange rate cannot be added to a total in the base one.
    const counted = countedIn(sums)
    const one = sums.unconverted === 1
    if (counted > 0) lines.push(`About ${m(sums.monthly)} a month across ${counted} running.`)
    if (sums.unconverted > 0) {
      lines.push(
        counted > 0
          ? `${sums.unconverted} more ${one ? 'is' : 'are'} running in a currency with no exchange rate to ${cur} yet, and ${one ? 'is' : 'are'} not in that figure.`
          : `${sums.unconverted} ${one ? 'is' : 'are'} running, in a currency with no exchange rate to ${cur} yet, so there is no monthly total.`,
      )
    }
    for (const p of schedules.slice(0, MAX_POSITIONS)) {
      // A plan's amounts are in the currency of what it buys, which need not be the base one.
      const own = (n: number) => (p.currency === cur ? m(n) : `${ownMoney(p.currency, n)} in ${p.currency}`)
      const status = recurringStatus(p, today)
      let line = `- ${p.kind === 'cash' ? p.name : (planHolding(store, p)?.name ?? p.name)}: ${own(amountOn(p, today))} ${everyLabel(p.frequency)}`
      if (p.stepUp) line += `, raised ${fmtNum(p.stepUp * 100, 1)}% a year`
      if (status !== 'active') line += `, ${status === 'paused' ? 'paused' : status === 'ended' ? 'ended' : 'not started yet'}`
      const f = planFigures(p, planUnitPrice(store, p), today)
      if (f.count > 0) {
        line += `, ${f.count} instalment${f.count === 1 ? '' : 's'} since ${f.first}, ${own(f.invested)} put in`
        // A fixed contribution has no market price, so nothing to say about what it is worth.
        if (p.kind !== 'cash' && f.value !== undefined) line += `, worth ${own(f.value)} now${f.gainPct !== undefined ? ` (${signedPct(f.gainPct)})` : ''}`
        if (p.kind !== 'cash' && f.annualized !== undefined) line += `, ${signedPct(f.annualized)} a year`
      }
      lines.push(line)
    }
    if (schedules.length > MAX_POSITIONS) lines.push(`- ${schedules.length - MAX_POSITIONS} more not listed.`)
  }

  const accts = store.accounts.filter((a) => !a.hidden)
  const byType = new Map<string, number>()
  for (const a of accts) byType.set(a.type, (byType.get(a.type) ?? 0) + 1)
  lines.push('', 'ACCOUNTS')
  lines.push([...byType.entries()].map(([k, v]) => `${v} ${k}`).join(', ') + '.')

  const watch = store.investing?.mfWatchlist ?? []
  if (watch.length) lines.push('', `Tracked mutual funds: ${watch.length} on the watchlist (details on the Mutual funds page).`)

  return lines.join('\n')
}

export const ASSISTANT_SYSTEM = [
  'You are the built-in finance assistant inside Munora, a private, local-first personal-finance app.',
  'You are given a snapshot of the user\'s own finances. Use it to answer concretely, with their real numbers, in their base currency.',
  'Be concise and practical. Prefer short paragraphs and tight bullet lists. Do not invent numbers that are not in the snapshot or the conversation; if something is not available, say so and suggest where in the app to find or add it.',
  'You can explain trends, compare periods, flag concentration or overspending, sketch budgets and savings math, and explain finance terms.',
  'You are not a licensed financial advisor. For personalized investment, tax or legal decisions, add a brief reminder to verify with a qualified professional. Never claim to place trades or move money; this app cannot.',
].join(' ')

/**
 * The part of a model's reply to show and to keep in the conversation. Reasoning
 * models wrap their working in <think> tags, and some local ones leak control tokens;
 * neither is the answer. Returns an empty string when nothing but reasoning came back.
 */
export function cleanReply(text: string): string {
  let out = text.replace(/<(think|thinking)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  // A closing tag left on its own: the reply began mid-thought, so all before it is reasoning.
  const closers = [...out.matchAll(/<\/(?:think|thinking)\s*>/gi)]
  const last = closers[closers.length - 1]
  if (last?.index !== undefined) out = out.slice(last.index + last[0].length)
  // An opening tag never closed: the reply was cut off while still reasoning.
  out = out.replace(/<(?:think|thinking)\b[^>]*>[\s\S]*$/i, '')
  return out.replace(/<\|[^|<>\s]{1,40}\|>/g, '').trim()
}

/** What the assistant page shows of a conversation. */
export interface ChatView {
  msgs: ChatMsg[]
  /** A question has been sent and its reply has not come back yet. */
  busy: boolean
  error: string | null
}

export const NO_ANSWER = 'The model replied without an answer. Try asking again, or pick another model in Settings.'

/** Only this many of the latest messages go to the model with a question, to bound the tokens. */
export const HISTORY_SENT = 12

/**
 * One conversation with the model, kept out of the page component so that its rules
 * can be tested without rendering anything:
 *  - one question at a time, and a blank one is not a question;
 *  - only the answer is shown and kept, not a reasoning model's working;
 *  - a question that failed stays in the conversation, so it can be asked again;
 *  - a reply that comes back after the conversation was cleared, or after the page was
 *    left, belongs to nothing and is dropped instead of bringing the old conversation back.
 * `send` is given the messages to answer and resolves to the model's raw reply. `show`
 * is called with each new state of the conversation.
 */
export function createChat(send: (history: ChatMsg[]) => Promise<string>, show: (view: ChatView) => void) {
  let view: ChatView = { msgs: [], busy: false, error: null }
  // Counts questions. Clearing or stopping moves it on, which is what orphans a reply
  // that is still on its way.
  let turn = 0
  const set = (next: ChatView) => {
    view = next
    show(next)
  }
  const answer = async (mine: number, history: ChatMsg[]) => {
    try {
      const reply = cleanReply(await send(history.slice(-HISTORY_SENT)))
      if (mine !== turn) return
      if (reply) set({ msgs: [...history, { role: 'assistant', content: reply }], busy: false, error: null })
      else set({ msgs: history, busy: false, error: NO_ANSWER })
    } catch (e) {
      if (mine === turn) set({ msgs: history, busy: false, error: e instanceof Error ? e.message : String(e) })
    }
  }
  return {
    /** Ask a question. False when it was not taken: it is blank, or a reply is still awaited. */
    ask(question: string): boolean {
      const text = question.trim()
      if (!text || view.busy) return false
      const mine = ++turn
      const history: ChatMsg[] = [...view.msgs, { role: 'user', content: text }]
      set({ msgs: history, busy: true, error: null })
      void answer(mine, history)
      return true
    },
    /** Start over with an empty conversation. */
    clear() {
      turn++
      set({ msgs: [], busy: false, error: null })
    },
    /** Stop waiting for a reply because the page is going away. What was said is kept. */
    stop() {
      turn++
      if (view.busy) set({ ...view, busy: false })
    },
  }
}

export const SUGGESTED_PROMPTS = [
  'How am I doing this year?',
  'Where is most of my money going?',
  'How can I improve my savings rate?',
  'Which expenses look unusually high?',
  'Explain my net worth in plain terms.',
  'Build me a simple monthly budget.',
]
