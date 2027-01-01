import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useStoreCtx } from './store'
import type { Quote } from './quotes'
import { fetchQuotes, quoteKey, QUOTE_TTL_MS } from './quotes'
import { applyQuotes, holdingCurrencies, holdingRefs, pricesStale, syncHoldingBalances } from './holdings'
import { loadWatchQuotes, saveWatchQuotes, watchItems } from './markets'
import { fxStale, hasRate } from './fx'
import { hasSettleable, plansDue, settleDue } from './recurring'
import { dueSignature, fetchDueHistories } from './recurringSync'
import { todayISO } from './dates'

// Live prices for holdings and the markets strip. One refresh fetches both, writes the
// holdings' prices into the store, and re-syncs the balances of the accounts that hold
// them, so net worth follows the market without anyone typing a valuation. The same
// refresh adds the instalments of recurring investments that have fallen due.

/** How long to leave an instalment that could not be priced before asking the feed again. */
const SETTLE_RETRY_MS = 30 * 60 * 1000

interface PricesContextValue {
  refreshing: boolean
  /** Why an instrument has no fresh price, keyed by `kind:symbol`. */
  errors: ReadonlyMap<string, string>
  /** Latest quotes for the markets strip. */
  watch: ReadonlyMap<string, Quote>
  /** When prices were last fetched in this session, epoch ms. */
  checkedAt: number | null
  /** Fetch prices now. `force` bypasses the short-lived quote cache. */
  refresh(force?: boolean): Promise<void>
  /** Add the instalments of recurring investments that have fallen due. `force` retries at once. */
  settle(force?: boolean): Promise<void>
  /** Why a recurring investment's instalments could not be added, keyed by its id. */
  recurringIssues: ReadonlyMap<string, string>
}

const Ctx = createContext<PricesContextValue | null>(null)

export function PricesProvider({ children }: { children: ReactNode }) {
  const { store, mutate, refreshFx } = useStoreCtx()
  const [refreshing, setRefreshing] = useState(false)
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map())
  const [watch, setWatch] = useState<ReadonlyMap<string, Quote>>(() => loadWatchQuotes())
  const [checkedAt, setCheckedAt] = useState<number | null>(null)

  // The refresh outlives the render that started it, so it reads the store through a ref.
  const storeRef = useRef(store)
  storeRef.current = store
  const running = useRef<Promise<void> | null>(null)

  const [recurringIssues, setRecurringIssues] = useState<ReadonlyMap<string, string>>(new Map())
  const settling = useRef<Promise<void> | null>(null)
  const lastSettle = useRef({ signature: '', at: 0 })

  const settle = useCallback(
    (force = false): Promise<void> => {
      if (settling.current) return settling.current
      const run = (async () => {
        try {
          const before = storeRef.current
          if (!before) return
          const today = todayISO()
          const signature = dueSignature(before, today)
          if (!signature) {
            setRecurringIssues((prev) => (prev.size === 0 ? prev : new Map()))
            return
          }
          // The same instalments, still unpriced a moment ago: wait before asking again.
          if (!force && signature === lastSettle.current.signature && Date.now() - lastSettle.current.at < SETTLE_RETRY_MS) return
          lastSettle.current = { signature, at: Date.now() }
          const { histories, errors } = await fetchDueHistories(before, today)
          const issues = new Map(errors)
          const now = storeRef.current
          if (now && hasSettleable(now, histories, today)) {
            mutate((d) => {
              for (const [id, result] of settleDue(d, histories, today)) {
                if (result.problem === 'currency') issues.set(id, 'The holding it buys is priced in another currency now. Remove this recurring investment and add it again.')
              }
            })
          }
          setRecurringIssues(issues)
        } finally {
          settling.current = null
        }
      })()
      settling.current = run
      return run
    },
    [mutate],
  )

  const refresh = useCallback(
    (force = false): Promise<void> => {
      if (running.current) return running.current
      const run = (async () => {
        const before = storeRef.current
        if (!before) return
        setRefreshing(true)
        try {
          const items = watchItems(before)
          const batch = await fetchQuotes([...holdingRefs(before), ...items.map(({ kind, symbol }) => ({ kind, symbol }))], force ? 0 : QUOTE_TTL_MS)
          const failures = new Map(batch.errors)

          const now = storeRef.current
          if (now && holdingRefs(now).length > 0) {
            // Positions priced in another currency need a rate before they can be totalled.
            const base = now.settings.currencyCode
            const foreign = holdingCurrencies(now).filter((c) => c !== base)
            if (foreign.some((c) => !hasRate(c, now.fx)) || (foreign.length > 0 && fxStale(now.fx))) await refreshFx()
            mutate((d) => {
              for (const h of applyQuotes(d, batch.quotes).mismatched) {
                failures.set(quoteKey(h), `The feed now quotes ${h.symbol} in a different currency. Remove the holding and add it again.`)
              }
              d.pricesCheckedAt = Date.now()
              syncHoldingBalances(d)
            })
          }

          setWatch((prev) => {
            const next = new Map(prev)
            for (const [key, q] of batch.quotes) next.set(key, q)
            saveWatchQuotes(next, items)
            return next
          })
          setErrors(failures)
          setCheckedAt(Date.now())
          // After the quotes, so a holding started by an instalment is totalled at a live price.
          await settle(force).catch(() => {})
        } finally {
          setRefreshing(false)
          running.current = null
        }
      })()
      running.current = run
      return run
    },
    [mutate, refreshFx, settle],
  )

  // Once per launch, and again whenever the window comes back after the prices have
  // gone stale. Only when there are holdings: the markets strip alone is fetched when
  // its page is opened, so an app with no positions makes no price requests at start.
  const autoOn = store?.settings.autoRefreshPrices !== false
  useEffect(() => {
    const maybe = () => {
      const s = storeRef.current
      if (!s || document.visibilityState === 'hidden') return
      if (!autoOn) {
        // No requests are made unasked. Fixed contributions need no price, so they are still added.
        const today = todayISO()
        if (hasSettleable(s, new Map(), today)) mutate((d) => void settleDue(d, new Map(), today))
        return
      }
      if (pricesStale(s, QUOTE_TTL_MS)) void refresh().catch(() => {})
      // A plan can be due with no holding to price yet: its first instalment starts one.
      else if (plansDue(s, todayISO()).length > 0) void settle().catch(() => {})
    }
    maybe()
    document.addEventListener('visibilitychange', maybe)
    return () => document.removeEventListener('visibilitychange', maybe)
  }, [autoOn, refresh, settle, mutate])

  const value = useMemo(
    () => ({ refreshing, errors, watch, checkedAt, refresh, settle, recurringIssues }),
    [refreshing, errors, watch, checkedAt, refresh, settle, recurringIssues],
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function usePrices(): PricesContextValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('usePrices outside provider')
  return v
}
