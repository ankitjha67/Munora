// Minimal browser globals for library code that runs under Node in tests. Import this
// first in any test whose subject touches localStorage or window.

class MemoryStorage {
  private m = new Map<string, string>()
  get length() {
    return this.m.size
  }
  clear() {
    this.m.clear()
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null
  }
  removeItem(k: string) {
    this.m.delete(k)
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v))
  }
}

const g = globalThis as unknown as Record<string, unknown>
if (!g.localStorage) g.localStorage = new MemoryStorage()
if (!g.window) g.window = globalThis

/** Wipe the in-memory localStorage between tests. */
export function resetStorage() {
  ;(g.localStorage as MemoryStorage).clear()
}

/** The local calendar date a Date falls on, as YYYY-MM-DD. */
export function localISO(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
