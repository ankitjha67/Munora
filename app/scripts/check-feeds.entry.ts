// Asks every keyless data feed the app uses for one real answer and checks that the
// app's own parsers still understand it. The feeds belong to other people and can
// change or disappear without notice, so this is worth a run before a release.
// It needs a network connection, which is why it is not part of `npm test`.
//
// This is the Node runner. `npm run check:feeds:desktop` runs the same checks inside
// the real desktop app.

import '../tests/setup'
import { runFeedChecks } from './feed-checks'
import type { ProxyRequest, ProxyResponse } from '../src/lib/net'

// ---------- the desktop app's two ways out, reproduced ----------
// The desktop app reaches a feed in one of two ways: straight from the page, where the
// browser hands over a reply only if the server allowed cross-origin reading (CORS),
// or through the main-process proxy, which has no such rule. Node has no such rule
// either, so run as plain Node a feed that stops sending the header would pass here and
// then fail for everyone on the desktop. The two transports are therefore rebuilt
// below: a request the app makes from the page is refused unless its reply carries the
// header, exactly as the browser would refuse it, and the refusal is written down.

/** The origin the packaged desktop app's page has. */
const PAGE_ORIGIN = 'app://bundle'
/** Request headers a page may send cross-origin without the browser asking first. */
const NO_PREFLIGHT = new Set(['accept', 'accept-language', 'content-language'])

const realFetch = globalThis.fetch
const transport = {
  direct: 0,
  proxied: 0,
  /** Addresses read from the page whose reply the browser would have withheld. */
  withheld: new Set<string>(),
  /** Addresses read from the page with a header that makes the browser ask permission first. */
  preflight: new Set<string>(),
}
/** An address without its query, so one route is reported once. */
const route = (url: string) => url.replace(/[?#].*$/, '')

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  transport.direct++
  const headers = new Headers(init?.headers)
  for (const name of headers.keys()) if (!NO_PREFLIGHT.has(name.toLowerCase())) transport.preflight.add(`${route(url)} (${name})`)
  headers.set('Origin', PAGE_ORIGIN)
  const res = await realFetch(input, { ...init, headers })
  const allowed = res.headers.get('access-control-allow-origin')
  if (allowed !== '*' && allowed !== PAGE_ORIGIN) {
    transport.withheld.add(route(url))
    await res.body?.cancel()
    throw new TypeError('Failed to fetch')
  }
  return res
}) as typeof fetch

/** Stands in for the main-process proxy (electron/main.cjs): no CORS, same reply shape. */
async function netFetch(req: ProxyRequest): Promise<ProxyResponse> {
  transport.proxied++
  try {
    const res = await realFetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(req.timeoutMs ?? 300_000) })
    return { ok: res.ok, status: res.status, body: await res.text() }
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) }
  }
}
;(globalThis as unknown as { munora: { netFetch: typeof netFetch } }).munora = { netFetch }

const { total, failed } = await runFeedChecks(process.argv.slice(2), (line) => console.log(line))
if (total === 0) {
  console.error('No check matched.')
  process.exit(1)
}

// ---------- what the desktop app would have been refused ----------
console.log(`\n${transport.direct} requests went out from the page and ${transport.proxied} through the desktop proxy.`)
let refused = 0
if (transport.withheld.size > 0) {
  refused += transport.withheld.size
  console.log('FAIL  read from the page, but the reply allows no cross-origin reading. The desktop app only gets it')
  console.log('      by asking a second time through its proxy. Send these through proxiedJson instead:')
  for (const url of transport.withheld) console.log(`        ${url}`)
}
if (transport.preflight.size > 0) {
  refused += transport.preflight.size
  console.log('FAIL  read from the page with a header the browser asks permission for first (a CORS preflight),')
  console.log('      which this check does not send. Drop the header or use the proxy:')
  for (const url of transport.preflight) console.log(`        ${url}`)
}
if (refused === 0 && transport.direct > 0) console.log('ok    every reply read from the page allows cross-origin reading')

const verdict = [failed ? `${failed} of ${total} checks failed` : `All ${total} checks passed`, refused ? `${refused} ${refused === 1 ? 'route' : 'routes'} the desktop page cannot read directly` : ''].filter(Boolean)
console.log(`\n${verdict.join('; ')}.`)
process.exit(failed || refused ? 1 : 0)
