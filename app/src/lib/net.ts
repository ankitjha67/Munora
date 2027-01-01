// Network access shared by every feature that talks to the outside world: one place
// for the CORS-free transport, timeouts and JSON handling.

export interface ProxyRequest {
  url: string
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  /** Give up after this long. Bounded by the main process to 5 minutes. */
  timeoutMs?: number
}

export interface ProxyResponse {
  ok: boolean
  status: number
  body: string
}

/** A network failure a person can act on, as opposed to a programming error. */
export class NetError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message)
    this.name = 'NetError'
  }
}

const DEFAULT_TIMEOUT_MS = 20_000

function timeoutError(ms: number): NetError {
  return new NetError(`No response after ${Math.round(ms / 1000)}s. Check your connection and try again.`)
}

/** Reject if `p` has not settled within `ms`, so a hung transport never wedges the UI. */
export function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => Error = () => timeoutError(ms)): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Request an endpoint that does not send CORS headers (AI providers, quote feeds).
 * Transports, in order: the Electron main-process proxy, the Vite dev proxy (browser
 * preview), then plain fetch. On mobile, CapacitorHttp patches fetch to go native, so
 * plain fetch already bypasses CORS there.
 */
export async function proxiedFetch(req: ProxyRequest): Promise<ProxyResponse> {
  const method = req.method ?? (req.body === undefined ? 'GET' : 'POST')
  const headers = req.headers ?? {}
  const timeoutMs = req.timeoutMs ?? 300_000
  const bridge = window.munora
  if (bridge?.netFetch) {
    return withTimeout(bridge.netFetch({ url: req.url, method, headers, body: req.body, timeoutMs }), timeoutMs + 2_000)
  }
  if (import.meta.env.DEV) {
    const res = await fetch('/__net/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: req.url, method, headers, body: req.body, timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 2_000),
    })
    return (await res.json()) as ProxyResponse
  }
  const res = await fetch(req.url, { method, headers, body: req.body, signal: AbortSignal.timeout(timeoutMs) })
  return { ok: res.ok, status: res.status, body: await res.text() }
}

function describeFailure(err: unknown, timeoutMs: number): NetError {
  if (err instanceof NetError) return err
  const name = (err as { name?: string } | null)?.name
  if (name === 'TimeoutError' || name === 'AbortError') return timeoutError(timeoutMs)
  return new NetError(UNREACHABLE)
}

const UNREACHABLE = 'Could not reach the server. Check your connection and try again.'

/**
 * A reply with status 0 comes from the proxy, not the server: the request never got an
 * answer, and the body says why. A timeout and a refusal are told apart from a missing
 * connection, because "check your connection" is the wrong advice for both.
 */
function transportFailure(reason: string, timeoutMs: number): NetError {
  if (/timeout|timed out/i.test(reason)) return timeoutError(timeoutMs)
  if (/too large/i.test(reason)) return new NetError('The server sent more than the app accepts in one reply.')
  if (/redirect/i.test(reason)) return new NetError('The server sent the request on to another address, which the app does not follow.')
  return new NetError(UNREACHABLE)
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new NetError('The server sent a reply that could not be read.')
  }
}

/** True where a transport that CORS does not bind is on hand: the desktop app and the dev preview. */
function hasCorsFreeTransport(): boolean {
  return !!window.munora?.netFetch || import.meta.env.DEV
}

/**
 * GET a JSON document from a public API that sends CORS headers, with a timeout.
 *
 * A reply the browser withholds because the server sent no CORS header looks exactly
 * like having no connection: a bare failure with no status. Providers do drop the
 * header without notice (mfapi.in was seen doing it on some routes on 2026-12-31), so
 * where a CORS-free transport exists the request is tried once more through it before
 * giving up. A feed known to need that transport should call proxiedJson directly: a
 * withheld reply has still cost the provider a request.
 */
export async function fetchJson<T>(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const name = (err as { name?: string } | null)?.name
    const timedOut = name === 'TimeoutError' || name === 'AbortError'
    if (!timedOut && hasCorsFreeTransport()) return proxiedJson<T>(url, {}, timeoutMs)
    throw describeFailure(err, timeoutMs)
  }
  if (!res.ok) throw new NetError(`The server answered HTTP ${res.status}.`, res.status)
  return parseJson<T>(await res.text())
}

/** GET a JSON document through the CORS-free transport (for feeds without CORS headers). */
export async function proxiedJson<T>(url: string, headers: Record<string, string> = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  let res: ProxyResponse
  try {
    res = await proxiedFetch({ url, method: 'GET', headers, timeoutMs })
  } catch (err) {
    throw describeFailure(err, timeoutMs)
  }
  if (!res.ok) {
    // status 0 is the transport itself failing (offline, DNS, timed out, refused), not the server.
    if (res.status === 0) throw transportFailure(res.body, timeoutMs)
    throw new NetError(`The server answered HTTP ${res.status}.`, res.status)
  }
  return parseJson<T>(res.body)
}

/** Run `fn` over `items` with at most `limit` in flight, preserving order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return out
}
