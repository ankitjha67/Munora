import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Pause, Play, Trash2 } from 'lucide-react'
import type { HoldingKind, MetalUnit, PricedKind, RecurringFrequency, RecurringInvestment } from '../lib/types'
import { useStore, useStoreCtx } from '../lib/store'
import { usePrices } from '../lib/prices'
import { COINGECKO_MAX_DAYS, fetchQuotes, quoteKey, SOURCE_LABEL } from '../lib/quotes'
import type { PricePoint, SearchHit } from '../lib/quotes'
import { HOLDING_ACCOUNT_TYPES, METAL_UNITS, PURITIES, unitFactor } from '../lib/holdings'
import { FREQUENCIES, addDays, amountOn, deletePlan, earlierInstalments, everyLabel, isPaused, nextDue, planFigures, planHolding, savePlan, setPaused, settleDue, simulate } from '../lib/recurring'
import { planHistory } from '../lib/recurringSync'
import { fmtDay, fmtMoneyIn, fmtNum, fmtPriceIn, percentInput } from '../lib/format'
import { isValidISODate, todayISO } from '../lib/dates'
import { term } from '../lib/terms'
import { Drawer, Seg } from './ui'
import { InstrumentSearch } from './InstrumentSearch'
import { newId } from '../lib/ids'

/** What the money buys, wherever it came from: a holding already there, a search hit, or nothing with a price. */
interface Target {
  kind: HoldingKind
  symbol: string
  name: string
  ticker?: string
  /** Empty until a first quote says what the instrument trades in. */
  currency: string
  /** Live price per unit as the feed quotes it (per troy ounce for a metal). */
  price?: number
  unit?: MetalUnit
  purity?: number
  holdingId?: string
}

type Mode = 'included' | 'build'

const NEW_KINDS: { kind: HoldingKind; label: string }[] = [
  { kind: 'security', label: 'A share, ETF or listed fund' },
  { kind: 'mf', label: 'A mutual fund (India)' },
  { kind: 'crypto', label: 'A coin' },
  { kind: 'metal', label: 'Gold or another metal' },
  { kind: 'cash', label: 'A fixed amount with no market price' },
]

/** What a feed always quotes in, where that is fixed. Shares vary by exchange. */
const FIXED_CURRENCY: Partial<Record<HoldingKind, string>> = { crypto: 'USD', metal: 'USD', mf: 'INR' }

const signedPct = (x: number) => `${x > 0 ? '+' : ''}${(x * 100).toFixed(1)}%`
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

/** Add or edit a standing instruction to invest: a SIP, an auto-invest order, a payroll contribution. */
export default function RecurringDrawer({ plan, defaultAccountId, defaultHoldingId, onClose }: { plan: RecurringInvestment | null; defaultAccountId?: string; defaultHoldingId?: string; onClose: () => void }) {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const { settle } = usePrices()
  const today = todayISO()

  // The record as it is now: a pause or an instalment may have changed it while this is open.
  const live = plan ? ((store.recurring ?? []).find((p) => p.id === plan.id) ?? plan) : null
  const accounts = store.accounts.filter((a) => HOLDING_ACCOUNT_TYPES.includes(a.type) && (!a.hidden || a.id === plan?.accountId))
  const startHolding = defaultHoldingId ? (store.holdings ?? []).find((h) => h.id === defaultHoldingId) : undefined

  const [accountId, setAccountId] = useState(plan?.accountId ?? startHolding?.accountId ?? (accounts.some((a) => a.id === defaultAccountId) ? defaultAccountId! : (accounts[0]?.id ?? '')))
  const [choice, setChoice] = useState<string>(startHolding ? `h:${startHolding.id}` : `k:${store.settings.region === 'IN' ? 'mf' : 'security'}`)
  const [picked, setPicked] = useState<Target | null>(null)
  const [unit, setUnit] = useState<MetalUnit>('g')
  const [purity, setPurity] = useState(1)
  const [cashName, setCashName] = useState('')
  const [quoteBusy, setQuoteBusy] = useState(false)
  const [quoteError, setQuoteError] = useState('')
  const pickSeq = useRef(0)

  const [amount, setAmount] = useState(plan ? String(plan.amount) : '')
  const [frequency, setFrequency] = useState<RecurringFrequency>(plan?.frequency ?? 'monthly')
  const [startDate, setStartDate] = useState(plan?.startDate ?? today)
  const [endDate, setEndDate] = useState(plan?.endDate ?? '')
  const [stepUp, setStepUp] = useState(plan?.stepUp ? percentInput(plan.stepUp) : '')
  const [notes, setNotes] = useState(plan?.notes ?? '')
  const [modeChoice, setModeChoice] = useState<Mode | null>(null)

  const account = accounts.find((a) => a.id === accountId)
  const accountCurrency = account?.currency || store.settings.currencyCode
  const feedable = (store.holdings ?? []).filter((h) => h.accountId === accountId && h.kind !== 'cash' && !h.manualPrice && h.symbol !== '')
  const newKind = choice.startsWith('k:') ? (choice.slice(2) as HoldingKind) : null

  const target: Target | null = (() => {
    if (live) {
      const h = planHolding(store, live)
      return { kind: live.kind, symbol: live.symbol, name: h?.name ?? live.name, ticker: live.ticker, currency: live.currency, price: h?.price, unit: live.unit, purity: live.purity, holdingId: h?.id }
    }
    if (choice.startsWith('h:')) {
      const h = feedable.find((x) => x.id === choice.slice(2))
      return h ? { kind: h.kind, symbol: h.symbol, name: h.name, ticker: h.ticker, currency: h.currency, price: h.price, unit: h.unit, purity: h.purity, holdingId: h.id } : null
    }
    if (newKind === 'cash') return { kind: 'cash', symbol: '', name: cashName.trim(), currency: accountCurrency }
    if (!picked) return null
    return picked.kind === 'metal' ? { ...picked, unit, purity } : picked
  })()

  const changeAccount = (id: string) => {
    setAccountId(id)
    // A holding belongs to one account, so the pick does not carry over.
    if (choice.startsWith('h:')) setChoice(`k:${store.settings.region === 'IN' ? 'mf' : 'security'}`)
  }

  const changeChoice = (next: string) => {
    pickSeq.current++
    setChoice(next)
    setPicked(null)
    setQuoteBusy(false)
    setQuoteError('')
    setModeChoice(null)
  }

  const pick = async (hit: SearchHit) => {
    const seq = ++pickSeq.current
    const kind = hit.kind
    setPicked({ kind, symbol: hit.symbol, name: hit.name, ticker: hit.ticker, currency: FIXED_CURRENCY[kind] ?? '' })
    setQuoteError('')
    setQuoteBusy(true)
    const ref = { kind: kind as PricedKind, symbol: hit.symbol }
    const batch = await fetchQuotes([ref])
    // Something else may have been picked while this was in flight.
    if (seq !== pickSeq.current) return
    const q = batch.quotes.get(quoteKey(ref))
    if (q) setPicked((p) => (p ? { ...p, currency: q.currency, price: q.price } : p))
    else setQuoteError(batch.errors.get(quoteKey(ref)) ?? 'No price is available for this right now.')
    setQuoteBusy(false)
  }

  const priced = !!target && target.kind !== 'cash'
  const currency = target?.currency ?? ''
  const amountNum = Number(amount)
  const stepNum = stepUp.trim() === '' ? undefined : Number(stepUp) / 100
  const validAmount = Number.isFinite(amountNum) && amountNum > 0
  const validStart = isValidISODate(startDate)
  const validEnd = endDate === '' || (isValidISODate(endDate) && (!validStart || endDate >= startDate))
  const validStep = stepNum === undefined || (Number.isFinite(stepNum) && stepNum > 0 && stepNum <= 1)
  const validTarget = !!target && (target.kind === 'cash' ? target.name !== '' : !!target.symbol && !!target.currency)

  // The same instrument already in this account: instalments go into it rather than beside it.
  const existing = target && !live ? planHolding(store, { accountId, kind: target.kind, symbol: target.symbol, unit: target.unit, purity: target.purity, holdingId: target.holdingId }) : undefined
  const hasPast = !live && validStart && startDate <= today
  // A fixed contribution made so far is already in the account's value: there is nothing to work out.
  const mode: Mode = !priced ? 'included' : (modeChoice ?? (existing && existing.kind !== 'cash' ? 'included' : 'build'))

  const targetKind = target?.kind
  const targetSymbol = target?.symbol ?? ''
  const terms = useMemo(
    () => ({
      kind: targetKind ?? ('security' as HoldingKind),
      amount: validAmount ? amountNum : 0,
      amountAsOf: today,
      frequency,
      startDate,
      endDate: endDate || undefined,
      stepUp: validStep ? stepNum : undefined,
      unit: target?.unit,
      purity: target?.purity,
    }),
    [targetKind, target?.unit, target?.purity, validAmount, amountNum, today, frequency, startDate, endDate, validStep, stepNum],
  )

  // Price history for the instalments already made. One request per instrument and start
  // date: the amount and the frequency reuse the same prices.
  const wantsHistory = hasPast && priced && targetSymbol !== ''
  const historyKey = wantsHistory ? `${targetKind}:${targetSymbol}:${startDate}` : ''
  const [history, setHistory] = useState<{ key: string; points?: PricePoint[]; error?: string }>({ key: '' })
  useEffect(() => {
    if (!wantsHistory || !targetKind) return
    let alive = true
    const key = `${targetKind}:${targetSymbol}:${startDate}`
    // A date being typed changes several times a second; ask once it has settled.
    const timer = window.setTimeout(() => {
      planHistory({ kind: targetKind, symbol: targetSymbol }, startDate).then(
        (points) => alive && setHistory({ key, points }),
        (e: unknown) => alive && setHistory({ key, error: e instanceof Error ? e.message : String(e) }),
      )
    }, 350)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [wantsHistory, targetKind, targetSymbol, startDate])
  const points = historyKey && history.key === historyKey ? history.points : undefined
  const historyError = historyKey && history.key === historyKey ? history.error : undefined
  const historyLoading = !!historyKey && history.key !== historyKey

  const unitNow = (() => {
    if (!target || target.kind === 'cash') return undefined
    const factor = unitFactor(target)
    if (target.price !== undefined && target.price > 0) return target.price * factor
    const latest = points?.filter((p) => p.price > 0).at(-1)
    return latest ? latest.price * factor : undefined
  })()

  // What is shown is what saving records: estimates for a holding that already has
  // them, or the instalments that will be added to it.
  const past = useMemo(() => {
    if (!hasPast || !targetKind || !validAmount) return null
    if (targetKind === 'cash') return simulate(terms, [], startDate, today, today)
    if (!points) return null
    return mode === 'included' ? earlierInstalments(terms, points, today, unitNow) : simulate(terms, points, startDate, today, today)
  }, [hasPast, targetKind, validAmount, terms, points, startDate, today, mode, unitNow])
  const figures = past ? planFigures({ instalments: past.instalments }, unitNow, today) : null

  const canSave = !!account && validTarget && validAmount && validStart && validEnd && validStep && !quoteBusy

  const save = () => {
    if (!canSave || !target) return
    const shared = { amount: amountNum, frequency, startDate, endDate: endDate || undefined, stepUp: stepNum, notes: notes.trim() || undefined }
    if (live) {
      const reschedule = live.frequency !== frequency || live.startDate !== startDate
      const yesterday = addDays(today, -1)
      mutate((d) => {
        const rec = (d.recurring ?? []).find((p) => p.id === live.id)
        if (!rec) return
        if (rec.amount !== amountNum) rec.amountAsOf = today
        Object.assign(rec, shared)
        // A new schedule applies from today. Without this, a monthly plan turned weekly would buy every week since its last instalment.
        if (reschedule && (rec.settledThrough === undefined || rec.settledThrough < yesterday)) rec.settledThrough = yesterday
      })
      void settle(true).catch(() => {})
      onClose()
      return
    }
    const rec: RecurringInvestment = {
      id: newId('rec'),
      accountId,
      kind: target.kind,
      symbol: target.symbol,
      name: target.name,
      ticker: target.ticker,
      unit: target.kind === 'metal' ? (target.unit ?? 'g') : undefined,
      purity: target.kind === 'metal' ? (target.purity ?? 1) : undefined,
      currency,
      amountAsOf: today,
      holdingId: existing?.id,
      instalments: [],
      createdAt: Date.now(),
      ...shared,
    }
    if (hasPast && mode === 'included') {
      // What has been paid so far is in the holding as it was typed. It is kept as an estimate for the figures.
      rec.instalments = target.kind === 'cash' ? earlierInstalments(rec, [], today).instalments : points ? earlierInstalments(rec, points, today, unitNow).instalments : []
      rec.settledThrough = today
    }
    mutate((d) => {
      savePlan(d, rec)
      // The prices already on screen are used, so what is saved is what the preview showed.
      if (hasPast && mode === 'build' && points) settleDue(d, new Map([[rec.id, points]]), today)
    })
    // Picks up a first price for a holding this has just started, and anything still unpriced.
    void settle(true).catch(() => {})
    onClose()
  }

  const remove = () => {
    if (!live) return
    if (!window.confirm(`Remove this ${term('recurringOne')} of ${fmtMoneyIn(live.currency, live.amount)} ${everyLabel(live.frequency)}? What it has already bought stays in the holding.`)) return
    mutate((d) => deletePlan(d, live.id))
    onClose()
  }

  if (accounts.length === 0) {
    return (
      <Drawer onClose={onClose}>
        <h3>Add {term('recurringOne')}</h3>
        <p className="muted" style={{ marginTop: 10 }}>
          The money goes into an investment or retirement account, so that account's value can follow it. Add one first, then come back.
        </p>
        <div className="row" style={{ marginTop: 16 }}>
          <button className="btn" onClick={onClose}>Close</button>
          <div className="spacer" />
          <Link className="btn primary" to="/setup" onClick={onClose}>Go to Quick setup</Link>
        </div>
      </Drawer>
    )
  }

  const paused = live ? isPaused(live) : false
  // For a plan that has not begun, the first instalment is the next one.
  const upcoming = live ? nextDue(live, today) : validStart && validAmount ? nextDue({ startDate, frequency, endDate: endDate || undefined }, startDate > today ? addDays(startDate, -1) : today) : undefined
  const unitWord = target?.kind === 'metal' ? (target.unit === 'oz' ? 'oz' : (target.unit ?? 'g')) : 'units'

  return (
    <Drawer onClose={onClose}>
      <div className="row between">
        <h3>{live ? `Edit ${term('recurringOne')}` : `Add ${term('recurringOne')}`}</h3>
        {live && (
          <span style={{ whiteSpace: 'nowrap' }}>
            <button className="iconbtn" onClick={() => mutate((d) => setPaused(d, live.id, !paused))} title={paused ? 'Resume' : 'Pause'} aria-label={paused ? 'Resume' : 'Pause'}>
              {paused ? <Play /> : <Pause />}
            </button>
            <button className="iconbtn" onClick={remove} title="Remove" aria-label="Remove">
              <Trash2 />
            </button>
          </span>
        )}
      </div>
      {paused && <div className="notice warn" style={{ marginTop: 10 }}>Paused. Instalments that fall while it is paused are not bought, also after it is resumed.</div>}

      <div className="field-row">
        <div className="field">
          <label htmlFor="rec-account">Into which account</label>
          <select id="rec-account" className="control" value={accountId} disabled={!!live} onChange={(e) => changeAccount(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.currency && a.currency !== store.settings.currencyCode ? ` (${a.currency})` : ''}
              </option>
            ))}
          </select>
        </div>
        {!live && (
          <div className="field">
            <label htmlFor="rec-what">What it buys</label>
            <select id="rec-what" className="control" value={choice} onChange={(e) => changeChoice(e.target.value)}>
              {feedable.length > 0 && (
                <optgroup label="Already in this account">
                  {feedable.map((h) => (
                    <option key={h.id} value={`h:${h.id}`}>{h.name}</option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Something new">
                {NEW_KINDS.map((k) => (
                  <option key={k.kind} value={`k:${k.kind}`}>{k.label}</option>
                ))}
              </optgroup>
            </select>
          </div>
        )}
      </div>

      {!live && newKind && newKind !== 'cash' && !picked && (
        <div className="field">
          <label htmlFor="rec-find">Find it</label>
          <InstrumentSearch key={newKind} kind={newKind as PricedKind} onPick={pick} inputId="rec-find" />
        </div>
      )}

      {!live && newKind === 'cash' && (
        <div className="field">
          <label htmlFor="rec-name">What it is</label>
          <input id="rec-name" className="control" value={cashName} onChange={(e) => setCashName(e.target.value)} placeholder="Provident fund, recurring deposit, payroll contribution…" autoFocus />
          <p className="small muted" style={{ margin: '6px 0 0' }}>
            Each instalment adds its amount to {account?.name ?? 'the account'}.{hasPast ? ' Those up to today are taken to be in its value already, so only later ones are added.' : ''} Interest and market moves are not worked out, so type the account's real value on the Accounts page when you have a statement.
          </p>
        </div>
      )}

      {target && target.kind !== 'cash' && (live || choice.startsWith('h:') || picked) && (
        <div className="field">
          <label>Instrument</label>
          <div className="val-calc" style={{ marginTop: 0, justifyContent: 'space-between' }}>
            <span style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{target.name}</div>
              <div className="small muted">
                {[target.ticker ?? (target.kind === 'security' ? target.symbol : undefined), SOURCE_LABEL[target.kind as PricedKind]].filter(Boolean).join(' · ')}
                {quoteBusy && ' · fetching price…'}
                {!quoteBusy && unitNow !== undefined && target.currency && ` · ${fmtPriceIn(target.currency, unitNow)}${target.kind === 'metal' ? ` per ${unitWord}` : ''}`}
              </div>
            </span>
            {!live && picked && newKind && (
              <button type="button" className="btn small" onClick={() => changeChoice(choice)}>
                Change
              </button>
            )}
          </div>
          {quoteError && (
            <div className="small red" style={{ marginTop: 8 }}>
              {quoteError} {target.currency ? 'You can still save it.' : 'Without a first price its currency is unknown, so it cannot be saved yet. Try again in a moment.'}
            </div>
          )}
        </div>
      )}

      {!live && picked?.kind === 'metal' && (
        <div className="field-row">
          <div className="field">
            <label htmlFor="rec-unit">Weighed in</label>
            <select id="rec-unit" className="control" value={unit} onChange={(e) => setUnit(e.target.value as MetalUnit)}>
              {METAL_UNITS.map((u) => (
                <option key={u.key} value={u.key}>{u.label}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="rec-purity">Purity</label>
            <select id="rec-purity" className="control" value={String(purity)} onChange={(e) => setPurity(Number(e.target.value))}>
              {PURITIES.map((p) => (
                <option key={p.label} value={String(p.value)}>{p.label}</option>
              ))}
            </select>
          </div>
        </div>
      )}

      <div className="field-row">
        <div className="field">
          <label htmlFor="rec-amount">Amount each time{currency ? ` (${currency})` : ''}</label>
          <input id="rec-amount" className="control" type="number" inputMode="decimal" min="0" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="rec-frequency">How often</label>
          <select id="rec-frequency" className="control" value={frequency} onChange={(e) => setFrequency(e.target.value as RecurringFrequency)}>
            {FREQUENCIES.map((f) => (
              <option key={f.key} value={f.key}>{f.label}</option>
            ))}
          </select>
        </div>
      </div>
      {amount !== '' && !validAmount && <div className="small red" style={{ marginTop: 6 }}>Enter an amount above zero.</div>}

      <div className="field-row">
        <div className="field">
          <label htmlFor="rec-start">First instalment</label>
          <input id="rec-start" className="control" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="rec-end">Last day (optional)</label>
          <input id="rec-end" className="control" type="date" min={validStart ? startDate : undefined} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
        </div>
      </div>
      <p className="small muted" style={{ margin: '6px 0 0' }}>
        After the first, instalments fall on the same {frequency === 'weekly' || frequency === 'fortnightly' ? 'day of the week' : 'day of the month'}.
        {live ? ' A change to the schedule applies from today.' : ''}
      </p>
      {!validStart && <div className="small red" style={{ marginTop: 6 }}>Choose the day of the first instalment.</div>}
      {!validEnd && <div className="small red" style={{ marginTop: 6 }}>The last day cannot be before the first instalment.</div>}

      <div className="field-row">
        <div className="field">
          <label htmlFor="rec-step">Raise each year, % (optional)</label>
          <input id="rec-step" className="control" type="number" inputMode="decimal" min="0" max="100" step="any" value={stepUp} onChange={(e) => setStepUp(e.target.value)} placeholder="0" />
        </div>
        <div className="field">
          <label htmlFor="rec-notes">Notes (optional)</label>
          <input id="rec-notes" className="control" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </div>
      {!validStep && <div className="small red" style={{ marginTop: 6 }}>The yearly raise should be between 0 and 100 percent.</div>}
      {validStep && stepNum !== undefined && (
        <p className="small muted" style={{ margin: '6px 0 0' }}>
          The amount above is today's instalment. It goes up by {fmtNum(stepNum * 100, 2)}% on each anniversary of the first one, and earlier instalments are taken to have been that much smaller.
        </p>
      )}

      {hasPast && priced && validTarget && (
        <div className="field">
          <label>Instalments paid so far</label>
          <Seg<Mode>
            options={[
              { key: 'included', label: existing ? 'Already in my holding' : 'I will enter the holding myself' },
              { key: 'build', label: existing ? 'Add them to my holding' : 'Work the holding out for me' },
            ]}
            value={mode}
            onChange={setModeChoice}
          />
          <p className="small muted" style={{ margin: '8px 0 0' }}>
            {mode === 'included'
              ? existing
                ? `${existing.name} stays at ${fmtNum(existing.quantity, 4)} ${unitWord} as entered. Instalments after today are added to it.`
                : 'Nothing is added for the past. Instalments after today start the holding; add what you hold now on the Investments page.'
              : existing
                ? `The units these instalments bought are added on top of the ${fmtNum(existing.quantity, 4)} ${unitWord} already entered.`
                : 'The units each instalment bought are worked out from the price on its day and become the holding.'}
          </p>
        </div>
      )}

      {hasPast && validTarget && validAmount && (
        <div className="val-calc" style={{ display: 'block' }}>
          {historyLoading && <span className="small muted">Fetching past prices…</span>}
          {historyError && (
            <span className="small red">
              Past prices could not be fetched ({historyError}). {mode === 'build' ? 'It can still be saved: the past instalments are added once prices arrive.' : 'It can still be saved: its figures then count from the next instalment.'}
            </span>
          )}
          {past && figures && (
            <>
              {figures.count === 0 ? (
                <span className="small muted">No instalment has been priced yet.</span>
              ) : (
                <span className="small">
                  <b>{plural(figures.count, 'instalment')}</b> since {fmtDay(figures.first!)}: <b className="num">{fmtMoneyIn(currency, figures.invested)}</b> put in
                  {priced && (
                    <>
                      , about <b className="num">{fmtNum(figures.units, 4)}</b> {unitWord}
                      {figures.value !== undefined && (
                        <>
                          , worth <b className="num">{fmtMoneyIn(currency, figures.value)}</b> now
                          {figures.gainPct !== undefined && <span className={figures.gainPct >= 0 ? 'green' : 'red'}> ({signedPct(figures.gainPct)})</span>}
                        </>
                      )}
                    </>
                  )}
                  .{figures.annualized !== undefined && priced && <> That is <b className={figures.annualized >= 0 ? 'green' : 'red'}>{signedPct(figures.annualized)}</b> a year.</>}
                </span>
              )}
              {past.unpriced.length > 0 && (
                <div className="small muted" style={{ marginTop: 6 }}>
                  {plural(past.unpriced.length, 'earlier instalment')} left out: {target?.kind === 'crypto' ? `the coin feed keeps ${COINGECKO_MAX_DAYS} days of prices` : 'the price history has nothing for those days'}.
                </div>
              )}
              {past.waiting.length > 0 && (
                <div className="small muted" style={{ marginTop: 6 }}>
                  {plural(past.waiting.length, 'instalment')} waiting for a closing price{mode === 'build' ? ', added once it is out' : ''}.
                </div>
              )}
            </>
          )}
        </div>
      )}

      {upcoming && validAmount && validTarget && !paused && (
        <p className="small muted" style={{ marginTop: 12 }}>
          Next instalment {fmtDay(upcoming)}: <b className="num" style={{ color: 'var(--ink)' }}>{fmtMoneyIn(currency || undefined, amountOn({ ...terms, amount: amountNum }, upcoming))}</b>
          {live && live.instalments.length > 0 && <>. {plural(live.instalments.length, 'instalment')} on record.</>}
        </p>
      )}
      {priced && (
        <p className="small muted" style={{ marginTop: 6 }}>
          Units are worked out from the closing price on or after each due date. If your statement shows a different figure, correct the holding on the Investments page.
        </p>
      )}

      <div className="row" style={{ marginTop: 20, justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!canSave} onClick={save}>
          {live ? 'Save changes' : `Add ${term('recurringOne')}`}
        </button>
      </div>
    </Drawer>
  )
}
