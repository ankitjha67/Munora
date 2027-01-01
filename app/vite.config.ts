import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Dev-server proxy so the browser preview can call endpoints that send no CORS
// headers (AI providers, the market-price feed). In the packaged apps this is handled
// natively: Electron proxies through the main process, and mobile uses CapacitorHttp.
// It mirrors the rules of the main-process handler in electron/main.cjs.
//
// Hardened: although the dev server binds 127.0.0.1, any web page open in the
// same browser could still fire cross-site POSTs at it and use it as a relay
// into the local network. So the proxy only accepts same-origin requests
// (Origin header absent or this dev server), requires a JSON content type, and
// only forwards to http(s) endpoints, with bounded request/response sizes.
function netProxy(): Plugin {
  const SELF_ORIGINS = new Set(['http://localhost:5173', 'http://127.0.0.1:5173'])
  const MAX_REQUEST = 10 * 1024 * 1024
  const MAX_RESPONSE = 32 * 1024 * 1024
  const MAX_TIMEOUT = 300_000
  const MAX_REDIRECTS = 3
  return {
    name: 'munora-net-proxy',
    configureServer(server) {
      server.middlewares.use('/__net/fetch', (req, res) => {
        const deny = (code: number, msg: string) => {
          res.statusCode = code
          res.end(msg)
        }
        if (req.method !== 'POST') return deny(405, 'POST only')
        const origin = req.headers.origin
        if (origin && !SELF_ORIGINS.has(origin)) return deny(403, 'forbidden origin')
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return deny(415, 'application/json only')
        // Collect raw chunks and decode once: decoding chunk by chunk would split a
        // multi-byte character that straddles two chunks.
        const chunks: Buffer[] = []
        let size = 0
        let overflow = false
        req.on('data', (c: Buffer) => {
          size += c.length
          if (size > MAX_REQUEST) {
            overflow = true
            req.destroy()
            return
          }
          chunks.push(c)
        })
        req.on('end', async () => {
          if (overflow) return
          res.setHeader('Content-Type', 'application/json')
          const reply = (ok: boolean, status: number, body: string) => res.end(JSON.stringify({ ok, status, body }))
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { url?: unknown; method?: unknown; headers?: unknown; body?: unknown; timeoutMs?: unknown }
            let target = new URL(String(parsed.url))
            if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('only http(s) endpoints are allowed')
            let body = typeof parsed.body === 'string' ? parsed.body : undefined
            let method = String(parsed.method || (body === undefined ? 'GET' : 'POST')).toUpperCase()
            if (method !== 'GET' && method !== 'POST') throw new Error('method not allowed')
            const headers: Record<string, string> = {}
            if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
              for (const [k, v] of Object.entries(parsed.headers as Record<string, unknown>)) if (typeof v === 'string') headers[k] = v
            }
            const timeout = Math.min(MAX_TIMEOUT, Math.max(1000, typeof parsed.timeoutMs === 'number' && Number.isFinite(parsed.timeoutMs) ? parsed.timeoutMs : MAX_TIMEOUT))
            const signal = AbortSignal.timeout(timeout)
            for (let hop = 0; ; hop++) {
              const r = await fetch(target, { method, headers, body: method === 'GET' ? undefined : body, signal, redirect: 'manual' })
              const location = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null
              if (!location) {
                const text = await r.text()
                if (text.length > MAX_RESPONSE) throw new Error('response too large')
                return reply(r.ok, r.status, text)
              }
              await r.body?.cancel().catch(() => {})
              const next = new URL(location, target)
              // Same-origin redirects only: another host must never receive the body or an API key header.
              if (next.origin !== target.origin) throw new Error(`the server redirected to another site (${next.host}), which is not followed`)
              if (hop >= MAX_REDIRECTS) throw new Error('too many redirects')
              if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === 'POST')) {
                method = 'GET'
                body = undefined
              }
              target = next
            }
          } catch (e) {
            reply(false, 0, String((e as Error)?.message ?? e))
          }
        })
      })
    },
  }
}

// Production Content-Security-Policy, injected only into built output so Vite
// dev/HMR (inline preamble, websocket) keeps working. Blocks remote/inline
// script entirely; 'wasm-unsafe-eval' is needed by the bundled OCR engine.
// connect-src allows https plus localhost http because LLM endpoints are
// bring-your-own (Ollama/LM Studio run on http://localhost).
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-src 'none'",
].join('; ')

function cspPlugin(): Plugin {
  return {
    name: 'munora-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`)
    },
  }
}

// The running version is shown in Settings and compared against the latest GitHub
// release, so it is injected from package.json at build time.
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [react(), netProxy(), cspPlugin()],
  base: './',
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  build: { outDir: 'dist', chunkSizeWarningLimit: 1600 },
})
