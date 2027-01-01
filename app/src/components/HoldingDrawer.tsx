import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Trash2 } from 'lucide-react'
import type { Holding, HoldingKind, MetalUnit, PricedKind } from '../lib/types'
import { useStore, useStoreCtx } from '../lib/store'
import { usePrices } from '../lib/prices'
import { fetchQuotes, quoteKey, SOURCE_LABEL } from '../lib/quotes'
import type { SearchHit } from '../lib/quotes'
import { deleteHolding, HOLDING_ACCOUNT_TYPES, holdingsInAccount, KIND_LABEL, marketValue, METAL_UNITS, PURITIES, plansInto, saveHolding, unitPrice } from '../lib/holdings'
import { term } from '../lib/terms'
import { CURRENCIES } from '../lib/constants'
import { fmtMoneyIn, fmtPriceIn, fmtTime, fmtDay } from '../lib/format'
import { localISODate } from '../lib/dates'
import { Drawer } from './ui'
import { InstrumentSearch } from './InstrumentSearch'
import { newId } from '../lib/ids'

interface Picked {
  symbol: string
  name: string
  ticker?: string
  /** Empty until a first quote says what the instrument trades in. */
  currency: string
  price?: number
  prevClose?: number
  priceAt?: number
}

const KINDS: HoldingKind[] = ['security', 'mf', 'crypto', 'metal', 'cash']

const QUANTITY_LABEL: Record<HoldingKind, string> = {
  security: 'Shares or units held',
  mf: 'Units held',
  crypto: 'Coins held',
  metal: 'Weight held',
  cash: 'Amount',
}

/** What a feed always quotes in, where that is fixed. Stocks vary by exchange. */
const FIXED_CURRENCY: Partial<Record<HoldingKind, string>> = { crypto: 'USD', metal: 'USD', mf: 'INR' }

const asOf = (ts: number) => (localISODate(new Date(ts)) === localISODate(new Date()) ? fmtTime(ts) : fmtDay(localISODate(new Date(ts))))

/** Add or edit one position inside an investment or retirement account. */
export default function HoldingDrawer({ holding, defaultAccountId, onClose }: { holding: Holding | null; defaultAccountId?: string; onClose: () => void }) {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const { refresh } = usePrices()

  const accounts = store.accounts.filter((a) => HOLDING_ACCOUNT_TYPES.includes(a.type) && (!a.hidden || a.id === holding?.accountId))
  const [accountId, setAccountId] = useState(holding?.accountId ?? (accounts.some((a) => a.id === defaultAccountId) ? defaultAccountId! : (accounts[0]?.id ?? '')))
  const [kind, setKind] = useState<HoldingKind>(holding?.kind ?? 'security')
  const [picked, setPicked] = useState<Picked | null>(
    holding && holding.kind !== 'cash' && !holding.manualPrice
      ? { symbol: holding.symbol, name: holding.name, ticker: holding.ticker, currency: holding.currency, price: holding.price, prevClose: holding.prevClose, priceAt: holding.priceAt }
      : null,
  )
  const [manual, setManual] = useState(!!holding?.manualPrice)
  const [manualName, setManualName] = useState(holding?.manualPrice ? holding.name : '')
  const [manualPrice, setManualPrice] = useState(holding?.manualPrice && holding.price !== undefined ? String(holding.price) : '')
  const [manualCurrency, setManualCurrency] = useState(holding?.manualPrice ? holding.currency : store.settings.currencyCode)
  const [quantity, setQuantity] = useState(holding ? String(holding.quantity) : '')
  const [cost, setCost] = useState(holding?.costBasis !== undefined ? String(holding.costBasis) : '')
  const [unit, setUnit] = useState<MetalUnit>(holding?.unit ?? 'g')
  const [purity, setPurity] = useState(holding?.purity ?? 1)
  const [quoteBusy, setQuoteBusy] = useState(false)
  const [quoteError, setQuoteError] = useState('')
  const pickSeq = useRef(0)

  const account = accounts.find((a) => a.id === accountId)
  const accountCurrency = account?.currency || store.settings.currencyCode
  const isCash = kind === 'cash'
  const currency = isCash ? accountCurrency : manual ? manualCurrency : (picked?.currency ?? '')

  const changeKind = (k: HoldingKind) => {
    pickSeq.current++
    setKind(k)
    setPicked(null)
    setManual(false)
    setQuoteBusy(false)
    setQuoteError('')
  }

  const pick = async (hit: SearchHit) => {
    const seq = ++pickSeq.current
    setPicked({ symbol: hit.symbol, name: hit.name, ticker: hit.ticker, currency: FIXED_CURRENCY[kind] ?? '' })
    setQuoteError('')
    setQuoteBusy(true)
    const ref = { kind: kind as PricedKind, symbol: hit.symbol }
    const batch = await fetchQuotes([ref])
    // The user may have picked something else, or changed kind, while this was in flight.
    if (seq !== pickSeq.current) return
    const q = batch.quotes.get(quoteKey(ref))
    if (q) setPicked((p) => (p ? { ...p, currency: q.currency, price: q.price, prevClose: q.prevClose, priceAt: q.at } : p))
    else setQuoteError(batch.errors.get(quoteKey(ref)) ?? 'No price is available for this right now.')
    setQuoteBusy(false)
  }

  const qty = Number(quantity)
  const costNum = cost.trim() === '' ? undefined : Number(cost)
  const priceNum = manual ? Number(manualPrice) : picked?.price
  const validQty = Number.isFinite(qty) && qty > 0
  const validCost = costNum === undefined || (Number.isFinite(costNum) && costNum >= 0)
  const validInstrument = isCash || (manual ? manualName.trim() !== '' && Number.isFinite(priceNum) && (priceNum ?? 0) > 0 && !!manualCurrency : !!picked && !!picked.currency)
  const canSave = !!account && validQty && validCost && validInstrument && !quoteBusy

  const draft: Holding | null =
    account && validInstrument
      ? {
          id: holding?.id ?? '',
          accountId,
          kind,
          symbol: isCash || manual ? '' : picked!.symbol,
          name: isCash ? 'Cash' : manual ? manualName.trim() : picked!.name,
          ticker: isCash || manual ? undefined : picked!.ticker,
          quantity: validQty ? qty : 0,
          unit: kind === 'metal' ? unit : undefined,
          purity: kind === 'metal' ? purity : undefined,
          currency,
          costBasis: isCash ? undefined : costNum,
          price: isCash ? undefined : priceNum,
          prevClose: isCash || manual ? undefined : picked!.prevClose,
          priceAt: isCash ? undefined : manual ? (holding?.manualPrice && holding.price === priceNum ? holding.priceAt : Date.now()) : picked!.priceAt,
          manualPrice: manual && !isCash ? true : undefined,
        }
      : null

  const save = () => {
    if (!canSave || !draft) return
    const rec: Holding = { ...draft, id: holding?.id ?? newId('hld') }
    mutate((d) => {
      saveHolding(d, rec)
    })
    // Picks up a first price, and an exchange rate if this is a new currency.
    if (!isCash && !manual) void refresh().catch(() => {})
    onClose()
  }

  const remove = () => {
    if (!holding) return
    const last = holdingsInAccount(store, holding.accountId) === 1
    const owner = store.accounts.find((a) => a.id === holding.accountId)?.name ?? 'its account'
    // Left behind, a recurring investment would start the same holding again at its next instalment.
    const feeding = plansInto(store, holding.id).length
    const alsoPlans = feeding > 0 ? ` The ${feeding === 1 ? term('recurringOne') : `${feeding} recurring investments`} into it ${feeding === 1 ? 'is' : 'are'} removed too.` : ''
    if (!window.confirm(`Remove ${holding.name}?${alsoPlans}${last ? ` It is the last holding in ${owner}, so that account's balance becomes 0. You can set a balance by hand on the Accounts page.` : ''}`)) return
    mutate((d) => {
      deleteHolding(d, holding.id)
    })
    onClose()
  }

  if (accounts.length === 0) {
    return (
      <Drawer onClose={onClose}>
        <h3>Add holding</h3>
        <p className="muted" style={{ marginTop: 10 }}>
          Holdings live inside an investment or retirement account, so the account's balance can follow their prices. Add one first, then come back.
        </p>
        <div className="row" style={{ marginTop: 16 }}>
          <button className="btn" onClick={onClose}>Close</button>
          <div className="spacer" />
          <Link className="btn primary" to="/accounts" onClick={onClose}>Go to Accounts</Link>
        </div>
      </Drawer>
    )
  }

  const shownUnitPrice = draft && !isCash ? unitPrice(draft) : undefined
  const worth = draft && validQty ? marketValue(draft) : undefined

  return (
    <Drawer onClose={onClose}>
      <div className="row between">
        <h3>{holding ? 'Edit holding' : 'Add holding'}</h3>
        {holding && (
          <button className="iconbtn" onClick={remove} title="Remove holding" aria-label="Remove holding">
            <Trash2 />
          </button>
        )}
      </div>

      <div className="field-row">
        <div className="field">
          <label htmlFor="hld-account">Account</label>
          <select id="hld-account" className="control" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.currency && a.currency !== store.settings.currencyCode ? ` (${a.currency})` : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="hld-kind">What is it</label>
          <select id="hld-kind" className="control" value={kind} disabled={!!holding} onChange={(e) => changeKind(e.target.value as HoldingKind)}>
            {KINDS.map((k) => (
              <option key={k} value={k}>{KIND_LABEL[k]}</option>
            ))}
          </select>
        </div>
      </div>

      {!isCash && !manual && !picked && (
        <div className="field">
          <label htmlFor="hold-find">Find it</label>
          <InstrumentSearch key={kind} kind={kind as PricedKind} onPick={pick} inputId="hold-find" />
          <button type="button" className="btn small" style={{ marginTop: 10 }} onClick={() => setManual(true)}>
            Not listed? Enter a price by hand
          </button>
        </div>
      )}

      {!isCash && !manual && picked && (
        <div className="field">
          <label>Instrument</label>
          <div className="val-calc" style={{ marginTop: 0, justifyContent: 'space-between' }}>
            <span style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{picked.name}</div>
              <div className="small muted">
                {[picked.ticker ?? (kind === 'security' ? picked.symbol : undefined), SOURCE_LABEL[kind as PricedKind]].filter(Boolean).join(' · ')}
                {quoteBusy && ' · fetching price…'}
                {!quoteBusy && shownUnitPrice !== undefined && ` · ${fmtPriceIn(picked.currency, shownUnitPrice)}${kind === 'metal' ? ` per ${unit === 'oz' ? 'oz' : unit}` : ''}`}
                {!quoteBusy && picked.priceAt !== undefined && ` · as of ${asOf(picked.priceAt)}`}
              </div>
            </span>
            {!holding && (
              <button type="button" className="btn small" onClick={() => changeKind(kind)}>
                Change
              </button>
            )}
          </div>
          {quoteError && (
            <div className="small red" style={{ marginTop: 8 }}>
              {quoteError}{' '}
              {picked.currency
                ? 'You can still save it; it is valued at cost until a price arrives.'
                : 'Without a first price its currency is unknown, so enter the price by hand instead.'}
              {!picked.currency && (
                <button type="button" className="btn small" style={{ marginLeft: 8 }} onClick={() => { setManual(true); setManualName(picked.name) }}>
                  Enter by hand
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {!isCash && manual && (
        <>
          <div className="field">
            <label htmlFor="hld-name">Name</label>
            <input id="hld-name" className="control" value={manualName} onChange={(e) => setManualName(e.target.value)} placeholder="Company shares, a private fund…" autoFocus />
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="hld-mprice">Price per {kind === 'metal' ? 'troy ounce' : 'unit'}</label>
              <input id="hld-mprice" className="control" type="number" inputMode="decimal" min="0" step="any" value={manualPrice} onChange={(e) => setManualPrice(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="hld-mcur">Currency</label>
              <select id="hld-mcur" className="control" value={manualCurrency} onChange={(e) => setManualCurrency(e.target.value)}>
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
          </div>
          <p className="small muted" style={{ margin: '6px 0 0' }}>
            A hand-entered price is not refreshed. Edit the holding when the price changes.
            {!holding && (
              <button type="button" className="btn small" style={{ marginLeft: 8 }} onClick={() => setManual(false)}>
                Search instead
              </button>
            )}
          </p>
        </>
      )}

      {kind === 'metal' && (
        <div className="field-row">
          <div className="field">
            <label htmlFor="hld-unit">Weighed in</label>
            <select id="hld-unit" className="control" value={unit} onChange={(e) => setUnit(e.target.value as MetalUnit)}>
              {METAL_UNITS.map((u) => (
                <option key={u.key} value={u.key}>{u.label}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="hld-purity">Purity</label>
            <select id="hld-purity" className="control" value={String(purity)} onChange={(e) => setPurity(Number(e.target.value))}>
              {PURITIES.map((p) => (
                <option key={p.label} value={String(p.value)}>{p.label}</option>
              ))}
            </select>
          </div>
        </div>
      )}

      <div className="field-row">
        <div className="field">
          <label htmlFor="hld-qty">{QUANTITY_LABEL[kind]}{isCash ? ` (${accountCurrency})` : ''}</label>
          <input id="hld-qty" className="control" type="number" inputMode="decimal" min="0" step="any" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        </div>
        {!isCash && (
          <div className="field">
            <label htmlFor="hld-cost">Total paid{currency ? ` in ${currency}` : ''} (optional)</label>
            <input id="hld-cost" className="control" type="number" inputMode="decimal" min="0" step="any" value={cost} onChange={(e) => setCost(e.target.value)} />
          </div>
        )}
      </div>
      {quantity !== '' && !validQty && <div className="small red" style={{ marginTop: 6 }}>Enter a quantity above zero.</div>}
      {!validCost && <div className="small red" style={{ marginTop: 6 }}>The amount paid cannot be negative.</div>}

      {worth !== undefined && currency && (
        <p className="small muted" style={{ marginTop: 12 }}>
          Worth <b className="num" style={{ color: 'var(--ink)' }}>{fmtMoneyIn(currency, worth)}</b> at the latest price
          {costNum !== undefined && costNum > 0 && validCost && (
            <>
              , a {worth >= costNum ? 'gain' : 'loss'} of <b className={`num ${worth >= costNum ? 'green' : 'red'}`}>{fmtMoneyIn(currency, Math.abs(worth - costNum))}</b>
            </>
          )}
          . {account?.name}'s balance follows the total of its holdings.
        </p>
      )}

      <div className="row" style={{ marginTop: 20, justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!canSave} onClick={save}>
          {holding ? 'Save changes' : 'Add holding'}
        </button>
      </div>
    </Drawer>
  )
}
