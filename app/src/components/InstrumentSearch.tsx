import { useEffect, useState } from 'react'
import { Search, Plus } from 'lucide-react'
import type { PricedKind } from '../lib/types'
import { useDebounced } from '../lib/hooks'
import { searchInstruments } from '../lib/quotes'
import type { SearchHit } from '../lib/quotes'

const PLACEHOLDER: Record<PricedKind, string> = {
  security: 'Name or ticker, e.g. Apple, RELIANCE, VWRL',
  crypto: 'Coin name or symbol, e.g. Bitcoin',
  metal: 'Gold, silver, platinum or palladium',
  mf: 'Scheme name, e.g. Parag Parikh Flexi Cap',
}

/** Fewest characters each feed needs before a search is worth sending. */
const MIN_CHARS: Record<PricedKind, number> = { security: 2, crypto: 2, metal: 0, mf: 3 }

/** Live search over one kind of instrument. Remount (key by kind) to reset it. */
export function InstrumentSearch({ kind, onPick, taken, inputId }: { kind: PricedKind; onPick: (hit: SearchHit) => void; taken?: ReadonlySet<string>; /** Set when a visible label points at the field. */ inputId?: string }) {
  const [q, setQ] = useState('')
  const dq = useDebounced(q, 350)
  const [results, setResults] = useState<SearchHit[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [searched, setSearched] = useState(false)

  useEffect(() => {
    // A slower reply for an earlier query must never replace a newer one, and a
    // search nobody is waiting for should not be sent to its source a second time.
    let alive = true
    const abandoned = new AbortController()
    setError('')
    if (dq.trim().length < MIN_CHARS[kind]) {
      setResults([])
      setBusy(false)
      setSearched(false)
      return
    }
    setBusy(true)
    searchInstruments(kind, dq, abandoned.signal)
      .then((r) => {
        if (!alive) return
        setResults(r)
        setSearched(true)
      })
      .catch((e: unknown) => {
        if (!alive) return
        setResults([])
        setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (alive) setBusy(false)
      })
    return () => {
      alive = false
      abandoned.abort()
    }
  }, [dq, kind])

  return (
    <>
      <div className="search-wrap" style={{ maxWidth: 'none' }}>
        <Search />
        <input id={inputId} className="control" aria-label={inputId ? undefined : 'Search'} placeholder={PLACEHOLDER[kind]} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      </div>
      {busy && <div className="small muted" style={{ marginTop: 8 }}>Searching…</div>}
      {error && <div className="small red" style={{ marginTop: 8 }}>{error}</div>}
      {!busy && !error && searched && results.length === 0 && <div className="small muted" style={{ marginTop: 8 }}>No matches. Check the spelling, or try the exchange ticker.</div>}
      {results.length > 0 && (
        <div className="search-results">
          {results.map((r) => {
            const used = taken?.has(`${r.kind}:${r.symbol}`)
            return (
              <button key={`${r.kind}:${r.symbol}`} type="button" className="search-row" disabled={used} onClick={() => onPick(r)}>
                <span style={{ minWidth: 0 }}>
                  <div className="txt">{r.name}</div>
                  <div className="small muted txt">{[r.ticker ?? (r.kind === 'security' ? r.symbol : undefined), r.detail].filter(Boolean).join(' · ')}</div>
                </span>
                {used ? <span className="small muted">added</span> : <Plus size={15} style={{ flexShrink: 0 }} />}
              </button>
            )
          })}
        </div>
      )}
    </>
  )
}
