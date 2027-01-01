import { useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { CalendarClock, ChartCandlestick, CreditCard, HandCoins, Home, Landmark, Pencil, Plus, Target } from 'lucide-react'
import type { Account, AccountType, Holding, RecurringInvestment } from '../lib/types'
import { DEFAULT_PROFILE_ID } from '../lib/types'
import { useStore, useStoreCtx } from '../lib/store'
import { useProfileScope, useScopedStore } from '../lib/profiles'
import { accountBalanceOn } from '../lib/selectors'
import { addAccountAsIs, addPropertyAsIs, position } from '../lib/position'
import { amountOn, everyLabel, nextDue, planHolding, recurringStatus } from '../lib/recurring'
import { HOLDING_ACCOUNT_TYPES } from '../lib/holdings'
import { CURRENCIES } from '../lib/constants'
import { inSentence, term } from '../lib/terms'
import { vehicle, vehicleLabel, vehiclesForRegion } from '../lib/vehicles'
import { fmtDay, fmtMoney, fmtMoneyIn } from '../lib/format'
import { todayISO } from '../lib/dates'
import { StatCard } from '../components/ui'
import HoldingDrawer from '../components/HoldingDrawer'
import RecurringDrawer from '../components/RecurringDrawer'

// One place to enter the household's position as it stands today: what is in the bank,
// what is owed, what is invested and how it is added to, and what is owned. Nothing
// here needs a statement or any history.

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

/** A typed amount: blank, a number, or something that is not one. */
function readAmount(text: string): { blank: boolean; value: number; ok: boolean } {
  const trimmed = text.trim()
  if (trimmed === '') return { blank: true, value: 0, ok: true }
  const value = Number(trimmed)
  return { blank: false, value, ok: Number.isFinite(value) }
}

interface Entry {
  /** Who the new record belongs to. */
  profileId: string
  /** The currency the amounts are typed in. */
  currency: string
}

function Section({ icon, color, title, summary, hint, children }: { icon: ReactNode; color: string; title: string; summary?: ReactNode; hint: ReactNode; children: ReactNode }) {
  return (
    <div className="card setup-section">
      <div className="card-title">
        <span className="typechip" style={{ background: color }} aria-hidden="true">
          {icon}
        </span>
        <span className="grow">{title}</span>
        {summary && <span className="small muted setup-summary">{summary}</span>}
      </div>
      <p className="card-sub">{hint}</p>
      {children}
    </div>
  )
}

function AccountRows({ accounts, extra, actions }: { accounts: Account[]; extra?: (a: Account) => string | undefined; actions?: (a: Account) => ReactNode }) {
  const store = useStore()
  const today = todayISO()
  if (accounts.length === 0) return null
  return (
    <div className="setup-rows">
      {accounts.map((a) => {
        const foreign = a.currency && a.currency !== store.settings.currencyCode
        // An account named after what it is ("PPF") does not need to be told twice.
        const kind = vehicleLabel(a.subtype)
        const sub = [kind === a.name ? '' : kind, a.institution, a.interestRate ? `${a.interestRate}%` : '', foreign ? a.currency : '', extra?.(a)].filter(Boolean).join(' · ')
        const balance = accountBalanceOn(store, a, today)
        return (
          <div className="acctrow" key={a.id}>
            <span className="grow">
              <div className="a-name">{a.name}</div>
              {sub && <div className="a-sub">{sub}</div>}
            </span>
            {actions?.(a)}
            <span className="a-bal">{fmtMoneyIn(a.currency, Math.abs(balance) === 0 ? 0 : a.type === 'credit' || a.type === 'loan' ? -balance : balance)}</span>
            <Link className="iconbtn" to={`/accounts?edit=${a.id}`} title={`Edit or delete ${a.name}`} aria-label={`Edit or delete ${a.name}`}>
              <Pencil size={15} />
            </Link>
          </div>
        )
      })}
    </div>
  )
}

/** The line under "Investing each month": how many plans the figure covers, and how many it cannot. */
function investingNote(counted: number, unconverted: number): string {
  const waiting = unconverted > 0 ? `${unconverted}${counted > 0 ? ' more' : ''} without an exchange rate yet` : ''
  if (counted === 0) return waiting || 'nothing recorded yet'
  return [`across ${plural(counted, 'recurring investment')}`, waiting].filter(Boolean).join(', ')
}

/** The shared shell of the small add forms: fields in a wrapping grid, one button, one line for a problem. */
function QuickForm({ onSubmit, problem, button, disabled, children }: { onSubmit: () => void; problem: string; button: string; disabled: boolean; children: ReactNode }) {
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!disabled) onSubmit()
  }
  return (
    <form className="quick-add" onSubmit={submit} noValidate>
      {children}
      <div className="field quick-add-go">
        <button type="submit" className="btn primary" disabled={disabled}>
          <Plus /> {button}
        </button>
      </div>
      {problem && (
        <div className="small red quick-add-problem" role="alert">
          {problem}
        </div>
      )}
    </form>
  )
}

/** The kinds a bank account can be here. Each is also the catalogue entry the account is filed under. */
const BANK_KINDS: AccountType[] = ['checking', 'savings', 'cash']

function BankForm({ entry }: { entry: Entry }) {
  const { mutate } = useStoreCtx()
  const id = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [type, setType] = useState<AccountType>('checking')
  const [balance, setBalance] = useState('')
  const amount = readAmount(balance)
  const problem = amount.ok ? '' : 'The balance is not a number.'

  const add = () => {
    mutate((d) => void addAccountAsIs(d, { name, type, subtype: type, amount: amount.value, ...entry }))
    setName('')
    setBalance('')
    nameRef.current?.focus()
  }

  return (
    <QuickForm onSubmit={add} problem={problem} button="Add" disabled={!name.trim() || !!problem}>
      <div className="field">
        <label htmlFor={`${id}-name`}>Name</label>
        <input id={`${id}-name`} ref={nameRef} className="control" value={name} onChange={(e) => setName(e.target.value)} placeholder="Salary account" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-type`}>Kind</label>
        <select id={`${id}-type`} className="control" value={type} onChange={(e) => setType(e.target.value as AccountType)}>
          {BANK_KINDS.map((k) => (
            <option key={k} value={k}>{vehicleLabel(k)}</option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-balance`}>Balance today ({entry.currency})</label>
        <input id={`${id}-balance`} className="control" type="number" inputMode="decimal" step="any" value={balance} onChange={(e) => setBalance(e.target.value)} placeholder="0" />
      </div>
    </QuickForm>
  )
}

function CardForm({ entry }: { entry: Entry }) {
  const { mutate } = useStoreCtx()
  const id = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [owed, setOwed] = useState('')
  const amount = readAmount(owed)
  const problem = amount.ok ? '' : 'The amount owed is not a number.'

  const add = () => {
    mutate((d) => void addAccountAsIs(d, { name, type: 'credit', subtype: 'credit_card', amount: amount.value, ...entry }))
    setName('')
    setOwed('')
    nameRef.current?.focus()
  }

  return (
    <QuickForm onSubmit={add} problem={problem} button="Add" disabled={!name.trim() || !!problem}>
      <div className="field">
        <label htmlFor={`${id}-name`}>Card</label>
        <input id={`${id}-name`} ref={nameRef} className="control" value={name} onChange={(e) => setName(e.target.value)} placeholder="Travel card" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-owed`}>Owed today ({entry.currency})</label>
        <input id={`${id}-owed`} className="control" type="number" inputMode="decimal" step="any" value={owed} onChange={(e) => setOwed(e.target.value)} placeholder="0" />
      </div>
    </QuickForm>
  )
}

function LoanForm({ entry }: { entry: Entry }) {
  const { mutate } = useStoreCtx()
  const id = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [owed, setOwed] = useState('')
  const [rate, setRate] = useState('')
  const [borrowed, setBorrowed] = useState('')
  const amount = readAmount(owed)
  const rateIn = readAmount(rate)
  const borrowedIn = readAmount(borrowed)
  const problem = !amount.ok
    ? 'The amount owed is not a number.'
    : !amount.blank && amount.value < 0
      ? 'Type what is owed as a positive figure.'
      : !rateIn.ok || rateIn.value < 0 || rateIn.value > 100
        ? 'The interest rate should be between 0 and 100.'
        : !borrowedIn.ok || (!borrowedIn.blank && borrowedIn.value <= 0)
          ? 'The amount borrowed should be above zero.'
          : ''

  const add = () => {
    mutate(
      (d) =>
        void addAccountAsIs(d, {
          name,
          type: 'loan',
          amount: amount.value,
          interestRate: rateIn.blank ? undefined : rateIn.value,
          originalPrincipal: borrowedIn.blank ? undefined : borrowedIn.value,
          ...entry,
        }),
    )
    setName('')
    setOwed('')
    setRate('')
    setBorrowed('')
    nameRef.current?.focus()
  }

  return (
    <QuickForm onSubmit={add} problem={problem} button="Add" disabled={!name.trim() || amount.blank || !!problem}>
      <div className="field">
        <label htmlFor={`${id}-name`}>Loan</label>
        <input id={`${id}-name`} ref={nameRef} className="control" value={name} onChange={(e) => setName(e.target.value)} placeholder="Home loan" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-owed`}>Owed today ({entry.currency})</label>
        <input id={`${id}-owed`} className="control" type="number" inputMode="decimal" min="0" step="any" value={owed} onChange={(e) => setOwed(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-rate`}>Interest rate, % a year</label>
        <input id={`${id}-rate`} className="control" type="number" inputMode="decimal" min="0" max="100" step="any" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="Optional" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-borrowed`}>Borrowed at the start</label>
        <input id={`${id}-borrowed`} className="control" type="number" inputMode="decimal" min="0" step="any" value={borrowed} onChange={(e) => setBorrowed(e.target.value)} placeholder="Optional" />
      </div>
    </QuickForm>
  )
}

function InvestForm({ entry, region }: { entry: Entry; region: string }) {
  const { mutate } = useStoreCtx()
  const id = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const lists = vehiclesForRegion(region)
  const holds = (type: AccountType) => HOLDING_ACCOUNT_TYPES.includes(type)
  const inRegion = lists.region.filter((v) => holds(v.type))
  const elsewhere = lists.other.filter((v) => holds(v.type))
  const [key, setKey] = useState(inRegion[0]?.key ?? 'brokerage')
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const amount = readAmount(value)
  const picked = vehicle(key)
  const problem = !amount.ok ? 'The value is not a number.' : amount.value < 0 ? 'The value cannot be below zero.' : ''

  const add = () => {
    if (!picked) return
    mutate((d) => void addAccountAsIs(d, { name: name.trim() || picked.label, type: picked.type, subtype: picked.key, amount: amount.value, ...entry }))
    setName('')
    setValue('')
    nameRef.current?.focus()
  }

  return (
    <QuickForm onSubmit={add} problem={problem} button="Add" disabled={!picked || !!problem}>
      <div className="field">
        <label htmlFor={`${id}-kind`}>What it is</label>
        <select id={`${id}-kind`} className="control" value={key} onChange={(e) => setKey(e.target.value)}>
          {inRegion.map((v) => (
            <option key={v.key} value={v.key}>{v.label}</option>
          ))}
          {elsewhere.length > 0 && (
            <optgroup label="Other regions">
              {elsewhere.map((v) => (
                <option key={v.key} value={v.key}>{v.label}</option>
              ))}
            </optgroup>
          )}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-name`}>Name</label>
        <input id={`${id}-name`} ref={nameRef} className="control" value={name} onChange={(e) => setName(e.target.value)} placeholder={picked?.label ?? ''} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-value`}>Worth today ({entry.currency})</label>
        <input id={`${id}-value`} className="control" type="number" inputMode="decimal" min="0" step="any" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Blank to list holdings" />
      </div>
    </QuickForm>
  )
}

function PropertyForm({ entry, loans }: { entry: Entry; loans: Account[] }) {
  const { mutate } = useStoreCtx()
  const id = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [worth, setWorth] = useState('')
  const [loanId, setLoanId] = useState('')
  const amount = readAmount(worth)
  const problem = !amount.ok ? 'The value is not a number.' : !amount.blank && amount.value <= 0 ? 'The value should be above zero.' : ''
  // A loan removed elsewhere while this form is open is no longer an option.
  const linked = loans.some((l) => l.id === loanId) ? loanId : ''

  const add = () => {
    mutate((d) => void addPropertyAsIs(d, { name, value: amount.value, mortgageAccountId: linked || undefined, ...entry }))
    setName('')
    setWorth('')
    setLoanId('')
    nameRef.current?.focus()
  }

  return (
    <QuickForm onSubmit={add} problem={problem} button="Add" disabled={!name.trim() || amount.blank || !!problem}>
      <div className="field">
        <label htmlFor={`${id}-name`}>Property</label>
        <input id={`${id}-name`} ref={nameRef} className="control" value={name} onChange={(e) => setName(e.target.value)} placeholder="Home" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-worth`}>Worth today ({entry.currency})</label>
        <input id={`${id}-worth`} className="control" type="number" inputMode="decimal" min="0" step="any" value={worth} onChange={(e) => setWorth(e.target.value)} />
      </div>
      {loans.length > 0 && (
        <div className="field">
          <label htmlFor={`${id}-loan`}>Loan against it</label>
          <select id={`${id}-loan`} className="control" value={linked} onChange={(e) => setLoanId(e.target.value)}>
            <option value="">None</option>
            {loans.map((l) => (
              <option key={l.id} value={l.id}>{l.name}</option>
            ))}
          </select>
        </div>
      )}
    </QuickForm>
  )
}

export default function SetupPage() {
  const base = useStore()
  const store = useScopedStore()
  const { scope } = useProfileScope()
  const today = todayISO()
  const baseCurrency = base.settings.currencyCode

  const [person, setPerson] = useState(DEFAULT_PROFILE_ID)
  const [typedCurrency, setTypedCurrency] = useState('')
  const [holdingFor, setHoldingFor] = useState<{ holding: Holding | null; accountId?: string } | null>(null)
  const [planFor, setPlanFor] = useState<{ plan: RecurringInvestment | null; accountId?: string } | null>(null)

  // While one person's view is open, what is added belongs to that person.
  const profileId = scope !== 'all' ? scope : base.profiles.some((p) => p.id === person) ? person : DEFAULT_PROFILE_ID
  const currency = typedCurrency || baseCurrency
  const entry: Entry = { profileId, currency }

  const figures = position(store, today)
  const of = (...types: AccountType[]) => store.accounts.filter((a) => types.includes(a.type))
  const banks = of('checking', 'savings', 'cash')
  const cards = of('credit')
  const loans = of('loan')
  const invested = of('investment', 'retirement')
  const holdings = store.holdings ?? []
  const plans = store.recurring ?? []
  const goals = store.plans ?? []
  const secured = new Set(store.properties.map((p) => p.mortgageAccountId).filter(Boolean))
  const freeLoans = loans.filter((l) => !secured.has(l.id) && (l.profileId ?? DEFAULT_PROFILE_ID) === profileId)
  const sum = (accounts: Account[]) => accounts.length

  const planName = (p: RecurringInvestment) => (p.kind === 'cash' ? p.name : (planHolding(store, p)?.name ?? p.name))

  return (
    <>
      <div className="card">
        <div className="card-title">Where you stand today</div>
        <p className="card-sub" style={{ marginBottom: 0 }}>
          Enter what you have and what you owe as of today. No statements and no history are needed: each figure is recorded as of today, and anything you import later for earlier dates leaves it as it is. Fill in what applies and skip the rest.
        </p>
        <div className="row wrap setup-entry">
          {scope === 'all' && base.profiles.length > 1 && (
            <div className="field">
              <label htmlFor="setup-person">Adding for</label>
              <select id="setup-person" className="control" value={profileId} onChange={(e) => setPerson(e.target.value)}>
                {base.profiles.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="setup-currency">Amounts typed in</label>
            <select id="setup-currency" className="control" value={currency} onChange={(e) => setTypedCurrency(e.target.value === baseCurrency ? '' : e.target.value)}>
              {[...new Set([baseCurrency, ...CURRENCIES])].map((c) => (
                <option key={c} value={c}>{c}{c === baseCurrency ? ' (your currency)' : ''}</option>
              ))}
            </select>
          </div>
        </div>
      </div>

      <div className="stat-grid">
        <StatCard label="You have" value={fmtMoney(figures.assets, 0)} />
        <StatCard label="You owe" value={fmtMoney(figures.debts, 0)} />
        <StatCard label="Net worth" value={fmtMoney(figures.netWorth, 0)} valueClass={figures.netWorth < 0 ? 'red' : undefined} />
        <StatCard label="Investing each month" value={fmtMoney(figures.investedMonthly, 0)} sub={investingNote(figures.running - figures.unconverted, figures.unconverted)} />
      </div>

      <Section icon={<Landmark size={15} />} color="#F59E0B" title="Bank accounts and cash" summary={sum(banks) > 0 ? plural(banks.length, 'account') : undefined} hint="The balance each account shows today. From here on it moves with the transactions you add or import.">
        <AccountRows accounts={banks} />
        <BankForm entry={entry} />
      </Section>

      <Section icon={<CreditCard size={15} />} color="#EC4899" title="Credit cards" summary={sum(cards) > 0 ? plural(cards.length, 'card') : undefined} hint="What each card owes today. Leave it at zero for a card that is paid off.">
        <AccountRows accounts={cards} />
        <CardForm entry={entry} />
      </Section>

      <Section icon={<HandCoins size={15} />} color="#EF4444" title="Loans" summary={sum(loans) > 0 ? plural(loans.length, 'loan') : undefined} hint="The outstanding amount on each loan. With the rate and the amount borrowed, the Loans page shows how far along it is.">
        <AccountRows accounts={loans} />
        <LoanForm entry={entry} />
      </Section>

      <Section
        icon={<ChartCandlestick size={15} />}
        color="#14B8A6"
        title="Investments and retirement"
        summary={sum(invested) > 0 ? plural(invested.length, 'account') : undefined}
        hint="Add each account with what it is worth today. Or leave the value blank and list what is in it: shares, funds, coins and gold are then priced live and the account's value follows them."
      >
        <AccountRows
          accounts={invested}
          extra={(a) => {
            const count = holdings.filter((h) => h.accountId === a.id).length
            return count > 0 ? plural(count, 'holding') : undefined
          }}
          actions={(a) => (
            <span className="setup-actions">
              <button type="button" className="btn small" onClick={() => setHoldingFor({ holding: null, accountId: a.id })}>
                <Plus /> Holding
              </button>
              <button type="button" className="btn small" onClick={() => setPlanFor({ plan: null, accountId: a.id })}>
                <CalendarClock /> {term('recurringOne') === 'SIP' ? 'SIP' : 'Recurring'}
              </button>
            </span>
          )}
        />
        <InvestForm entry={entry} region={base.settings.region ?? 'US'} />
      </Section>

      <Section
        icon={<CalendarClock size={15} />}
        color="#8B5CF6"
        title={`How you invest: ${inSentence(term('recurring'))}`}
        summary={plans.length > 0 ? `${fmtMoney(figures.investedMonthly, 0)} a month` : undefined}
        hint="What you put in on a schedule, and how often: a SIP, an auto-invest order, a payroll or provident-fund contribution. Each instalment is priced on its day and added to the holding, so the picture stays current without retyping it."
      >
        {plans.length > 0 && (
          <div className="setup-rows">
            {plans.map((p) => {
              const status = recurringStatus(p, today)
              const next = nextDue(p, today)
              const account = store.accounts.find((a) => a.id === p.accountId)
              return (
                <div className="acctrow" key={p.id}>
                  <span className="grow">
                    <div className="a-name">{planName(p)}</div>
                    <div className="a-sub">{[account?.name, status === 'paused' ? 'Paused' : status === 'ended' ? 'Ended' : next ? `next ${fmtDay(next)}` : ''].filter(Boolean).join(' · ')}</div>
                  </span>
                  <span className="a-bal">
                    {fmtMoneyIn(p.currency, amountOn(p, today))}
                    <div className="a-sub">{everyLabel(p.frequency)}</div>
                  </span>
                  <button type="button" className="iconbtn" title={`Edit the ${term('recurringOne')} into ${planName(p)}`} aria-label={`Edit the ${term('recurringOne')} into ${planName(p)}`} onClick={() => setPlanFor({ plan: p })}>
                    <Pencil size={15} />
                  </button>
                </div>
              )
            })}
          </div>
        )}
        <div className="row" style={{ marginTop: 12 }}>
          <button type="button" className="btn primary" onClick={() => setPlanFor({ plan: null })}>
            <Plus /> Add {term('recurringOne')}
          </button>
          {invested.length === 0 && <span className="small muted">Add an investment or retirement account above first.</span>}
        </div>
      </Section>

      <Section
        icon={<Home size={15} />}
        color="#3B82F6"
        title="Property"
        summary={store.properties.length > 0 ? plural(store.properties.length, 'property', 'properties') : undefined}
        hint="What each property would sell for today. Link the loan against it and its page shows the equity; the purchase price and running costs can be added there."
      >
        {store.properties.length > 0 && (
          <div className="setup-rows">
            {store.properties.map((p) => {
              const valuation = store.accounts.find((a) => a.id === p.valuationAccountId)
              const mortgage = store.accounts.find((a) => a.id === p.mortgageAccountId)
              return (
                <div className="acctrow" key={p.id}>
                  <span className="grow">
                    <div className="a-name">{p.name}</div>
                    {mortgage && <div className="a-sub">Loan: {mortgage.name}</div>}
                  </span>
                  <span className="a-bal">{valuation ? fmtMoneyIn(valuation.currency, accountBalanceOn(store, valuation, today)) : ''}</span>
                  <Link className="iconbtn" to={`/property/${p.id}`} title={`Open ${p.name}`} aria-label={`Open ${p.name}`}>
                    <Pencil size={15} />
                  </Link>
                </div>
              )
            })}
          </div>
        )}
        <PropertyForm entry={entry} loans={freeLoans} />
      </Section>

      <Section
        icon={<Target size={15} />}
        color="#0EA5E9"
        title="Goals"
        summary={goals.length > 0 ? plural(goals.length, 'goal') : undefined}
        hint="What the money is for: retirement, a home, a child's education. A goal counts the accounts you link to it and shows whether what you invest each month gets you there."
      >
        <div className="row">
          <Link className="btn" to="/planning">
            <Target /> {goals.length > 0 ? 'Open Planning' : 'Set a goal'}
          </Link>
        </div>
      </Section>

      <div className="card">
        <div className="card-title">What next</div>
        <p className="card-sub" style={{ marginBottom: 12 }}>
          This page stays here: come back whenever something changes. To see where the money goes month to month, bring in a bank or card statement.
        </p>
        <div className="row wrap">
          <Link className="btn" to="/networth">See net worth</Link>
          <Link className="btn" to="/investments">Open Investments</Link>
          <Link className="btn" to="/import">Import a statement</Link>
        </div>
      </div>

      {holdingFor && <HoldingDrawer holding={holdingFor.holding} defaultAccountId={holdingFor.accountId} onClose={() => setHoldingFor(null)} />}
      {planFor && <RecurringDrawer plan={planFor.plan} defaultAccountId={planFor.accountId} onClose={() => setPlanFor(null)} />}
    </>
  )
}
