import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { Store } from './types'
import { emptyStore } from './types'
import { buildDemoStore } from './seed'
import { getStorage } from './storage'
import { clearPageStorage } from './caches'
import type { LoadResult } from './storage'
import { setCurrency, setDisplayConversion } from './format'
import { setRegion } from './terms'
import { fetchFxTable, fxStale, fxConvert, hasRate, mergeFxTables } from './fx'
import { fxInUse } from './selectors'
import { syncHoldingBalances } from './holdings'

function applyTheme(theme?: 'light' | 'dark' | 'system') {
  const mode = theme ?? 'system'
  const resolved = mode === 'system' ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : mode
  document.documentElement.dataset.theme = resolved
}

function applyEnv(s: Store) {
  setCurrency(s.settings.currencyCode, s.settings.locale)
  setRegion(s.settings.region)
  applyTheme(s.settings.theme)
  // "Show everything in my base currency": convert per-account amounts at display
  // time. Returns null when no rate is known so the native amount is shown rather
  // than a wrong one.
  if (s.settings.displayInBase) {
    const base = s.settings.currencyCode
    setDisplayConversion((code, n) => (code === base || hasRate(code, s.fx) ? fxConvert(n, code, base, s.fx) : null))
  } else {
    setDisplayConversion(null)
  }
}

/** Edits are written this long after the last one, so typing does not rewrite the file per keystroke. */
const SAVE_DELAY_MS = 400
const SAVE_RETRY_MS = 5000

type Unreadable = Extract<LoadResult, { status: 'unreadable' }>

interface StoreContextValue {
  store: Store | null // null once loading has finished = first run (onboarding)
  loading: boolean
  /** Set when stored data exists but could not be read. Nothing is saved while this is set. */
  unreadable: Unreadable | null
  /** True when the data came from the backup copy because the main file was damaged. */
  recovered: boolean
  lastSavedAt: number | null
  /** Why the most recent save failed, or null. The edits are still in memory. */
  saveError: string | null
  /** Changes whenever the whole dataset is swapped (restore, reset, erase), so screens
   * holding typed-but-unsaved text can discard it instead of writing it into new data. */
  epoch: number
  storageKind: 'electron' | 'browser' | 'capacitor'
  initDemo(): void
  /** Start with no records. `seed` customises the blank store (currency, region). */
  initEmpty(seed?: (s: Store) => void): void
  /** Clone-mutate-persist. All edits go through here. */
  mutate(fn: (draft: Store) => void): void
  replaceStore(next: Store): void
  /** Delete everything stored on this device and return to the welcome screen. */
  erase(): Promise<void>
  /** Write any pending edit now. Resolves once it is on disk, or the save has failed. */
  flush(): Promise<void>
  /** Read the stored data again (after fixing an unreadable file). */
  reload(): Promise<void>
  /** Keep the unreadable data under another name and start over. */
  startFresh(): Promise<void>
  openDataFolder(): void
  /** Fetch live FX rates into store.fx. Resolves false on network failure. */
  refreshFx(): Promise<boolean>
}

const Ctx = createContext<StoreContextValue | null>(null)

export function StoreProvider({ children }: { children: ReactNode }) {
  const storage = useMemo(() => getStorage(), [])
  const [store, setStore] = useState<Store | null>(null)
  const [loading, setLoading] = useState(true)
  const [unreadable, setUnreadable] = useState<Unreadable | null>(null)
  const [recovered, setRecovered] = useState(false)
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [epoch, setEpoch] = useState(0)

  // The latest store, readable synchronously. Edits are computed from this rather than
  // inside a state updater: updaters must be pure, and two edits made in the same tick
  // must each see the other's result.
  const current = useRef<Store | null>(null)
  // What still has to be written, and the write in flight.
  const pending = useRef<Store | null>(null)
  const saveTimer = useRef<number | undefined>(undefined)
  const writing = useRef<Promise<void>>(Promise.resolve())
  // Saving is off until a load has succeeded: a store that could not be read must
  // never be overwritten by whatever happens to be in memory.
  const canSave = useRef(false)
  const retry = useRef<() => Promise<void>>(() => Promise.resolve())

  const writeNow = useCallback((): Promise<void> => {
    window.clearTimeout(saveTimer.current)
    saveTimer.current = undefined
    const next = pending.current
    if (!next || !canSave.current) return writing.current
    pending.current = null
    writing.current = writing.current
      .then(() => storage.save(next))
      .then(
        () => {
          setLastSavedAt(Date.now())
          setSaveError(null)
        },
        (err: unknown) => {
          // Keep the edit queued, say so, and try again shortly: a locked file or a
          // full disk is often temporary, and the edit only exists in memory until then.
          if (!pending.current) pending.current = next
          setSaveError(err instanceof Error ? err.message : String(err))
          if (saveTimer.current === undefined) saveTimer.current = window.setTimeout(() => void retry.current(), SAVE_RETRY_MS)
        },
      )
    return writing.current
  }, [storage])
  retry.current = writeNow

  const persist = useCallback(
    (next: Store) => {
      pending.current = next
      window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => void writeNow(), SAVE_DELAY_MS)
    },
    [writeNow],
  )

  const flush = useCallback(async () => {
    await writeNow()
    // A write that was already running may have been for an older snapshot.
    if (pending.current) await writeNow()
  }, [writeNow])

  const commit = useCallback(
    (next: Store) => {
      current.current = next
      applyEnv(next)
      setStore(next)
      persist(next)
    },
    [persist],
  )

  const adopt = useCallback((result: LoadResult) => {
    if (result.status === 'unreadable') {
      canSave.current = false
      current.current = null
      setStore(null)
      setUnreadable(result)
      return
    }
    canSave.current = true
    setUnreadable(null)
    if (result.status === 'ok') {
      current.current = result.store
      applyEnv(result.store)
      setStore(result.store)
      setRecovered(!!result.recovered)
    } else {
      current.current = null
      setStore(null)
      setRecovered(false)
    }
  }, [])

  const reload = useCallback(async () => {
    let result: LoadResult
    try {
      result = await storage.load()
    } catch (err) {
      result = { status: 'unreadable', reason: 'error', detail: err instanceof Error ? err.message : String(err) }
    }
    adopt(result)
    setLoading(false)
  }, [storage, adopt])

  useEffect(() => {
    // Honour the OS light/dark setting on the screens shown before any store exists.
    applyTheme('system')
    void reload()
  }, [reload])

  // Nothing may be lost because the window closed, the tab was hidden, or the phone
  // put the app in the background a moment after an edit.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush()
    }
    const onLeave = () => void flush()
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onLeave)
    window.addEventListener('beforeunload', onLeave)
    storage.onBeforeClose?.(flush)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onLeave)
      window.removeEventListener('beforeunload', onLeave)
    }
  }, [flush, storage])

  // React to OS light/dark changes while the theme is set to "system".
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!mq) return
    const h = () => {
      if ((current.current?.settings.theme ?? 'system') === 'system') applyTheme('system')
    }
    mq.addEventListener?.('change', h)
    return () => mq.removeEventListener?.('change', h)
  }, [])

  const mutate = useCallback(
    (fn: (draft: Store) => void) => {
      const cur = current.current
      if (!cur) return
      const draft = structuredClone(cur)
      fn(draft)
      commit(draft)
    },
    [commit],
  )

  const refreshFx = useCallback(async () => {
    try {
      const table = await fetchFxTable()
      mutate((d) => {
        d.fx = mergeFxTables(d.fx, table)
        // Positions priced in another currency are re-totalled at the new rates.
        syncHoldingBalances(d)
      })
      return true
    } catch {
      return false
    }
  }, [mutate])

  // Auto-refresh rates once per app start when something is in a foreign currency and the cache is stale.
  const fxTried = useRef(false)
  useEffect(() => {
    if (!store || fxTried.current) return
    if (fxInUse(store) && fxStale(store.fx)) {
      fxTried.current = true
      void refreshFx()
    }
  }, [store, refreshFx])

  const swap = useCallback(
    (next: Store) => {
      canSave.current = true
      setUnreadable(null)
      setRecovered(false)
      setEpoch((e) => e + 1)
      commit(next)
    },
    [commit],
  )

  const value: StoreContextValue = useMemo(
    () => ({
      store,
      loading,
      unreadable,
      recovered,
      lastSavedAt,
      saveError,
      epoch,
      storageKind: storage.kind,
      initDemo: () => swap(buildDemoStore()),
      initEmpty: (seed) => {
        const next = emptyStore()
        seed?.(next)
        swap(next)
      },
      mutate,
      replaceStore: swap,
      erase: async () => {
        window.clearTimeout(saveTimer.current)
        pending.current = null
        await writing.current
        await storage.erase()
        clearPageStorage()
        current.current = null
        setStore(null)
        setRecovered(false)
        setLastSavedAt(null)
        setSaveError(null)
        setEpoch((e) => e + 1)
      },
      flush,
      reload,
      startFresh: async () => {
        await storage.setAside()
        adopt({ status: 'empty' })
      },
      openDataFolder: () => storage.openDataFolder?.(),
      refreshFx,
    }),
    [store, loading, unreadable, recovered, lastSavedAt, saveError, epoch, storage, swap, mutate, flush, reload, adopt, refreshFx],
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useStoreCtx(): StoreContextValue {
  const v = useContext(Ctx)
  if (!v) throw new Error('useStoreCtx outside provider')
  return v
}

/** Convenience for pages that only render once a store exists. */
export function useStore(): Store {
  const { store } = useStoreCtx()
  if (!store) throw new Error('useStore called before store initialized')
  return store
}
