import type { Store } from './types'
import { migrateStore } from './migrate'
import type { ProxyRequest, ProxyResponse } from './net'

export interface EmailScanRequest {
  host: string
  port: number
  secure: boolean
  user: string
  password?: string
  sinceDays?: number
  domains: string[]
}
export interface EmailScanMessage {
  from: string
  subject: string
  date?: string
  source: string // base64-encoded raw .eml
}
export interface EmailScanResponse {
  ok: boolean
  error?: string
  messages: EmailScanMessage[]
}

/** What the main process found on disk. It parses the file, so it knows more than "a string or null". */
type BridgeLoad = { status: 'ok'; json: string; recovered?: boolean } | { status: 'empty' } | { status: 'unreadable'; detail?: string }

interface MunoraBridge {
  platform: 'electron'
  loadStore(): Promise<BridgeLoad>
  saveStore(json: string): Promise<boolean>
  setAsideStore(): Promise<boolean>
  eraseStore(): Promise<boolean>
  openDataFolder(): Promise<boolean>
  /** Register the function the main process waits on before the window closes. */
  onBeforeClose?(flush: () => Promise<void>): void
  netFetch?(req: ProxyRequest): Promise<ProxyResponse>
  /** Ask where to save a file, then write it. `canceled` when the dialog was dismissed. */
  saveTextFile?(req: { name: string; text: string }): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
  /** Whether the OS keychain is available to encrypt saved keys and passwords. */
  secretsProtected?(): Promise<boolean>
  scanEmail?(req: EmailScanRequest): Promise<EmailScanResponse>
}

declare global {
  interface Window {
    munora?: MunoraBridge
  }
}

/**
 * The outcome of reading the store. "Nothing there yet" and "something is there but
 * it cannot be read" must never be confused: the first shows the welcome screen, the
 * second must not, because the next save would overwrite the user's file.
 */
export type LoadResult =
  | { status: 'ok'; store: Store; /** Loaded from the backup copy because the main file was unreadable. */ recovered?: boolean }
  | { status: 'empty' }
  | { status: 'unreadable'; reason: 'corrupt' | 'newer' | 'error'; detail?: string }

export interface StorageAdapter {
  kind: 'electron' | 'browser' | 'capacitor'
  load(): Promise<LoadResult>
  save(store: Store): Promise<void>
  /** Move the stored data out of the way, keeping it, so a fresh start cannot overwrite it. */
  setAside(): Promise<void>
  /** Remove everything this app has stored, backup copy included. */
  erase(): Promise<void>
  openDataFolder?: () => void
  /** Hook for platforms that can hold the window open until the last save lands. */
  onBeforeClose?(flush: () => Promise<void>): void
}

const LS_KEY = 'munora-store-v1'
/** Every file this app keeps for the store on a phone has a name that starts with this. */
const MOBILE_PREFIX = 'munora-data.'
const MOBILE_FILE = `${MOBILE_PREFIX}json`
const MOBILE_BAK = `${MOBILE_FILE}.bak`
const MOBILE_TMP = `${MOBILE_FILE}.tmp`

const detailOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Turn stored JSON text into a load result. */
export function interpret(json: string | null, recovered = false): LoadResult {
  if (json === null || json.trim() === '') return { status: 'empty' }
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { status: 'unreadable', reason: 'corrupt' }
  }
  const result = migrateStore(raw)
  if (result.ok) return recovered ? { status: 'ok', store: result.store, recovered } : { status: 'ok', store: result.store }
  if (result.reason === 'newer') return { status: 'unreadable', reason: 'newer', detail: `schema ${result.version}` }
  return { status: 'unreadable', reason: 'corrupt' }
}

function isCapacitorNative(): boolean {
  const c = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
  return !!(c && typeof c.isNativePlatform === 'function' && c.isNativePlatform())
}

/** The Filesystem plugin reports a missing file as OS-PLUG-FILE-0008. */
function isMissingFile(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null
  return e?.code === 'OS-PLUG-FILE-0008' || /does not exist|no such file|not found/i.test(e?.message ?? '')
}

function capacitorAdapter(): StorageAdapter {
  const fs = async () => {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem')
    return { Filesystem, at: { directory: Directory.Data, encoding: Encoding.UTF8 } as const, dir: Directory.Data }
  }
  /** Text of a file, null when it does not exist. Any other failure throws. */
  const read = async (path: string): Promise<string | null> => {
    const { Filesystem, at } = await fs()
    try {
      const res = await Filesystem.readFile({ path, ...at })
      return typeof res.data === 'string' ? res.data : null
    } catch (err) {
      if (isMissingFile(err)) return null
      throw err
    }
  }
  const remove = async (path: string) => {
    const { Filesystem, dir } = await fs()
    await Filesystem.deleteFile({ path, directory: dir }).catch(() => {})
  }
  const move = async (from: string, to: string) => {
    const { Filesystem, dir } = await fs()
    await Filesystem.rename({ from, to, directory: dir, toDirectory: dir })
  }
  const exists = async (path: string) => {
    const { Filesystem, dir } = await fs()
    return Filesystem.stat({ path, directory: dir }).then(
      () => true,
      () => false,
    )
  }

  // What is known about the main file on the device. Only a file known to hold a good
  // store is copied over the backup: copying a damaged file over the last good copy is
  // how one bad write would become permanent loss. A file that could not be read is
  // moved to another name before anything is written in its place. The desktop's main
  // process follows the same two rules.
  let mainFile: 'unknown' | 'ok' | 'missing' | 'unreadable' = 'unknown'

  /** Read the main file and note the state it is in. */
  const readMain = async (): Promise<LoadResult> => {
    mainFile = 'unknown'
    const raw = await read(MOBILE_FILE)
    const result = interpret(raw)
    mainFile = result.status === 'ok' ? 'ok' : raw === null || raw.trim() === '' ? 'missing' : 'unreadable'
    return result
  }

  return {
    kind: 'capacitor',
    load: async () => {
      try {
        const main = await readMain()
        if (main.status === 'ok' || (main.status === 'unreadable' && main.reason === 'newer')) return main
        if (mainFile === 'missing') {
          // On Android a rename removes the old file before the new one takes its name.
          // A save cut off between those two steps leaves the whole new store beside the
          // gap, so that save is finished here and nothing is lost.
          const pending = interpret(await read(MOBILE_TMP))
          if (pending.status === 'ok') {
            await move(MOBILE_TMP, MOBILE_FILE).then(
              () => {
                mainFile = 'ok'
              },
              () => {},
            )
            return pending
          }
        }
        // Missing or damaged: the copy kept from the previous save may still be good.
        const backup = interpret(await read(MOBILE_BAK), true)
        if (backup.status === 'ok') return backup
        // No main file, but a backup that cannot be read: that is not a first run.
        return main.status === 'empty' ? backup : main
      } catch (err) {
        return { status: 'unreadable', reason: 'error', detail: detailOf(err) }
      }
    },
    save: async (store) => {
      const { Filesystem, at, dir } = await fs()
      const data = JSON.stringify(store)
      if (mainFile === 'unknown') await readMain()
      // Write beside the real file first, so an interrupted write cannot leave it cut short.
      await Filesystem.writeFile({ path: MOBILE_TMP, data, ...at })
      if (mainFile === 'ok') {
        // The backup becomes the file as it stood before this save.
        await remove(MOBILE_BAK)
        await Filesystem.copy({ from: MOBILE_FILE, to: MOBILE_BAK, directory: dir, toDirectory: dir }).catch(() => {})
      } else if (mainFile === 'unreadable') {
        // Kept under another name. If even that fails the save stops here, with the
        // file untouched, because it may be the only copy of something.
        await move(MOBILE_FILE, `${MOBILE_PREFIX}unreadable-${Date.now()}.json`)
        mainFile = 'missing'
      }
      try {
        await move(MOBILE_TMP, MOBILE_FILE)
      } catch {
        // Where renaming over an existing file is refused, write in place instead.
        await Filesystem.writeFile({ path: MOBILE_FILE, data, ...at })
        await remove(MOBILE_TMP)
      }
      mainFile = 'ok'
    },
    setAside: async () => {
      // The data file, its backup and any half-finished save are all kept, under names
      // the app no longer reads.
      const aside = `${MOBILE_PREFIX}set-aside-${Date.now()}.json`
      await move(MOBILE_FILE, aside).catch(() => {})
      await move(MOBILE_BAK, `${aside}.bak`).catch(() => {})
      await move(MOBILE_TMP, `${aside}.tmp`).catch(() => {})
      mainFile = (await exists(MOBILE_FILE)) ? 'unreadable' : 'missing'
    },
    erase: async () => {
      const { Filesystem, dir } = await fs()
      // Every file this app wrote for the store: the data, its backup, a half-finished
      // save, and the copies set aside or kept as unreadable earlier.
      const names = new Set([MOBILE_FILE, MOBILE_BAK, MOBILE_TMP])
      try {
        const listing = await Filesystem.readdir({ path: '', directory: dir })
        for (const entry of listing.files) if (entry.name.startsWith(MOBILE_PREFIX)) names.add(entry.name)
      } catch {
        /* the folder could not be listed: the three known files are still removed */
      }
      for (const name of names) await remove(name)
      mainFile = 'missing'
    },
  }
}

export function getStorage(): StorageAdapter {
  // Mobile (Android via Capacitor): a single JSON file in app storage.
  if (isCapacitorNative()) return capacitorAdapter()

  // Desktop (Electron): file-backed store via the main process.
  const bridge = window.munora
  if (bridge) {
    return {
      kind: 'electron',
      load: async () => {
        try {
          const res = await bridge.loadStore()
          if (res.status === 'empty') return { status: 'empty' }
          if (res.status === 'unreadable') return { status: 'unreadable', reason: 'corrupt', detail: res.detail }
          return interpret(res.json, res.recovered)
        } catch (err) {
          return { status: 'unreadable', reason: 'error', detail: detailOf(err) }
        }
      },
      save: async (store) => {
        await bridge.saveStore(JSON.stringify(store))
      },
      setAside: async () => {
        await bridge.setAsideStore()
      },
      erase: async () => {
        await bridge.eraseStore()
      },
      openDataFolder: () => void bridge.openDataFolder(),
      onBeforeClose: (flush) => bridge.onBeforeClose?.(flush),
    }
  }

  // Browser dev.
  return {
    kind: 'browser',
    load: async () => {
      try {
        return interpret(localStorage.getItem(LS_KEY))
      } catch (err) {
        return { status: 'unreadable', reason: 'error', detail: detailOf(err) }
      }
    },
    save: async (store) => {
      localStorage.setItem(LS_KEY, JSON.stringify(store))
    },
    setAside: async () => {
      const cur = localStorage.getItem(LS_KEY)
      if (cur !== null) localStorage.setItem(`${LS_KEY}.set-aside-${Date.now()}`, cur)
      localStorage.removeItem(LS_KEY)
    },
    erase: async () => {
      // The store and every copy of it that was set aside earlier.
      const doomed: string[] = []
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key !== null && (key === LS_KEY || key.startsWith(`${LS_KEY}.`))) doomed.push(key)
      }
      for (const key of doomed) localStorage.removeItem(key)
    },
  }
}
