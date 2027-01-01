import { test } from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { searchView, startSearch } from '../src/lib/hooks'
import type { SearchState, SearchView } from '../src/lib/hooks'

// The search box of the Mutual Funds page, the fund-overlap page and the plan editor.
// The hook itself needs a rendered component, which this harness has no page for, so
// these tests drive the two functions the hook is made of, in the order the hook calls
// them: `startSearch` whenever the settled text changes (after cancelling the search
// before it), and `searchView` on every render.

interface Hit {
  schemeCode: number
  schemeName: string
}
const NIFTY: Hit[] = [{ schemeCode: 120716, schemeName: 'UTI Nifty 50 Index Fund - Direct Plan - Growth' }]
const NIFTY_NEXT: Hit[] = [{ schemeCode: 143341, schemeName: 'UTI - Nifty Next 50 Index Fund - Direct Plan - Growth' }]
const MIN = 3

/** A search whose replies are sent by hand, in any order. */
function manualSearch() {
  const pending = new Map<string, { resolve: (hits: Hit[]) => void; reject: (err: unknown) => void }>()
  const asked: string[] = []
  const search = (term: string) => {
    asked.push(term)
    return new Promise<Hit[]>((resolve, reject) => pending.set(term, { resolve, reject }))
  }
  return { search, asked, answer: (term: string, hits: Hit[]) => pending.get(term)?.resolve(hits), fail: (term: string, err: unknown) => pending.get(term)?.reject(err) }
}
/** Let the promise callbacks of a reply run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

/** The hook without React: the text in the box, the settled text, and the last outcome. */
function box(search: (term: string) => Promise<Hit[]>) {
  let live = ''
  let term = ''
  let state: SearchState<Hit> | null = null
  let cancel = () => {}
  return {
    /** The user types: the box changes at once, the settled text does not. */
    type(text: string) {
      live = text.trim()
    },
    /** The pause after typing has passed: the settled text catches up and a search starts. */
    pause() {
      if (term === live) return
      term = live
      cancel()
      cancel = startSearch(term, MIN, search, (next) => {
        state = next
      })
    },
    view: (): SearchView<Hit> => searchView(live, term, state, MIN),
  }
}

test('a search box shows results for what is typed, and is busy only until they arrive', async () => {
  const api = manualSearch()
  const b = box(api.search)
  assert.deepEqual(b.view(), { results: [], busy: false, error: null, done: false })

  b.type('nifty')
  assert.deepEqual(b.view(), { results: [], busy: true, error: null, done: false }, 'busy from the first keystroke')
  assert.deepEqual(api.asked, [], 'nothing is asked until the typing pauses')
  b.pause()
  assert.deepEqual(api.asked, ['nifty'])
  assert.equal(b.view().busy, true)

  api.answer('nifty', NIFTY)
  await settle()
  assert.deepEqual(b.view(), { results: NIFTY, busy: false, error: null, done: true })
})

test('a search with no matches finishes: it is done, with nothing to show', async () => {
  const api = manualSearch()
  const b = box(api.search)
  b.type('zzzz')
  b.pause()
  api.answer('zzzz', [])
  await settle()
  assert.deepEqual(b.view(), { results: [], busy: false, error: null, done: true })
})

test('the spinner stops when the text is cut below the minimum length', async () => {
  const api = manualSearch()
  const b = box(api.search)
  b.type('nifty')
  b.pause()
  assert.equal(b.view().busy, true)

  // Cleared while the search is still out. Nothing will ever answer for "ni".
  b.type('ni')
  assert.deepEqual(b.view(), { results: [], busy: false, error: null, done: false }, 'not busy the moment the box is too short')
  b.pause()
  assert.deepEqual(api.asked, ['nifty'], 'too short to search')
  assert.deepEqual(b.view(), { results: [], busy: false, error: null, done: false })

  // The reply for the old text arrives now, and must not bring anything back.
  api.answer('nifty', NIFTY)
  await settle()
  assert.deepEqual(b.view(), { results: [], busy: false, error: null, done: false })

  b.type('')
  b.pause()
  assert.deepEqual(b.view(), { results: [], busy: false, error: null, done: false })
})

test('a slow reply for earlier text never replaces the reply for later text', async () => {
  const api = manualSearch()
  const b = box(api.search)
  b.type('nifty')
  b.pause()
  b.type('nifty next')
  b.pause()
  assert.deepEqual(api.asked, ['nifty', 'nifty next'])

  // The later search answers first, then the earlier one.
  api.answer('nifty next', NIFTY_NEXT)
  await settle()
  assert.deepEqual(b.view(), { results: NIFTY_NEXT, busy: false, error: null, done: true })
  api.answer('nifty', NIFTY)
  await settle()
  assert.deepEqual(b.view(), { results: NIFTY_NEXT, busy: false, error: null, done: true })

  // And the same when the earlier search fails late.
  const api2 = manualSearch()
  const b2 = box(api2.search)
  b2.type('nifty')
  b2.pause()
  b2.type('nifty next')
  b2.pause()
  api2.answer('nifty next', NIFTY_NEXT)
  await settle()
  api2.fail('nifty', new Error('Could not reach the server. Check your connection and try again.'))
  await settle()
  assert.deepEqual(b2.view(), { results: NIFTY_NEXT, busy: false, error: null, done: true })
})

test('the last results stay up while the next search runs, and its spinner shows', async () => {
  const api = manualSearch()
  const b = box(api.search)
  b.type('nifty')
  b.pause()
  api.answer('nifty', NIFTY)
  await settle()

  b.type('nifty next')
  assert.deepEqual(b.view(), { results: NIFTY, busy: true, error: null, done: false }, 'while still typing')
  b.pause()
  assert.deepEqual(b.view(), { results: NIFTY, busy: true, error: null, done: false }, 'while the search is out')
  api.answer('nifty next', NIFTY_NEXT)
  await settle()
  assert.deepEqual(b.view(), { results: NIFTY_NEXT, busy: false, error: null, done: true })

  // Back to text that was searched before: it is asked again, not assumed.
  b.type('nifty')
  b.pause()
  assert.deepEqual(api.asked, ['nifty', 'nifty next', 'nifty'])
  assert.equal(b.view().busy, true)
})

test('a failed search says why, stops the spinner, and the message goes when the text changes', async () => {
  const api = manualSearch()
  const b = box(api.search)
  b.type('nifty')
  b.pause()
  api.fail('nifty', new Error('The fund data service is limiting requests just now. Try again in a minute.'))
  await settle()
  assert.deepEqual(b.view(), { results: [], busy: false, error: 'The fund data service is limiting requests just now. Try again in a minute.', done: true })

  b.type('nifty n')
  assert.deepEqual(b.view(), { results: [], busy: true, error: null, done: false }, 'an error is about the text it was for')
  b.pause()
  api.answer('nifty n', NIFTY_NEXT)
  await settle()
  assert.deepEqual(b.view(), { results: NIFTY_NEXT, busy: false, error: null, done: true })

  // Whatever is thrown becomes text the page can show.
  const api2 = manualSearch()
  const b2 = box(api2.search)
  b2.type('gold')
  b2.pause()
  api2.fail('gold', 'offline')
  await settle()
  assert.equal(b2.view().error, 'offline')
  assert.equal(b2.view().busy, false)
})

test('text below the minimum length is never searched, and a cancelled search reports nothing', async () => {
  const outcomes: (SearchState<Hit> | null)[] = []
  const apply = (s: SearchState<Hit> | null) => outcomes.push(s)

  const api = manualSearch()
  const stop = startSearch('ni', MIN, api.search, apply)
  assert.deepEqual(api.asked, [])
  assert.deepEqual(outcomes, [null], 'the outcome of the search before is cleared at once')
  stop()

  // Exactly the minimum length is searched.
  startSearch('nif', MIN, api.search, apply)
  assert.deepEqual(api.asked, ['nif'])
  api.answer('nif', NIFTY)
  await settle()
  assert.deepEqual(outcomes, [null, { term: 'nif', results: NIFTY, error: null }])

  // Cancelled before the reply, whether the reply is an answer or an error.
  const cancelAnswer = startSearch('nifty', MIN, api.search, apply)
  cancelAnswer()
  api.answer('nifty', NIFTY)
  const api2 = manualSearch()
  const cancelError = startSearch('sensex', MIN, api2.search, apply)
  cancelError()
  api2.fail('sensex', new Error('down'))
  await settle()
  assert.equal(outcomes.length, 2, 'nothing more was reported')

  // Cancelling after the reply changes nothing.
  const late = startSearch('gold', MIN, api2.search, apply)
  api2.answer('gold', [])
  await settle()
  late()
  assert.deepEqual(outcomes[2], { term: 'gold', results: [], error: null })
})

test('the view is worked out from what is typed, what is settled and what finished', () => {
  const done: SearchState<Hit> = { term: 'nifty', results: NIFTY, error: null }
  const failed: SearchState<Hit> = { term: 'nifty', results: [], error: 'down' }
  const cases: [live: string, term: string, state: SearchState<Hit> | null, view: SearchView<Hit>][] = [
    ['', '', null, { results: [], busy: false, error: null, done: false }],
    ['ni', 'ni', null, { results: [], busy: false, error: null, done: false }],
    // Too short now, whatever was searched before and whatever has not settled yet.
    ['ni', 'nifty', done, { results: [], busy: false, error: null, done: false }],
    ['ni', 'nifty', failed, { results: [], busy: false, error: null, done: false }],
    ['', 'nifty', null, { results: [], busy: false, error: null, done: false }],
    // Long enough, and the search for exactly this text has finished.
    ['nifty', 'nifty', done, { results: NIFTY, busy: false, error: null, done: true }],
    ['nifty', 'nifty', failed, { results: [], busy: false, error: 'down', done: true }],
    // Long enough, but the typing has not paused, or the search has not come back.
    ['nifty', 'nif', null, { results: [], busy: true, error: null, done: false }],
    ['nifty', 'nifty', null, { results: [], busy: true, error: null, done: false }],
    ['nifty n', 'nifty', done, { results: NIFTY, busy: true, error: null, done: false }],
    ['nifty n', 'nifty n', done, { results: NIFTY, busy: true, error: null, done: false }],
    ['nifty n', 'nifty n', failed, { results: [], busy: true, error: null, done: false }],
    // Deleted back to text searched before, but the typing has not paused yet.
    ['nifty', 'nifty n', done, { results: NIFTY, busy: true, error: null, done: false }],
  ]
  for (const [live, term, state, view] of cases) assert.deepEqual(searchView(live, term, state, MIN), view, `typed "${live}", settled "${term}", finished ${state ? `"${state.term}"` : 'nothing'}`)
  // The minimum is the caller's: the plan editor could search from one letter.
  assert.equal(searchView('n', 'n', null, 1).busy, true)
  assert.equal(searchView('n', 'n', null, 2).busy, false)
})

test('a search is told the moment its text is given up', () => {
  const signals: AbortSignal[] = []
  const never = (_term: string, abandoned: AbortSignal) => {
    signals.push(abandoned)
    return new Promise<Hit[]>(() => {})
  }
  const cancel = startSearch('nifty', MIN, never, () => {})
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false, 'still wanted while it is the search for the text in the box')
  cancel()
  assert.equal(signals[0].aborted, true, 'cancelled together with the reply being ignored')

  // Below the minimum length nothing is asked, so there is nothing to give up.
  startSearch('ni', MIN, never, () => {})()
  assert.equal(signals.length, 1)
})
