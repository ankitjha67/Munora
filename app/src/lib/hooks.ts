import { useEffect, useRef, useState } from 'react'
import { todayISO } from './dates'

/** Measure a container's width (for responsive SVG charts). */
export function useMeasure<T extends HTMLElement>(): [React.RefObject<T | null>, { width: number; height: number }] {
  const ref = useRef<T | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect
      setSize({ width: r.width, height: r.height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, size]
}

/**
 * Today's local date (YYYY-MM-DD), re-rendering when it changes. Checked every minute
 * and whenever the window comes back, so a session left open overnight rolls over.
 */
export function useToday(): string {
  const [today, setToday] = useState(todayISO)
  useEffect(() => {
    const check = () => setToday((prev) => (prev === todayISO() ? prev : todayISO()))
    const timer = setInterval(check, 60_000)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
    }
  }, [])
  return today
}

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

// ---------- search as you type ----------

/** The last search that finished: what it was for and how it ended. */
export interface SearchState<T> {
  term: string
  results: T[]
  error: string | null
}

/** What a search box should show for the text in it right now. */
export interface SearchView<T> {
  /** The newest results. They stay up while the next search runs; empty below the minimum length. */
  results: T[]
  /** The search for the text in the box has not finished yet. */
  busy: boolean
  /** Why the search for the text in the box failed, if it did. */
  error: string | null
  /** The search for the text in the box finished: `results` are its results, even if there are none. */
  done: boolean
}

/**
 * Work out the view from the text in the box (`live`), the settled text a search runs
 * for (`term`) and the last search that finished. "Busy" is never stored, so it cannot
 * stay on by mistake: it is true exactly while what finished is not the search for
 * what is typed, and false the moment the box drops below the minimum length.
 */
export function searchView<T>(live: string, term: string, state: SearchState<T> | null, minChars: number): SearchView<T> {
  const active = live.length >= minChars
  const current = active && state !== null && term === live && state.term === live
  return {
    results: active && state ? state.results : [],
    busy: active && !current,
    error: current && state ? state.error : null,
    done: current,
  }
}

/**
 * Run one search and hand its outcome to `apply`, unless the returned function was
 * called first. That function is what makes an older reply unable to replace a newer
 * one: the caller cancels the search for the previous term before starting the next.
 * A term below the minimum length clears the outcome without asking anything.
 *
 * The search is handed a signal that fires at the same moment, so one that would ask
 * its source a second time can skip that for an answer nobody is waiting for.
 */
export function startSearch<T>(term: string, minChars: number, search: (term: string, abandoned: AbortSignal) => Promise<T[]>, apply: (state: SearchState<T> | null) => void): () => void {
  if (term.length < minChars) {
    apply(null)
    return () => {}
  }
  let wanted = true
  const abandoned = new AbortController()
  search(term, abandoned.signal).then(
    (results) => {
      if (wanted) apply({ term, results, error: null })
    },
    (err: unknown) => {
      if (wanted) apply({ term, results: [], error: err instanceof Error ? err.message : String(err) })
    },
  )
  return () => {
    wanted = false
    abandoned.abort()
  }
}

/**
 * Search as the user types: waits for a pause, searches from `minChars` characters on,
 * and reports results, busy and error for the text currently in the box. A reply that
 * arrives late, for text that has since changed, is ignored.
 */
export function useAsyncSearch<T>(query: string, search: (term: string, abandoned: AbortSignal) => Promise<T[]>, options: { minChars?: number; delayMs?: number } = {}): SearchView<T> {
  const minChars = options.minChars ?? 3
  const live = query.trim()
  const term = useDebounced(live, options.delayMs ?? 400)
  const [state, setState] = useState<SearchState<T> | null>(null)
  // The newest `search` is used without restarting the search when its identity changes.
  const searchRef = useRef(search)
  useEffect(() => {
    searchRef.current = search
  })
  useEffect(() => startSearch(term, minChars, (t, abandoned) => searchRef.current(t, abandoned), setState), [term, minChars])
  return searchView(live, term, state, minChars)
}
