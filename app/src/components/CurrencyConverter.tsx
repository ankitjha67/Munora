import { useEffect, useMemo, useState } from 'react'
import { ArrowLeftRight, RefreshCw } from 'lucide-react'
import { useStore, useStoreCtx } from '../lib/store'
import { CURRENCIES } from '../lib/constants'
import { fxRate, fxStale } from '../lib/fx'
import { fetchFxHistory, hasFxHistory } from '../lib/fxHistory'
import type { FxPoint, FxRange } from '../lib/fxHistory'
import { holdingCurrencies } from '../lib/holdings'
import { fmtDateTime, fmtDay, fmtMoneyIn, fmtPriceIn } from '../lib/format'
import { Seg } from './ui'
import { SeriesChart } from './charts'

const RANGES: { key: FxRange; label: string }[] = [
  { key: '1m', label: '1M' },
  { key: '6m', label: '6M' },
  { key: '1y', label: '1Y' },
  { key: '5y', label: '5Y' },
]

/** A rate reads best at four or five significant figures whatever its size. */
const rateText = (r: number) => (r >= 1000 ? r.toFixed(2) : r >= 1 ? r.toFixed(4) : r.toPrecision(4))
const signedPct = (x: number) => `${x > 0 ? '+' : ''}${(x * 100).toFixed(2)}%`
/** Two decimals lose a small result entirely (1 rupee is about a cent), so small amounts keep more. */
const amountText = (code: string, n: number) => (Math.abs(n) > 0 && Math.abs(n) < 1 ? fmtPriceIn(code, n) : fmtMoneyIn(code, n))

/** Convert between any two currencies at the saved live rate, with the rate's history. */
export function CurrencyConverter() {
  const store = useStore()
  const { refreshFx } = useStoreCtx()
  const base = store.settings.currencyCode
  const fx = store.fx

  // Currencies the household actually uses come first, then the common ones, then the rest.
  const codes = useMemo(() => {
    const used = [base, ...store.accounts.map((a) => a.currency).filter((c): c is string => !!c), ...holdingCurrencies(store)]
    const rest = Object.keys(fx?.rates ?? {}).sort()
    return [...new Set([...used, ...CURRENCIES, ...rest])].filter((c) => !fx || fx.rates[c] !== undefined || c === base)
  }, [store, base, fx])

  const [from, setFrom] = useState(base)
  const [to, setTo] = useState(() => codes.find((c) => c !== base) ?? (base === 'USD' ? 'EUR' : 'USD'))
  const [amountInput, setAmountInput] = useState('100')
  const [range, setRange] = useState<FxRange>('1y')
  const [history, setHistory] = useState<FxPoint[] | null>(null)
  const [historyError, setHistoryError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)

  const rate = fxRate(from, to, fx)
  const amount = Number(amountInput)
  const valid = amountInput.trim() !== '' && Number.isFinite(amount)
  const canChart = from !== to && hasFxHistory(from, to)

  useEffect(() => {
    if (!canChart) {
      setHistory(null)
      setHistoryError('')
      return
    }
    // A reply for a pair chosen earlier must never replace the current one.
    let alive = true
    setHistory(null)
    setHistoryError('')
    fetchFxHistory(from, to, range)
      .then((p) => {
        if (alive) setHistory(p)
      })
      .catch((e: unknown) => {
        if (alive) setHistoryError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      alive = false
    }
  }, [from, to, range, canChart, attempt])

  const stats = useMemo(() => {
    if (!history || history.length < 2) return null
    let high = history[0]
    let low = history[0]
    for (const p of history) {
      if (p.rate > high.rate) high = p
      if (p.rate < low.rate) low = p
    }
    const first = history[0]
    const last = history[history.length - 1]
    return { first, last, high, low, change: last.rate / first.rate - 1 }
  }, [history])

  const doRefresh = async () => {
    setRefreshing(true)
    setRefreshFailed(false)
    const ok = await refreshFx()
    setRefreshing(false)
    setRefreshFailed(!ok)
  }

  const fetched = !!fx && fx.fetchedAt > 0

  return (
    <div className="card">
      <div className="card-title">
        <span className="grow">Currency converter</span>
        <button className="btn small" onClick={() => void doRefresh()} disabled={refreshing}>
          <RefreshCw /> {refreshing ? 'Fetching…' : 'Refresh rates'}
        </button>
      </div>
      <div className="row wrap" style={{ alignItems: 'flex-end', gap: 10 }}>
        <div className="field mt0" style={{ flex: '1 1 130px' }}>
          <label htmlFor="conv-amount">Amount</label>
          <input id="conv-amount" className="control" type="number" step="any" inputMode="decimal" value={amountInput} onChange={(e) => setAmountInput(e.target.value)} />
        </div>
        <div className="field mt0" style={{ flex: '1 1 110px' }}>
          <label htmlFor="conv-from">From</label>
          <select id="conv-from" className="control" value={from} onChange={(e) => setFrom(e.target.value)}>
            {codes.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </div>
        <button
          className="iconbtn"
          title="Swap the two currencies"
          aria-label="Swap the two currencies"
          style={{ marginBottom: 6 }}
          onClick={() => {
            setFrom(to)
            setTo(from)
          }}
        >
          <ArrowLeftRight />
        </button>
        <div className="field mt0" style={{ flex: '1 1 110px' }}>
          <label htmlFor="conv-to">To</label>
          <select id="conv-to" className="control" value={to} onChange={(e) => setTo(e.target.value)}>
            {codes.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </div>
      </div>

      <div style={{ marginTop: 14 }}>
        {rate === undefined ? (
          <div className="small red">No saved rate links {from} and {to} yet. Refresh the rates while online.</div>
        ) : (
          <>
            <div style={{ fontSize: 22, fontWeight: 650 }} className="num">
              {valid ? `${amountText(from, amount)} = ${amountText(to, amount * rate)}` : 'Enter an amount'}
            </div>
            <div className="small muted">
              1 {from} = {rateText(rate)} {to}
              {from !== to && `, 1 ${to} = ${rateText(1 / rate)} ${from}`}.{' '}
              {fetched ? `Rates updated ${fmtDateTime(fx.fetchedAt)}${fxStale(fx) ? ', more than 12 hours ago' : ''}.` : 'These are the approximate rates built into the app: refresh for live ones.'}
            </div>
          </>
        )}
        {refreshFailed && <div className="small red" style={{ marginTop: 4 }}>Could not fetch new rates. Check your internet connection; the saved rates are still shown.</div>}
      </div>

      {from !== to && (
        <div style={{ marginTop: 16 }}>
          <div className="row between wrap" style={{ marginBottom: 8 }}>
            <b className="small">
              {from} to {to} over time
            </b>
            {canChart && <Seg options={RANGES} value={range} onChange={setRange} />}
          </div>
          {!canChart ? (
            <p className="small muted" style={{ margin: 0 }}>
              Rate history is published by the European Central Bank for 30 major currencies, and {hasFxHistory(from, from) ? to : from} is not one of them. The conversion above still uses the live
              rate.
            </p>
          ) : historyError ? (
            <div className="notice error">
              <span>The rate history could not be loaded: {historyError}</span>
              <button className="btn small" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
            </div>
          ) : history === null ? (
            <div className="small muted" style={{ height: 200, display: 'grid', placeItems: 'center' }}>
              Loading rate history…
            </div>
          ) : (
            <>
              <SeriesChart points={history.map((p) => ({ date: p.date, value: p.rate }))} label={`1 ${from} in ${to}`} formatValue={rateText} daily={range === '1m' || range === '6m'} height={200} />
              {stats && (
                <div className="small muted" style={{ marginTop: 8 }}>
                  <span className={stats.change === 0 ? '' : stats.change > 0 ? 'green' : 'red'}>{signedPct(stats.change)}</span> since {fmtDay(stats.first.date)}. High {rateText(stats.high.rate)} on{' '}
                  {fmtDay(stats.high.date)}, low {rateText(stats.low.rate)} on {fmtDay(stats.low.date)}. European Central Bank reference rates, business days only.
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
