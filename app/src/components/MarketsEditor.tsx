import { useEffect, useRef, useState } from 'react'
import { Plus, RotateCcw, X } from 'lucide-react'
import type { PricedKind, WatchItem } from '../lib/types'
import { useStore, useStoreCtx } from '../lib/store'
import { MAX_WATCH_ITEMS, watchItems } from '../lib/markets'
import { quoteKey, SOURCE_LABEL } from '../lib/quotes'
import type { SearchHit } from '../lib/quotes'
import { usePrices } from '../lib/prices'
import { InstrumentSearch } from './InstrumentSearch'
import { Seg } from './ui'

const KINDS: { key: PricedKind; label: string }[] = [
  { key: 'security', label: 'Stocks and indices' },
  { key: 'crypto', label: 'Crypto' },
  { key: 'metal', label: 'Metals' },
  { key: 'mf', label: 'Mutual funds' },
]

const KIND_NAME: Record<PricedKind, string> = { security: 'Stock or index', crypto: 'Crypto', metal: 'Metal', mf: 'Mutual fund' }

/** Choose which instruments the markets strip follows. */
export function MarketsEditor() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const { refresh } = usePrices()
  const items = watchItems(store)
  const custom = store.settings.marketWatch !== undefined
  const [adding, setAdding] = useState(false)
  const [kind, setKind] = useState<PricedKind>('security')

  const full = items.length >= MAX_WATCH_ITEMS
  const taken = new Set(items.map(quoteKey))

  // A newly added instrument has no price yet: fetch it once the list has changed.
  const signature = items.map(quoteKey).join('|')
  const seen = useRef(signature)
  useEffect(() => {
    if (seen.current === signature) return
    seen.current = signature
    void refresh().catch(() => {})
  }, [signature, refresh])

  const add = (hit: SearchHit) => {
    mutate((d) => {
      const list = [...watchItems(d)]
      if (list.length >= MAX_WATCH_ITEMS || list.some((it) => quoteKey(it) === quoteKey(hit))) return
      const item: WatchItem = { kind: hit.kind, symbol: hit.symbol, name: hit.name }
      if (hit.ticker) item.ticker = hit.ticker
      d.settings.marketWatch = [...list, item]
    })
  }

  const remove = (item: WatchItem) =>
    mutate((d) => {
      d.settings.marketWatch = watchItems(d).filter((it) => quoteKey(it) !== quoteKey(item))
    })

  const move = (index: number, by: -1 | 1) =>
    mutate((d) => {
      const list = [...watchItems(d)]
      const to = index + by
      if (to < 0 || to >= list.length) return
      ;[list[index], list[to]] = [list[to], list[index]]
      d.settings.marketWatch = list
    })

  return (
    <div>
      {items.length === 0 ? (
        <p className="small muted" style={{ margin: '0 0 10px' }}>Nothing is being followed. Add an index, a share, a coin, a metal or a fund.</p>
      ) : (
        <div className="watch-list">
          {items.map((it, i) => (
            <div key={quoteKey(it)} className="watch-row">
              <span style={{ minWidth: 0, flex: 1 }}>
                <div className="txt" style={{ fontWeight: 600 }}>{it.name}</div>
                <div className="small muted txt">{[it.ticker ?? (it.kind === 'security' ? it.symbol : undefined), KIND_NAME[it.kind]].filter(Boolean).join(' · ')}</div>
              </span>
              <button className="iconbtn" title="Move up" aria-label={`Move ${it.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                <span aria-hidden="true">&uarr;</span>
              </button>
              <button className="iconbtn" title="Move down" aria-label={`Move ${it.name} down`} disabled={i === items.length - 1} onClick={() => move(i, 1)}>
                <span aria-hidden="true">&darr;</span>
              </button>
              <button className="iconbtn" title="Remove" aria-label={`Remove ${it.name}`} onClick={() => remove(it)}>
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="row wrap" style={{ marginTop: 10 }}>
        {!adding && (
          <button className="btn small" disabled={full} onClick={() => setAdding(true)} title={full ? `The strip holds up to ${MAX_WATCH_ITEMS}` : undefined}>
            <Plus size={13} /> Add
          </button>
        )}
        {custom && (
          <button
            className="btn small"
            onClick={() => {
              mutate((d) => {
                d.settings.marketWatch = undefined
              })
              setAdding(false)
            }}
          >
            <RotateCcw size={13} /> Use the default list
          </button>
        )}
        <span className="small muted">
          {items.length} of {MAX_WATCH_ITEMS}
        </span>
      </div>

      {adding && (
        <div className="subpanel">
          <div className="row between wrap" style={{ marginBottom: 10 }}>
            <Seg options={KINDS} value={kind} onChange={setKind} />
            <button className="btn small" onClick={() => setAdding(false)}>
              Done
            </button>
          </div>
          {full ? (
            <p className="small muted" style={{ margin: 0 }}>The strip holds up to {MAX_WATCH_ITEMS}. Remove one to add another.</p>
          ) : (
            <InstrumentSearch key={kind} kind={kind} onPick={add} taken={taken} />
          )}
          <p className="small muted" style={{ margin: '10px 0 0' }}>Prices from {SOURCE_LABEL[kind]}. Only the name you search for is sent.</p>
        </div>
      )}
    </div>
  )
}
