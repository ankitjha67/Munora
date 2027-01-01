import { useMemo, useState } from 'react'
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine } from 'recharts'
import { useScopedStore } from '../lib/profiles'
import { useStoreCtx } from '../lib/store'
import { accountBalanceOn, assetsLiabilities, balanceToBase, dataStart, totals } from '../lib/selectors'
import { computeFire, DEFAULT_REAL_RETURN, DEFAULT_WITHDRAWAL_RATE, projectSeries } from '../lib/fire'
import { todayISO, trailingYear } from '../lib/dates'
import { fmtCompact, fmtMoney, fmtPct, percentInput } from '../lib/format'
import { roundMoney } from '../lib/money'
import { chartTooltipStyle, tv } from '../components/charts'
import type { TooltipValue } from '../components/charts'
import { CommitInput, StatCard, Seg } from '../components/ui'
import GoalsPage from './Goals'

const INVESTABLE_TYPES = new Set(['investment', 'retirement', 'savings', 'cash'])

/** "4%" or "3.5%": a rate people type to one decimal must read back the same way. */
const pct1 = (x: number) => fmtPct(x, 1, true)
/** The same figure as plain text for an input: "4", "3.5". */
const pctInput = (x: number) => percentInput(x, 2)

function FireView() {
  const store = useScopedStore()
  const { mutate } = useStoreCtx()
  const today = todayISO()

  // Income and spending are yearly rates. With less than a year of records the months
  // that exist are scaled up, rather than a quarter being read as a whole year.
  const window = useMemo(() => trailingYear(dataStart(store), today), [store, today])
  const actual = useMemo(() => {
    if (!window) return { income: 0, expense: 0 }
    const t = totals(store, window.range)
    const scale = 12 / window.months
    return { income: t.income * scale, expense: t.expense * scale }
  }, [store, window])
  const al = assetsLiabilities(store, today)

  const investable = useMemo(() => {
    let sum = 0
    for (const a of store.accounts) {
      if (a.hidden || !INVESTABLE_TYPES.has(a.type)) continue
      sum += balanceToBase(store, a, accountBalanceOn(store, a, today))
    }
    return sum
  }, [store, today])

  const withdrawalRate = store.settings.fireWithdrawalRate ?? DEFAULT_WITHDRAWAL_RATE
  const realReturn = store.settings.expectedReturn ?? DEFAULT_REAL_RETURN
  const currentAge = store.settings.currentAge
  const planned = store.settings.fireMonthlyExpenses !== undefined ? store.settings.fireMonthlyExpenses * 12 : undefined
  const annualExpenses = planned ?? actual.expense
  const netWorth = al.assets - al.liabilities

  const fire = computeFire({
    annualExpenses,
    annualIncome: actual.income,
    // What is saved today depends on what is spent today, whatever the plan for later.
    annualSavings: actual.income - actual.expense,
    investable,
    withdrawalRate,
    realReturn,
    currentAge,
  })
  const known = fire.status !== 'no-spending'

  const series = useMemo(() => {
    const years = fire.yearsToFire ?? 30
    return projectSeries(investable, fire.annualSavings, realReturn, Math.max(5, Math.min(50, years + 3)))
  }, [investable, fire.annualSavings, realReturn, fire.yearsToFire])

  /** Save a planning figure. Empty clears it back to the default; anything out of range is ignored. */
  const setNum = (key: 'fireWithdrawalRate' | 'expectedReturn' | 'currentAge' | 'fireMonthlyExpenses', text: string, scale: number, ok: (n: number) => boolean) => {
    const n = Number(text)
    if (text !== '' && !(Number.isFinite(n) && ok(n))) return
    mutate((d) => {
      d.settings[key] = text === '' ? undefined : key === 'fireMonthlyExpenses' ? roundMoney(n * scale) : n * scale
    })
  }

  const basis = !window
    ? 'There is no income or spending recorded yet.'
    : window.months >= 12
      ? 'Income and spending come from your last 12 whole months.'
      : window.months >= 1
        ? `Income and spending are scaled up to a year from the ${window.months} whole month${window.months === 1 ? '' : 's'} recorded so far.`
        : 'Income and spending are scaled up to a year from this month so far, so treat them as a rough first guess.'

  const timeValue =
    fire.status === 'no-spending' ? 'Add spending' : fire.status === 'reached' ? 'Reached' : fire.status === 'out-of-reach' ? 'Out of reach' : `${fire.yearsToFire} yr`
  const timeSub =
    fire.status === 'no-spending'
      ? 'record or enter what you spend in a year'
      : fire.status === 'out-of-reach'
        ? 'not within 100 years at this saving and return'
        : fire.status === 'reached'
          ? 'your investable assets cover the number'
          : fire.targetAge
            ? `around age ${fire.targetAge}`
            : 'set your age below'

  return (
    <>
      <div className="stat-grid">
        <StatCard
          label="FIRE number"
          value={known ? fmtMoney(fire.fireNumber, 0) : 'n/a'}
          sub={known ? `${fmtMoney(annualExpenses, 0)} a year at a ${pct1(withdrawalRate)} withdrawal rate` : 'needs a yearly spending figure'}
        />
        <StatCard label="Investable assets" value={fmtMoney(investable, 0)} sub={known ? `${fmtPct(fire.progress)} of your number` : `net worth ${fmtMoney(netWorth, 0)}`} />
        <StatCard
          label="Savings rate"
          value={actual.income > 0 ? fmtPct(fire.savingsRate, 0) : 'n/a'}
          sub={actual.income > 0 ? `${fmtMoney(fire.annualSavings, 0)} saved a year` : 'no income recorded yet'}
        />
        <StatCard label="Time to independence" value={timeValue} sub={timeSub} valueClass={fire.status === 'reached' ? 'green' : ''} />
      </div>

      {known && (
        <div className="card">
          <div className="card-title">Progress to financial independence</div>
          <div className="meter" style={{ marginTop: 6 }}>
            <span style={{ width: `${Math.max(1, fire.progress * 100)}%` }} />
          </div>
          <div className="row between small muted" style={{ marginTop: 6 }}>
            <span>{fmtMoney(investable, 0)} investable</span>
            <span>{fmtMoney(fire.fireNumber, 0)}</span>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-title">Projected investable assets</div>
        <p className="card-sub">
          Assumes {fmtMoney(fire.annualSavings, 0)} saved each year growing at {pct1(realReturn)} a year after inflation, so every figure is in today's money.
          {known ? ' The line marks your FIRE number.' : ''}
        </p>
        <div style={{ height: 300 }}>
          <ResponsiveContainer>
            <AreaChart data={series} margin={{ top: 8, right: 8 }}>
              <defs>
                <linearGradient id="firefill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.22} />
                  <stop offset="100%" stopColor="var(--accent)" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} stroke="var(--border-soft)" />
              <XAxis dataKey="year" tickFormatter={(y) => `+${y}y`} tickLine={false} axisLine={false} />
              <YAxis tickFormatter={fmtCompact} tickLine={false} axisLine={false} width={62} />
              <Tooltip contentStyle={chartTooltipStyle} labelFormatter={(y) => `In ${y} years`} formatter={(v: TooltipValue) => [fmtMoney(tv(v), 0), 'Investable assets']} />
              {known && <ReferenceLine y={fire.fireNumber} stroke="var(--green)" strokeDasharray="5 4" />}
              <Area dataKey="value" stroke="var(--accent)" strokeWidth={2.5} fill="url(#firefill)" dot={false} />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="card">
        <div className="card-title">Assumptions</div>
        <div className="row wrap" style={{ gap: 16, alignItems: 'flex-start' }}>
          <div className="field mt0">
            <label htmlFor="fire-spend">Yearly spending once independent</label>
            <CommitInput
              id="fire-spend"
              type="number"
              min="0"
              inputMode="decimal"
              allowEmpty
              placeholder={actual.expense > 0 ? String(Math.round(actual.expense)) : 'e.g. 40000'}
              value={planned !== undefined ? String(Math.round(planned)) : ''}
              onCommit={(v) => setNum('fireMonthlyExpenses', v, 1 / 12, (n) => n > 0)}
            />
            <div className="small muted" style={{ marginTop: 4, maxWidth: 220 }}>
              {planned !== undefined ? 'Your own figure. Clear it to follow what you actually spend.' : 'Empty follows what you actually spend.'}
            </div>
          </div>
          <div className="field mt0">
            <label htmlFor="fire-wr">Withdrawal rate %</label>
            <CommitInput
              id="fire-wr"
              type="number"
              step="0.1"
              min="0.1"
              max="20"
              inputMode="decimal"
              allowEmpty
              placeholder={pctInput(DEFAULT_WITHDRAWAL_RATE)}
              value={store.settings.fireWithdrawalRate !== undefined ? pctInput(withdrawalRate) : ''}
              onCommit={(v) => setNum('fireWithdrawalRate', v, 0.01, (n) => n > 0 && n <= 20)}
            />
          </div>
          <div className="field mt0">
            <label htmlFor="fire-ret">Return after inflation %</label>
            <CommitInput
              id="fire-ret"
              type="number"
              step="0.1"
              min="-10"
              max="30"
              inputMode="decimal"
              allowEmpty
              placeholder={pctInput(DEFAULT_REAL_RETURN)}
              value={store.settings.expectedReturn !== undefined ? pctInput(realReturn) : ''}
              onCommit={(v) => setNum('expectedReturn', v, 0.01, (n) => n >= -10 && n <= 30)}
            />
            {store.settings.inflationRate !== undefined && (
              <div className="small muted" style={{ marginTop: 4, maxWidth: 220 }}>
                With {pct1(store.settings.inflationRate)} inflation that is about {pct1((1 + realReturn) * (1 + store.settings.inflationRate) - 1)} before inflation, which is what goals grow at.
              </div>
            )}
          </div>
          <div className="field mt0">
            <label htmlFor="fire-age">Your age</label>
            <CommitInput
              id="fire-age"
              type="number"
              min="1"
              max="120"
              inputMode="numeric"
              allowEmpty
              value={currentAge !== undefined ? String(currentAge) : ''}
              onCommit={(v) => setNum('currentAge', v, 1, (n) => Number.isInteger(n) && n >= 1 && n <= 120)}
            />
          </div>
        </div>
        <p className="small muted" style={{ marginBottom: 0 }}>
          {basis} Investable assets count savings, cash, investments and retirement accounts and leave out property and what you owe; your net worth is {fmtMoney(netWorth, 0)}. These
          projections are estimates, not financial advice.
        </p>
      </div>
    </>
  )
}

/**
 * Planning has two halves: concrete goals with their own funding and deadlines,
 * and the long-range financial-independence projection.
 */
export default function PlanningPage() {
  const [tab, setTab] = useState<'goals' | 'fire'>('goals')
  return (
    <>
      <Seg
        options={[
          { key: 'goals', label: 'Goals' },
          { key: 'fire', label: 'Financial independence' },
        ]}
        value={tab}
        onChange={setTab}
      />
      {tab === 'goals' ? <GoalsPage /> : <FireView />}
    </>
  )
}
