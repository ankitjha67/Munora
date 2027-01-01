import { useEffect, useMemo, useRef, useState } from 'react'
import { CalendarClock, History, LineChart, Pencil, Plus, RefreshCw, Settings2, Trash2 } from 'lucide-react'
import type { Holding, RecurringInvestment } from '../lib/types'
import { useStoreCtx } from '../lib/store'
import { useScopedStore } from '../lib/profiles'
import { usePrices } from '../lib/prices'
import { KIND_COLOR, KIND_LABEL, plansInto, portfolio } from '../lib/holdings'
import { amountOn, countedIn, everyLabel, nextDue, pendingDates, planFigures, planHolding, planUnitPrice, recurringStatus, recurringTotals, removeInstalment } from '../lib/recurring'
import type { RecurringStatus } from '../lib/recurring'
import { term } from '../lib/terms'
import { todayISO } from '../lib/dates'
import type { HoldingRow } from '../lib/holdings'
import { quoteKey } from '../lib/quotes'
import { watchDisplay, watchItems } from '../lib/markets'
import { fmtDay, fmtMoney, fmtMoneyIn, fmtMoneySigned, fmtNum, fmtPriceIn, fmtTime } from '../lib/format'
import { localISODate } from '../lib/dates'
import type { RankRow } from '../lib/selectors'
import { BarList, EmptyState, Modal, StatCard } from '../components/ui'
import HoldingDrawer from '../components/HoldingDrawer'
import { PriceChartModal } from '../components/PriceChartModal'
import type { ChartTarget } from '../components/PriceChartModal'
import { MarketsEditor } from '../components/MarketsEditor'
import { CurrencyConverter } from '../components/CurrencyConverter'
import RecurringDrawer from '../components/RecurringDrawer'

const signedPct = (x: number) => `${x > 0 ? '+' : ''}${(x * 100).toFixed(2)}%`
const tone = (x: number | undefined) => (x === undefined || x === 0 ? '' : x > 0 ? 'green' : 'red')
const asOf = (ts: number) => (localISODate(new Date(ts)) === localISODate(new Date()) ? fmtTime(ts) : fmtDay(localISODate(new Date(ts))))

function quantityText(h: Holding): string {
  if (h.kind === 'cash') return ''
  const n = fmtNum(h.quantity, 4)
  return h.kind === 'metal' ? `${n} ${h.unit ?? 'g'}` : n
}

const ISSUE_TEXT = { 'no-price': 'No price yet', 'no-rate': 'No exchange rate yet' } as const
const STATUS_TEXT: Record<RecurringStatus, string> = { active: '', paused: 'Paused', upcoming: 'Not started yet', ended: 'Ended' }
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** Positions marked to live prices, with a strip of market indicators above them. */
export default function InvestmentsPage() {
  const store = useScopedStore()
  const { mutate } = useStoreCtx()
  const { refreshing, errors, watch, checkedAt, refresh, recurringIssues } = usePrices()
  const today = todayISO()
  const [editing, setEditing] = useState<{ holding: Holding | null; accountId?: string } | null>(null)
  const [recurringEdit, setRecurringEdit] = useState<{ plan: RecurringInvestment | null; holdingId?: string } | null>(null)
  const [ledgerOf, setLedgerOf] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState('')
  const [chart, setChart] = useState<ChartTarget | null>(null)
  const [editingMarkets, setEditingMarkets] = useState(false)

  // The markets strip is fetched when this page opens; a fetch from the last few minutes is reused.
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    void refreshRef.current().catch(() => {})
  }, [])

  const pf = useMemo(() => portfolio(store), [store])
  const base = store.settings.currencyCode
  const items = watchItems(store)
  const { totals } = pf

  const allocation: RankRow[] = useMemo(
    () =>
      [...pf.byKind]
        .filter(([, amount]) => amount > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([kind, amount]) => ({ key: kind, name: KIND_LABEL[kind], color: KIND_COLOR[kind], amount, share: pf.totals.value > 0 ? amount / pf.totals.value : 0, count: 0 })),
    [pf],
  )

  const groups = useMemo(() => {
    const byAccount = new Map<string, HoldingRow[]>()
    for (const r of pf.rows) {
      const list = byAccount.get(r.account.id)
      if (list) list.push(r)
      else byAccount.set(r.account.id, [r])
    }
    return [...byAccount.values()]
  }, [pf])

  const plans = store.recurring ?? []
  const planTotals = useMemo(() => recurringTotals(store, today), [store, today])
  const counted = countedIn(planTotals)
  const ledgerPlan = ledgerOf ? plans.find((p) => p.id === ledgerOf) : undefined

  const dropInstalment = (plan: RecurringInvestment, date: string) => {
    const inst = plan.instalments.find((i) => i.date === date)
    if (!inst) return
    const into = planHolding(store, plan)?.name ?? store.accounts.find((a) => a.id === plan.accountId)?.name ?? 'the account'
    const effect = inst.earlier
      ? 'It is an estimate from before the app began adding to the holding, so the holding does not change.'
      : plan.kind === 'cash'
        ? `${fmtMoneyIn(plan.currency, inst.amount)} comes back out of ${into}.`
        : `Its ${fmtNum(inst.units, 4)} units and ${fmtMoneyIn(plan.currency, inst.amount)} of cost come back out of ${into}.`
    if (!window.confirm(`Remove the instalment of ${fmtDay(date)}? ${effect} It is not bought again.`)) return
    mutate((d) => void removeInstalment(d, plan.id, date))
  }

  const failed = pf.rows.filter((r) => r.holding.kind !== 'cash' && !r.holding.manualPrice && errors.has(quoteKey(r.holding)))
  const pricedAt = checkedAt ?? store.pricesCheckedAt

  const doRefresh = () => {
    setRefreshError('')
    refresh(true).catch((e: unknown) => setRefreshError(e instanceof Error ? e.message : String(e)))
  }

  return (
    <>
      <div className="row wrap" style={{ gap: 10, marginBottom: 14 }}>
        <span className="small muted">
          {refreshing ? 'Fetching prices…' : pricedAt ? `Prices as of ${asOf(pricedAt)}. Most feeds are delayed about 15 minutes.` : 'Prices have not been fetched yet.'}
        </span>
        <div className="spacer" />
        <button className="btn" onClick={doRefresh} disabled={refreshing}>
          <RefreshCw /> Refresh prices
        </button>
        <button className="btn primary" onClick={() => setEditing({ holding: null })}>
          <Plus /> Add holding
        </button>
      </div>
      {refreshError && <p className="small red" style={{ marginTop: 0 }}>{refreshError}</p>}

      <div className="row between" style={{ marginBottom: 6 }}>
        <b className="small">Markets</b>
        <button className="btn small" onClick={() => setEditingMarkets(true)}>
          <Settings2 size={13} /> Edit list
        </button>
      </div>
      {items.length === 0 ? (
        <p className="small muted" style={{ marginTop: 0 }}>Nothing is being followed. Use Edit list to add an index, a share, a coin, a metal or a fund.</p>
      ) : (
        <div className="market-strip">
          {items.map((it) => {
            const key = quoteKey(it)
            const q = watch.get(key)
            const d = q ? watchDisplay(q, store) : undefined
            return (
              <button
                key={key}
                type="button"
                className="market-tile"
                title={`${q ? `${q.source}, as of ${asOf(q.at)}. ` : errors.has(key) ? `${errors.get(key)} ` : ''}Open the price history.`}
                onClick={() => setChart({ kind: it.kind, symbol: it.symbol, name: it.name, ticker: it.ticker })}
              >
                <div className="m-name">
                  {it.name}
                  {d?.per ? ` (${d.per})` : ''}
                </div>
                <div className="m-val">{d ? (d.currency ? fmtPriceIn(d.currency, d.value) : fmtNum(d.value, 2)) : refreshing ? '…' : 'n/a'}</div>
                <div className={`m-chg ${tone(q?.changePct)}`}>{q?.changePct !== undefined ? signedPct(q.changePct / 100) : q ? 'change n/a' : errors.has(key) ? 'no price' : ''}</div>
              </button>
            )
          })}
        </div>
      )}

      {pf.rows.length === 0 ? (
        <div className="card" style={{ marginTop: 14 }}>
          <EmptyState
            title="No holdings yet"
            sub="Add the shares, funds, crypto or gold you hold inside an investment or retirement account. Their value then follows live prices, and so does your net worth."
            action={
              <button className="btn primary" onClick={() => setEditing({ holding: null })}>
                <Plus /> Add holding
              </button>
            }
          />
        </div>
      ) : (
        <>
          <div className="stat-grid" style={{ marginTop: 14 }}>
            <StatCard
              label="Portfolio value"
              value={fmtMoney(totals.value)}
              sub={`${totals.count} holding${totals.count === 1 ? '' : 's'}${totals.unvalued > 0 ? `, ${totals.unvalued} not valued yet` : ''}`}
            />
            <StatCard
              label="Today"
              value={fmtMoneySigned(totals.dayChange)}
              valueClass={tone(totals.dayChange)}
              sub={totals.dayChangePct !== undefined ? signedPct(totals.dayChangePct) : 'No previous close yet'}
            />
            <StatCard
              label="Total gain"
              value={totals.cost > 0 ? fmtMoneySigned(totals.gain) : 'n/a'}
              valueClass={totals.cost > 0 ? tone(totals.gain) : ''}
              sub={totals.gainPct !== undefined ? `${signedPct(totals.gainPct)} on ${fmtMoney(totals.cost)} paid` : 'Add what you paid to see this'}
            />
          </div>

          {allocation.length > 1 && (
            <div className="card">
              <div className="card-title">Allocation</div>
              <BarList rows={allocation} />
            </div>
          )}

          {groups.map((rows) => {
            const account = rows[0].account
            const total = pf.byAccount.get(account.id)
            return (
              <div className="card" key={account.id}>
                <div className="card-title">
                  <span className="grow">
                    {account.name}
                    {account.hidden && <span className="small muted"> (hidden, not in totals)</span>}
                  </span>
                  {total !== undefined && <span className="num">{fmtMoney(total)}</span>}
                  <button className="btn small" onClick={() => setEditing({ holding: null, accountId: account.id })}>
                    <Plus /> Add
                  </button>
                </div>
                <div className="table-scroll">
                  <table className="plain">
                    <thead>
                      <tr>
                        <th>Holding</th>
                        <th>Quantity</th>
                        <th>Price</th>
                        <th>Value</th>
                        <th>Today</th>
                        <th>Gain</th>
                        <th aria-label="Edit" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => {
                        const h = r.holding
                        const feeding = plansInto(store, h.id)
                        const fed = feeding.filter((p) => recurringStatus(p, today) === 'active').map((p) => `${fmtMoneyIn(p.currency, amountOn(p, today), 0)} ${everyLabel(p.frequency)}`)
                        const sub = [h.ticker ?? (h.kind === 'security' && h.symbol ? h.symbol : undefined), KIND_LABEL[h.kind], h.manualPrice ? 'price entered by hand' : undefined, ...fed].filter(Boolean).join(' · ')
                        return (
                          <tr key={h.id}>
                            <td>
                              <div style={{ fontWeight: 600 }}>{h.name}</div>
                              <div className="small muted">{sub}</div>
                            </td>
                            <td className="num">{quantityText(h)}</td>
                            <td className="num">{h.kind !== 'cash' && r.unitPrice !== undefined ? fmtPriceIn(h.currency, r.unitPrice) : ''}</td>
                            <td className="num">
                              {r.value !== undefined ? fmtMoneyIn(h.currency, r.value) : ''}
                              {r.issue && <div className="small muted">{ISSUE_TEXT[r.issue]}</div>}
                              {!r.issue && h.currency !== base && r.valueBase !== undefined && <div className="small muted">{fmtMoney(r.valueBase)}</div>}
                            </td>
                            <td className={`num ${tone(r.dayChange)}`}>{r.dayChangePct !== undefined ? signedPct(r.dayChangePct) : ''}</td>
                            <td className={`num ${tone(r.gain)}`}>
                              {r.gain !== undefined ? fmtMoneyIn(h.currency, r.gain) : ''}
                              {r.gainPct !== undefined && <div className="small">{signedPct(r.gainPct)}</div>}
                            </td>
                            <td>
                              <div className="cell-actions">
                              {h.kind !== 'cash' && h.symbol && !h.manualPrice && (
                                <button
                                  className="iconbtn"
                                  aria-label={`Price history of ${h.name}`}
                                  title="Price history"
                                  onClick={() => setChart({ kind: h.kind as ChartTarget['kind'], symbol: h.symbol, name: h.name, ticker: h.ticker, currency: h.currency })}
                                >
                                  <LineChart />
                                </button>
                              )}
                              {h.kind !== 'cash' && h.symbol && !h.manualPrice && (
                                <button
                                  className="iconbtn"
                                  aria-label={`${capital(term('recurringOne'))} into ${h.name}`}
                                  title={feeding.length > 0 ? `Edit the ${term('recurringOne')}` : `Set up a ${term('recurringOne')}`}
                                  onClick={() => setRecurringEdit(feeding.length > 0 ? { plan: feeding[0] } : { plan: null, holdingId: h.id })}
                                >
                                  <CalendarClock />
                                </button>
                              )}
                              <button className="iconbtn" aria-label={`Edit ${h.name}`} title="Edit holding" onClick={() => setEditing({ holding: h })}>
                                <Pencil />
                              </button>
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )
          })}

          {failed.length > 0 && (
            <div className="card">
              <div className="card-title">Prices that could not be fetched</div>
              <p className="card-sub">These holdings keep their last known price until the next successful refresh.</p>
              {failed.map((r) => (
                <div key={r.holding.id} className="small" style={{ marginTop: 6 }}>
                  <b>{r.holding.name}</b>: <span className="red">{errors.get(quoteKey(r.holding))}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <div className="card">
        <div className="card-title">
          <span className="grow">{term('recurring')}</span>
          {planTotals.running > 0 && (
            <span className="small muted" style={{ fontWeight: 500 }}>
              {counted > 0 && (
                <>
                  <b className="num" style={{ color: 'var(--ink)' }}>{fmtMoney(planTotals.monthly, 0)}</b> a month{counted > 1 ? ` across ${counted}` : ''}
                </>
              )}
              {planTotals.unconverted > 0 ? `${counted > 0 ? ', ' : ''}${planTotals.unconverted}${counted > 0 ? ' more' : ''} without an exchange rate yet` : ''}
            </span>
          )}
          <button className="btn small" onClick={() => setRecurringEdit({ plan: null })}>
            <Plus /> Add
          </button>
        </div>
        {plans.length === 0 ? (
          <p className="card-sub" style={{ marginBottom: 0 }}>
            Record what you invest on a schedule: a SIP, an auto-invest order, a payroll or provident-fund contribution. Each instalment is priced on its day and added to the holding, so a position you entered once stays current, and you see what the habit has
            built and what it has returned.
          </p>
        ) : (
          <div className="table-scroll">
            <table className="plain plan-table">
              <thead>
                <tr>
                  <th>Into</th>
                  <th>Amount</th>
                  <th>Next</th>
                  <th>Put in</th>
                  <th>Worth</th>
                  <th>Return a year</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {plans.map((p) => {
                  const account = store.accounts.find((a) => a.id === p.accountId)
                  const held = planHolding(store, p)
                  const figures = planFigures(p, planUnitPrice(store, p), today)
                  const status = recurringStatus(p, today)
                  const next = nextDue(p, today)
                  const owed = pendingDates(p, today).length
                  const issue = recurringIssues.get(p.id)
                  const name = p.kind === 'cash' ? p.name : (held?.name ?? p.name)
                  return (
                    <tr key={p.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{name}</div>
                        <div className="small muted">{[account?.name, STATUS_TEXT[status] || undefined].filter(Boolean).join(' · ')}</div>
                        {issue && <div className="small red">{issue}</div>}
                        {!issue && owed > 0 && status !== 'paused' && <div className="small muted">{plural(owed, 'instalment')} waiting for a closing price</div>}
                      </td>
                      <td className="num">
                        {fmtMoneyIn(p.currency, amountOn(p, today))}
                        <div className="small muted">{everyLabel(p.frequency)}</div>
                      </td>
                      <td className="num">{next ? fmtDay(next) : ''}</td>
                      <td className="num">
                        {figures.count > 0 ? fmtMoneyIn(p.currency, figures.invested) : ''}
                        {figures.count > 0 && <div className="small muted">{plural(figures.count, 'instalment')}</div>}
                      </td>
                      <td className={`num ${p.kind === 'cash' ? '' : tone(figures.gain)}`}>
                        {p.kind !== 'cash' && figures.value !== undefined ? fmtMoneyIn(p.currency, figures.value) : ''}
                        {p.kind !== 'cash' && figures.gainPct !== undefined && <div className="small">{signedPct(figures.gainPct)}</div>}
                      </td>
                      <td className={`num ${p.kind === 'cash' ? '' : tone(figures.annualized)}`}>{p.kind !== 'cash' && figures.annualized !== undefined ? signedPct(figures.annualized) : ''}</td>
                      <td>
                        <div className="cell-actions">
                          {p.instalments.length > 0 && (
                            <button className="iconbtn" aria-label={`Instalments of ${name}`} title="Instalments" onClick={() => setLedgerOf(p.id)}>
                              <History />
                            </button>
                          )}
                          <button className="iconbtn" aria-label={`Edit the ${term('recurringOne')} into ${name}`} title="Edit" onClick={() => setRecurringEdit({ plan: p })}>
                            <Pencil />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <CurrencyConverter />

      <p className="disclaimer">
        Prices come from Yahoo Finance, CoinGecko, gold-api.com and AMFI. A metal is priced at spot, and its change for the day follows its futures contract. Only instrument symbols are sent to them; your quantities, balances and account names never leave this device. Figures are for
        tracking, not advice, and exclude dividends, fees and taxes.
      </p>

      {editing && <HoldingDrawer holding={editing.holding} defaultAccountId={editing.accountId} onClose={() => setEditing(null)} />}
      {chart && <PriceChartModal target={chart} onClose={() => setChart(null)} />}
      {recurringEdit && <RecurringDrawer plan={recurringEdit.plan} defaultHoldingId={recurringEdit.holdingId} onClose={() => setRecurringEdit(null)} />}
      {ledgerPlan && (
        <Modal title={`Instalments: ${ledgerPlan.kind === 'cash' ? ledgerPlan.name : (planHolding(store, ledgerPlan)?.name ?? ledgerPlan.name)}`} onClose={() => setLedgerOf(null)} width={620}>
          <div className="table-scroll">
            <table className="plain">
              <thead>
                <tr>
                  <th>Due</th>
                  <th>Paid</th>
                  {ledgerPlan.kind !== 'cash' && <th>Price</th>}
                  {ledgerPlan.kind !== 'cash' && <th>Units</th>}
                  <th aria-label="Remove" />
                </tr>
              </thead>
              <tbody>
                {[...ledgerPlan.instalments].reverse().map((i) => (
                  <tr key={i.date}>
                    <td>
                      {fmtDay(i.date)}
                      {i.earlier && <div className="small muted">estimate</div>}
                    </td>
                    <td className="num">{fmtMoneyIn(ledgerPlan.currency, i.amount)}</td>
                    {ledgerPlan.kind !== 'cash' && (
                      <td className="num">
                        {fmtPriceIn(ledgerPlan.currency, i.price)}
                        {i.pricedOn !== i.date && <div className="small muted">{fmtDay(i.pricedOn)}</div>}
                      </td>
                    )}
                    {ledgerPlan.kind !== 'cash' && <td className="num">{fmtNum(i.units, 4, 4)}</td>}
                    <td>
                      <button className="iconbtn" aria-label={`Remove the instalment of ${fmtDay(i.date)}`} title="Remove this instalment" onClick={() => dropInstalment(ledgerPlan, i.date)}>
                        <Trash2 />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small muted" style={{ marginBottom: 0 }}>
            {ledgerPlan.kind === 'cash'
              ? 'Each instalment added its amount to the account.'
              : 'Units are worked out from the closing price on or after each due date, so they can differ slightly from your statement. An estimate is an instalment from before the app began adding to the holding: it counts in the figures and was never added to the holding.'}
          </p>
        </Modal>
      )}
      {editingMarkets && (
        <Modal title="Markets to follow" onClose={() => setEditingMarkets(false)} width={560}>
          <MarketsEditor />
        </Modal>
      )}
    </>
  )
}
