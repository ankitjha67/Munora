import { useEffect, useMemo, useState } from 'react'
import type { PricedKind } from '../lib/types'
import { fetchHistory, fetchQuotes, maxHistoryRange, quoteKey, SOURCE_LABEL } from '../lib/quotes'
import type { HistoryRange, PricePoint, Quote } from '../lib/quotes'
import { lumpSum, monthlyPlan, rangeStats } from '../lib/backtest'
import { fmtDay, fmtMoneyIn, fmtPriceIn } from '../lib/format'
import { Modal, Seg } from './ui'
import { SeriesChart } from './charts'

export interface ChartTarget {
  kind: PricedKind
  symbol: string
  name: string
  ticker?: string
  /** Known for a holding; looked up from the feed otherwise. */
  currency?: string
}

const RANGES: { key: HistoryRange; label: string }[] = [
  { key: '1m', label: '1M' },
  { key: '6m', label: '6M' },
  { key: '1y', label: '1Y' },
  { key: '5y', label: '5Y' },
]
const RANGE_WORDS: Record<HistoryRange, string> = { '1m': 'the past month', '6m': 'the past six months', '1y': 'the past year', '5y': 'the past five years' }
const ORDER: HistoryRange[] = ['1m', '6m', '1y', '5y']

const signedPct = (x: number) => `${x > 0 ? '+' : ''}${(x * 100).toFixed(2)}%`
const tone = (x: number) => (x === 0 ? '' : x > 0 ? 'green' : 'red')
/** Index levels are plain numbers, always to two places: "6,845.50". */
const points2 = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Price history for one instrument, with what an investment over the period would be worth. */
export function PriceChartModal({ target, onClose }: { target: ChartTarget; onClose: () => void }) {
  const longest = maxHistoryRange(target.kind)
  const ranges = RANGES.filter((r) => ORDER.indexOf(r.key) <= ORDER.indexOf(longest))
  const [range, setRange] = useState<HistoryRange>('1y')
  const [points, setPoints] = useState<PricePoint[] | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [quote, setQuote] = useState<Quote | null>(null)
  const [mode, setMode] = useState<'once' | 'monthly'>('monthly')
  const [amountText, setAmountText] = useState('')

  const key = quoteKey(target)

  useEffect(() => {
    // A reply for an earlier range or instrument must never replace a newer one.
    let alive = true
    setPoints(null)
    setError('')
    fetchHistory({ kind: target.kind, symbol: target.symbol }, range)
      .then((p) => {
        if (alive) setPoints(p)
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      alive = false
    }
  }, [key, target.kind, target.symbol, range, attempt])

  // The latest quote tells us the currency and whether this is an index (quoted in points).
  useEffect(() => {
    let alive = true
    setQuote(null)
    fetchQuotes([{ kind: target.kind, symbol: target.symbol }])
      .then((batch) => {
        if (alive) setQuote(batch.quotes.get(key) ?? null)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [key, target.kind, target.symbol])

  // Metal and crypto history is in US dollars whatever the holding is priced in.
  const currency = target.kind === 'metal' || target.kind === 'crypto' ? 'USD' : target.kind === 'mf' ? 'INR' : (quote?.currency ?? target.currency)
  const isIndex = quote?.type === 'INDEX'
  const price = (n: number) => (isIndex || !currency ? points2(n) : fmtPriceIn(currency, n))
  const money = (n: number) => (currency ? fmtMoneyIn(currency, n) : points2(n))

  const stats = useMemo(() => (points ? rangeStats(points) : null), [points])
  const defaultAmount = currency === 'INR' || currency === 'JPY' ? 10000 : 1000
  const amount = amountText.trim() === '' ? defaultAmount : Number(amountText)
  const result = useMemo(() => {
    if (!points || !(amount > 0)) return null
    return mode === 'once' ? lumpSum(points, amount) : monthlyPlan(points, amount)
  }, [points, amount, mode])

  const chartData = useMemo(() => (points ?? []).map((p) => ({ date: p.date, value: p.price })), [points])
  const title = [target.name, target.ticker ?? (target.kind === 'security' ? target.symbol : undefined)].filter(Boolean).join(' · ')

  return (
    <Modal title={title} onClose={onClose} width={780}>
      <div className="row between wrap" style={{ marginBottom: 12 }}>
        <div>
          {quote ? (
            <>
              <span style={{ fontSize: 22, fontWeight: 650 }} className="num">
                {isIndex ? points2(quote.price) : fmtPriceIn(quote.currency, quote.price)}
              </span>
              {quote.changePct !== undefined && <span className={`small ${tone(quote.changePct)}`} style={{ marginLeft: 8 }}>{signedPct(quote.changePct / 100)} today</span>}
              {target.kind === 'metal' && <span className="small muted" style={{ marginLeft: 8 }}>per troy ounce</span>}
            </>
          ) : (
            <span className="small muted">{SOURCE_LABEL[target.kind]}</span>
          )}
        </div>
        <Seg options={ranges} value={ranges.some((r) => r.key === range) ? range : longest} onChange={setRange} />
      </div>

      {error ? (
        <div className="notice error">
          <span>The price history could not be loaded: {error}</span>
          <button className="btn small" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : points === null ? (
        <div className="small muted" style={{ height: 240, display: 'grid', placeItems: 'center' }}>
          Loading price history…
        </div>
      ) : !stats ? (
        <div className="small muted" style={{ height: 120, display: 'grid', placeItems: 'center' }}>
          No price history is published for this instrument over {RANGE_WORDS[range]}.
        </div>
      ) : (
        <>
          <SeriesChart points={chartData} label="Price" formatValue={price} daily={range === '1m' || range === '6m'} />

          <div className="stat-grid" style={{ marginTop: 14 }}>
            <div className="statcard">
              <div className="label">Change over {RANGE_WORDS[range]}</div>
              <div className={`value ${tone(stats.change)}`}>{signedPct(stats.change)}</div>
              <div className="sub">
                {price(stats.first.price)} on {fmtDay(stats.first.date)}
              </div>
            </div>
            <div className="statcard">
              <div className="label">High</div>
              <div className="value">{price(stats.high.price)}</div>
              <div className="sub">{fmtDay(stats.high.date)}</div>
            </div>
            <div className="statcard">
              <div className="label">Low</div>
              <div className="value">{price(stats.low.price)}</div>
              <div className="sub">{fmtDay(stats.low.date)}</div>
            </div>
            <div className="statcard">
              <div className="label">Largest fall</div>
              <div className="value">{stats.maxDrawdown > 0 ? `-${(stats.maxDrawdown * 100).toFixed(1)}%` : 'None'}</div>
              <div className="sub">from a peak to a later low</div>
            </div>
          </div>

          <div className="subpanel">
            <div className="row between wrap" style={{ marginBottom: 10 }}>
              <b>What if I had invested?</b>
              <Seg
                options={[
                  { key: 'monthly', label: 'Every month' },
                  { key: 'once', label: 'Once at the start' },
                ]}
                value={mode}
                onChange={setMode}
              />
            </div>
            <div className="row wrap" style={{ alignItems: 'flex-end', gap: 14 }}>
              <div className="field mt0">
                <label htmlFor="whatif-amount">
                  Amount{mode === 'monthly' ? ' each month' : ''}
                  {currency ? ` (${currency})` : ''}
                </label>
                <input
                  id="whatif-amount"
                  className="control"
                  style={{ width: 150 }}
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  placeholder={String(defaultAmount)}
                  value={amountText}
                  onChange={(e) => setAmountText(e.target.value)}
                />
              </div>
              {result ? (
                <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                  <div>
                    {money(result.invested)} put in{result.purchases > 1 ? ` over ${result.purchases} purchases` : ''} would be worth <b>{money(result.value)}</b> now.
                  </div>
                  <div className={`small ${tone(result.gain)}`}>
                    {result.gain >= 0 ? 'Gain' : 'Loss'} of {money(Math.abs(result.gain))} ({signedPct(result.gainPct)})
                    {result.annualized !== undefined && <span className="muted">, {signedPct(result.annualized)} a year</span>}
                  </div>
                </div>
              ) : (
                <div className="small muted" style={{ flex: '1 1 260px' }}>
                  {amount > 0 ? 'There is not enough history in this range to work it out.' : 'Enter an amount above zero.'}
                </div>
              )}
            </div>
          </div>
        </>
      )}

      <p className="small muted" style={{ margin: '12px 0 0' }}>
        Closing prices from {SOURCE_LABEL[target.kind]}
        {target.kind === 'metal' ? ' (history follows the futures contract, which tracks the spot price closely)' : ''}. Dividends, fees and taxes are not included, and
        past prices say nothing about future ones.
      </p>
    </Modal>
  )
}
