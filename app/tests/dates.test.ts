import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localISO } from './setup'
import { addMonths, canShiftForward, completeMonths, eachMonth, isValidISODate, isValidMonth, localISODate, monthDiff, monthEndISO, normalizeRange, presetRange, rangeLabel, shiftRange, todayISO, trailingYear } from '../src/lib/dates'

test('the runner really applies the requested time zone', () => {
  const tz = process.env.TZ
  const offset = new Date('2026-01-15T12:00:00Z').getTimezoneOffset()
  if (tz === 'UTC') assert.equal(offset, 0)
  if (tz === 'Asia/Kolkata') assert.equal(offset, -330)
  if (tz === 'America/Los_Angeles') assert.equal(offset, 480)
})

test('todayISO is the LOCAL calendar date, not the UTC one', () => {
  assert.equal(todayISO(), localISO(new Date()))
})

test('monthEndISO handles month lengths and leap years', () => {
  assert.equal(monthEndISO('2026-01'), '2026-01-31')
  assert.equal(monthEndISO('2026-02'), '2026-02-28')
  assert.equal(monthEndISO('2028-02'), '2028-02-29')
  assert.equal(monthEndISO('2100-02'), '2100-02-28') // century, not a leap year
  assert.equal(monthEndISO('2026-04'), '2026-04-30')
  assert.equal(monthEndISO('2026-12'), '2026-12-31')
})

test('addMonths crosses year boundaries in both directions', () => {
  assert.equal(addMonths('2026-01', -1), '2025-12')
  assert.equal(addMonths('2026-12', 1), '2027-01')
  assert.equal(addMonths('2026-03', -15), '2024-12')
  assert.equal(addMonths('2026-03', 0), '2026-03')
  assert.equal(addMonths('2026-06', 24), '2028-06')
})

test('monthDiff and eachMonth agree', () => {
  assert.equal(monthDiff('2025-11', '2026-02'), 3)
  assert.deepEqual(eachMonth('2025-11', '2026-02'), ['2025-11', '2025-12', '2026-01', '2026-02'])
  assert.deepEqual(eachMonth('2026-05', '2026-05'), ['2026-05'])
  assert.deepEqual(eachMonth('2026-05', '2026-04'), [])
})

test('presets resolve to whole months ending this month', () => {
  const thisMonth = todayISO().slice(0, 7)
  const end = monthEndISO(thisMonth)
  assert.deepEqual(presetRange('this_month'), { start: `${thisMonth}-01`, end })
  assert.deepEqual(presetRange('last_3'), { start: `${addMonths(thisMonth, -2)}-01`, end })
  assert.deepEqual(presetRange('last_12'), { start: `${addMonths(thisMonth, -11)}-01`, end })
  assert.deepEqual(presetRange('ytd'), { start: `${thisMonth.slice(0, 4)}-01-01`, end })
  const last = addMonths(thisMonth, -1)
  assert.deepEqual(presetRange('last_month'), { start: `${last}-01`, end: monthEndISO(last) })
  assert.equal(presetRange('all', '2019-03-14').start, '2019-03-14')
})

test('shiftRange moves by the range length and keeps month alignment', () => {
  const q1 = { start: '2026-01-01', end: '2026-03-31' }
  assert.deepEqual(shiftRange(q1, 1), { start: '2026-04-01', end: '2026-06-30' })
  assert.deepEqual(shiftRange(q1, -1), { start: '2025-10-01', end: '2025-12-31' })
  // February end must not stick at the 28th when shifted into a longer month.
  assert.deepEqual(shiftRange({ start: '2026-02-01', end: '2026-02-28' }, 1), { start: '2026-03-01', end: '2026-03-31' })
})

test('localISODate is the local calendar day at both ends of the day', () => {
  // 00:30 and 23:30 local time are the same local date, whatever the UTC date is.
  assert.equal(localISODate(new Date(2026, 11, 31, 0, 30)), '2026-12-31')
  assert.equal(localISODate(new Date(2026, 11, 31, 23, 30)), '2026-12-31')
  assert.equal(localISODate(new Date(2026, 0, 1, 2, 0)), '2026-01-01')
})

test('date and month validation rejects typos that would break ranges', () => {
  assert.equal(isValidISODate('2026-02-28'), true)
  assert.equal(isValidISODate('2028-02-29'), true)
  assert.equal(isValidISODate('2026-02-29'), false)
  assert.equal(isValidISODate('0026-05-01'), false, 'a two-digit year typed into a date field')
  assert.equal(isValidISODate('2026-13-01'), false)
  assert.equal(isValidISODate('2026-5-1'), false)
  assert.equal(isValidISODate(''), false)
  assert.equal(isValidMonth('2026-12'), true)
  assert.equal(isValidMonth('2026-00'), false)
  assert.equal(isValidMonth(''), false)
  assert.equal(isValidMonth('26-05'), false)
})

test('completeMonths keeps only whole months that have ended and have data', () => {
  const ytd = { start: '2026-01-01', end: '2026-12-31' }
  // On 1 Feb the year to date holds one whole month, not two.
  assert.deepEqual(completeMonths(ytd, '2025-06-10', '2026-02-01'), { range: { start: '2026-01-01', end: '2026-01-31' }, months: 1 })
  // Data that began in October: three whole months by 15 Jan, the first counted in full.
  assert.deepEqual(completeMonths({ start: '2025-01-01', end: '2026-01-31' }, '2025-10-20', '2026-01-15'), { range: { start: '2025-10-01', end: '2025-12-31' }, months: 3 })
  // A past range is complete as given.
  assert.deepEqual(completeMonths({ start: '2025-01-01', end: '2025-03-31' }, '2020-01-01', '2026-06-15'), { range: { start: '2025-01-01', end: '2025-03-31' }, months: 3 })
  // Nothing whole yet: the first record is this month, or there is no data at all.
  assert.equal(completeMonths(ytd, '2026-02-03', '2026-02-20'), null)
  assert.equal(completeMonths(ytd, undefined, '2026-06-15'), null)
  // The last day of a month does not make that month "ended" until tomorrow.
  assert.deepEqual(completeMonths(ytd, '2026-01-01', '2026-03-31')!.months, 2)
})

test('trailingYear is up to twelve whole months, or the month so far for a new user', () => {
  assert.deepEqual(trailingYear('2020-01-01', '2026-12-31'), { range: { start: '2025-12-01', end: '2026-11-30' }, months: 12 })
  // Only November and December recorded, asked on 31 Dec: one whole month, not twelve.
  assert.deepEqual(trailingYear('2026-11-01', '2026-12-31'), { range: { start: '2026-11-01', end: '2026-11-30' }, months: 1 })
  // First record ten days ago: the month so far, weighted by its share of the month.
  const w = trailingYear('2026-12-06', '2026-12-15')!
  assert.deepEqual(w.range, { start: '2026-12-06', end: '2026-12-15' })
  assert.ok(Math.abs(w.months - 10 / 31) < 1e-9)
  assert.equal(trailingYear(undefined, '2026-12-15'), null)
  assert.equal(trailingYear('2027-01-01', '2026-12-15'), null, 'a future first record')
})

test('a range can never be inverted or run past the current month', () => {
  const today = '2026-12-31'
  const ytd = { start: '2026-01-01', end: '2026-12-31' }
  // The reported failure: "next" on the default year-to-date range.
  assert.equal(canShiftForward(ytd, today), false)
  assert.deepEqual(normalizeRange(shiftRange(ytd, 1), today), { start: '2026-12-01', end: '2026-12-31' })
  // A range ending earlier can still step forward, and is clipped to this month.
  const q3 = { start: '2026-07-01', end: '2026-09-30' }
  assert.equal(canShiftForward(q3, today), true)
  assert.deepEqual(normalizeRange(shiftRange(q3, 1), today), { start: '2026-10-01', end: '2026-12-31' })
  assert.equal(canShiftForward({ start: '2026-09-01', end: '2026-11-30' }, today), true)
  assert.deepEqual(normalizeRange({ start: '2026-12-01', end: '2027-02-28' }, today), { start: '2026-12-01', end: '2026-12-31' })
  // A custom range typed backwards collapses to the month it ends in.
  assert.deepEqual(normalizeRange({ start: '2026-08-01', end: '2026-03-31' }, today), { start: '2026-03-01', end: '2026-03-31' })
  // A valid range comes back as the same object.
  assert.equal(normalizeRange(q3, today), q3)
})

test('"All time" with nothing recorded starts this year, not decades ago', () => {
  assert.equal(presetRange('all').start, `${todayISO().slice(0, 4)}-01-01`)
})

test('rangeLabel reads naturally', () => {
  assert.equal(rangeLabel({ start: '2026-01-01', end: '2026-01-31' }), 'Jan 2026')
  assert.equal(rangeLabel({ start: '2026-01-01', end: '2026-09-30' }), 'Jan - Sep 2026')
  assert.equal(rangeLabel({ start: '2025-11-01', end: '2026-02-28' }), 'Nov 2025 - Feb 2026')
})

test('addMonths pads years and handles the far past', () => {
  assert.equal(addMonths('0999-12', 1), '1000-01')
  assert.equal(addMonths('1000-01', -1), '0999-12')
})
