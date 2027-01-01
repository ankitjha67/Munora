// The live-feed checks, built to run inside the page of the real desktop app.
//
// The Node runner rebuilds the desktop app's transports to see what the page would be
// refused. This one needs no rebuilding: it is loaded into the packaged page itself,
// so a request made from the page meets the real content security policy and the real
// cross-origin rules, and a proxied request crosses the real bridge into the real main
// process. scripts/check-feeds-electron.cjs loads it and prints what it returns.

import { runFeedChecks } from './feed-checks'

export interface DesktopFeedReport {
  lines: string[]
  total: number
  failed: number
  /** Requests the page made itself. */
  direct: number
  /** Addresses the page asked for itself and was not given: no connection, or blocked by policy. */
  refused: string[]
  /** Whether the page has the bridge to the main-process proxy at all. */
  bridge: boolean
}

declare global {
  interface Window {
    __munoraFeedChecks?: (only: string[]) => Promise<DesktopFeedReport>
  }
}

window.__munoraFeedChecks = async (only) => {
  const lines: string[] = []
  const refused = new Set<string>()
  let direct = 0

  // The app's fetchers call the global fetch, so wrapping it here sees every request
  // the page makes itself. The bridge cannot be wrapped (the page may not alter it),
  // which is fine: whatever is not counted here went through it.
  const realFetch = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    direct++
    try {
      return await realFetch(input, init)
    } catch (err) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      refused.add(url.replace(/[?#].*$/, ''))
      throw err
    }
  }

  try {
    const { total, failed } = await runFeedChecks(only, (line) => lines.push(line))
    return { lines, total, failed, direct, refused: [...refused], bridge: typeof window.munora?.netFetch === 'function' }
  } finally {
    window.fetch = realFetch
  }
}
