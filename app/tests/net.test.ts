import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { fetchJson, mapLimit, NetError, proxiedFetch, proxiedJson, withTimeout } from '../src/lib/net'
import type { ProxyRequest, ProxyResponse } from '../src/lib/net'

// The desktop bridge is a property of `window`, which the test setup points at the
// global object. Each test installs the transports it needs and the hooks below put
// the real ones back.
const g = globalThis as unknown as { munora?: { netFetch?: (req: ProxyRequest) => Promise<ProxyResponse> } }
const realFetch = globalThis.fetch

let direct: string[] = []
let proxied: ProxyRequest[] = []

/** What a page sees when the server sent no CORS header, or when there is no connection. */
const refused = () => {
  throw new TypeError('Failed to fetch')
}

function stubFetch(answer: (url: string) => Response | never) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    direct.push(url)
    return answer(url)
  }) as typeof fetch
}

function stubBridge(answer: (req: ProxyRequest) => ProxyResponse) {
  g.munora = {
    netFetch: async (req) => {
      proxied.push(req)
      return answer(req)
    },
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

beforeEach(() => {
  direct = []
  proxied = []
  delete g.munora
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete g.munora
})

test('a feed that answers directly is read directly, and the proxy is left alone', async () => {
  stubFetch(() => json({ rate: 93.77 }))
  stubBridge(() => ({ ok: true, status: 200, body: '{"rate":0}' }))
  assert.deepEqual(await fetchJson('https://feed.example/rates'), { rate: 93.77 })
  assert.deepEqual(direct, ['https://feed.example/rates'])
  assert.equal(proxied.length, 0)
})

test('a reply the browser withholds is fetched once more through the desktop proxy', async () => {
  stubFetch(refused)
  stubBridge(() => ({ ok: true, status: 200, body: '{"nav":95.64}' }))
  assert.deepEqual(await fetchJson('https://feed.example/mf/122639', 9_000), { nav: 95.64 })
  assert.equal(direct.length, 1)
  assert.equal(proxied.length, 1)
  assert.equal(proxied[0].url, 'https://feed.example/mf/122639')
  assert.equal(proxied[0].method, 'GET')
  assert.equal(proxied[0].timeoutMs, 9_000)
})

test('with no proxy to fall back on, a withheld reply is reported as unreachable', async () => {
  stubFetch(refused)
  await assert.rejects(fetchJson('https://feed.example/x'), (err: unknown) => err instanceof NetError && err.status === 0 && /Could not reach the server/.test(err.message))
  assert.equal(direct.length, 1)
})

test('when the proxy cannot reach the server either, the failure is still a readable one', async () => {
  stubFetch(refused)
  stubBridge(() => ({ ok: false, status: 0, body: 'getaddrinfo ENOTFOUND feed.example' }))
  await assert.rejects(fetchJson('https://feed.example/x'), (err: unknown) => err instanceof NetError && err.status === 0 && /Could not reach the server/.test(err.message))
  assert.equal(proxied.length, 1)
})

test('an error the server itself sent is final: asking again through the proxy would only repeat it', async () => {
  stubFetch(() => json({ error: 'slow down' }, 429))
  stubBridge(() => ({ ok: true, status: 200, body: '{}' }))
  await assert.rejects(fetchJson('https://feed.example/x'), (err: unknown) => err instanceof NetError && err.status === 429)
  assert.equal(proxied.length, 0)
})

test('a request that timed out is not sent a second time', async () => {
  globalThis.fetch = (async () => {
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  }) as typeof fetch
  stubBridge(() => ({ ok: true, status: 200, body: '{}' }))
  await assert.rejects(fetchJson('https://feed.example/x', 4_000), (err: unknown) => err instanceof NetError && /No response after 4s/.test(err.message))
  assert.equal(proxied.length, 0)
})

test('a reply that is not JSON is a readable failure, not a crash', async () => {
  stubFetch(() => new Response('<html>Service unavailable</html>', { status: 200 }))
  await assert.rejects(fetchJson('https://feed.example/x'), (err: unknown) => err instanceof NetError && /could not be read/.test(err.message))
  stubBridge(() => ({ ok: true, status: 200, body: 'not json' }))
  await assert.rejects(proxiedJson('https://feed.example/x'), (err: unknown) => err instanceof NetError && /could not be read/.test(err.message))
})

test('the proxied reader uses the desktop bridge when there is one and never the page', async () => {
  stubFetch(refused)
  stubBridge((req) => ({ ok: true, status: 200, body: JSON.stringify({ sent: req.headers }) }))
  assert.deepEqual(await proxiedJson('https://feed.example/q', { 'User-Agent': 'Mozilla/5.0' }), { sent: { 'User-Agent': 'Mozilla/5.0' } })
  assert.equal(direct.length, 0)
  assert.equal(proxied.length, 1)
})

test('the proxied reader passes on the status the server answered with', async () => {
  stubBridge(() => ({ ok: false, status: 404, body: '{"error":"no such scheme"}' }))
  await assert.rejects(proxiedJson('https://feed.example/q'), (err: unknown) => err instanceof NetError && err.status === 404 && /HTTP 404/.test(err.message))
  stubBridge(() => ({ ok: false, status: 0, body: 'only http and https addresses are allowed' }))
  await assert.rejects(proxiedJson('file:///etc/passwd'), (err: unknown) => err instanceof NetError && err.status === 0)
})

test('the proxy giving up says why: a timeout, an oversized reply and a refused redirect are not "no connection"', async () => {
  // What the desktop proxy and the dev proxy send back when their own timer fires.
  stubBridge(() => ({ ok: false, status: 0, body: 'The operation was aborted due to timeout' }))
  await assert.rejects(proxiedJson('https://feed.example/slow', {}, 7_000), (err: unknown) => err instanceof NetError && err.status === 0 && err.message === 'No response after 7s. Check your connection and try again.')
  stubBridge(() => ({ ok: false, status: 0, body: 'response too large' }))
  await assert.rejects(proxiedJson('https://feed.example/huge'), (err: unknown) => err instanceof NetError && err.message === 'The server sent more than the app accepts in one reply.')
  stubBridge(() => ({ ok: false, status: 0, body: 'the server redirected to another site (elsewhere.example), which is not followed' }))
  await assert.rejects(proxiedJson('https://feed.example/moved'), (err: unknown) => err instanceof NetError && /sent the request on to another address/.test(err.message) && !/elsewhere/.test(err.message))
  stubBridge(() => ({ ok: false, status: 0, body: 'too many redirects' }))
  await assert.rejects(proxiedJson('https://feed.example/loop'), (err: unknown) => err instanceof NetError && /another address/.test(err.message))
  // Anything else is what it always was.
  stubBridge(() => ({ ok: false, status: 0, body: 'fetch failed' }))
  await assert.rejects(proxiedJson('https://feed.example/down'), (err: unknown) => err instanceof NetError && err.message === 'Could not reach the server. Check your connection and try again.')
})

test('without a bridge the proxied transport is a plain request, which is what the phone app relies on', async () => {
  let seen: { url: string; method?: string; body?: unknown } | undefined
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen = { url: String(input), method: init?.method, body: init?.body }
    return new Response('{"ok":true}', { status: 201 })
  }) as typeof fetch
  assert.deepEqual(await proxiedFetch({ url: 'https://api.example/v1', body: '{"q":1}' }), { ok: true, status: 201, body: '{"ok":true}' })
  // A request with a body is a POST unless it says otherwise.
  assert.deepEqual(seen, { url: 'https://api.example/v1', method: 'POST', body: '{"q":1}' })
  await proxiedFetch({ url: 'https://api.example/v1' })
  assert.equal(seen?.method, 'GET')
})

test('a transport that never answers is given up on', async () => {
  const never = new Promise<number>(() => {})
  await assert.rejects(withTimeout(never, 20), (err: unknown) => err instanceof NetError && /No response after/.test(err.message))
  assert.equal(await withTimeout(Promise.resolve(7), 20), 7)
  await assert.rejects(withTimeout(never, 20, () => new Error('custom')), /custom/)
})

test('work is done a few at a time and the results keep their order', async () => {
  let running = 0
  let peak = 0
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n, i) => {
    running++
    peak = Math.max(peak, running)
    await new Promise((r) => setTimeout(r, n))
    running--
    return `${i}:${n}`
  })
  assert.deepEqual(out, ['0:5', '1:1', '2:4', '3:2', '4:3'])
  assert.equal(peak, 2)
  assert.deepEqual(await mapLimit([], 4, async (n: number) => n), [])
})
