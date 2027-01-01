import { useMemo, useRef, useState } from 'react'
import { useStore, useStoreCtx } from '../lib/store'
import { AlertTriangle } from 'lucide-react'
import { parseCsv, detectDateOrder, mapColumns, readCsvRows, readDate, sniffDecimalMark, tableCurrency } from '../lib/csv'
import type { DateOrder } from '../lib/csv'
import { CURRENCIES } from '../lib/constants'
import { findDuplicates } from '../lib/statements/parse'
import { fmtMoneyIn } from '../lib/format'
import { Modal, Switch } from './ui'
import { newId } from '../lib/ids'
import { roundMoney } from '../lib/money'
import type { Transaction } from '../lib/types'

const NONE = -1
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function CsvImportModal({ onClose }: { onClose: () => void }) {
  const store = useStore()
  const { mutate } = useStoreCtx()

  const accounts = store.accounts.filter((a) => !a.hidden)
  const [raw, setRaw] = useState('')
  const [pickedAccountId, setPickedAccountId] = useState(accounts[0]?.id ?? '')
  const accountId = accounts.some((a) => a.id === pickedAccountId) ? pickedAccountId : (accounts[0]?.id ?? '')
  const account = accounts.find((a) => a.id === accountId)
  const [hasHeader, setHasHeader] = useState(true)
  const [dateCol, setDateCol] = useState(0)
  const [merchantCol, setMerchantCol] = useState(1)
  const [amountCol, setAmountCol] = useState(2)
  const [creditCol, setCreditCol] = useState(NONE)
  const [directionCol, setDirectionCol] = useState(NONE)
  const [notesCol, setNotesCol] = useState(NONE)
  /** The currency the file itself names, when it names one. */
  const [fileCurrency, setFileCurrency] = useState<string | undefined>(undefined)
  const [dateFormat, setDateFormat] = useState<'auto' | DateOrder>('auto')
  const [flipSign, setFlipSign] = useState(false)
  const [skipHeld, setSkipHeld] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [done, setDone] = useState<{ imported: number; skipped: number; failed: number; account: string } | null>(null)
  // The header the column choices were last filled in from, so typing in the box does
  // not undo a choice made by hand.
  const headerSeen = useRef('')

  // The delimiter (comma, semicolon, tab or pipe) is worked out from the text itself.
  const rows = useMemo(() => parseCsv(raw), [raw])
  const header = hasHeader && rows.length > 0 ? rows[0] : null
  const dataRows = useMemo(() => (hasHeader ? rows.slice(1) : rows), [rows, hasHeader])
  const colCount = rows.reduce((a, r) => Math.max(a, r.length), 0)
  const separate = creditCol !== NONE

  /** Take new text, and when its first row is a header we can read, pick the columns from it. */
  const adopt = (text: string) => {
    setRaw(text)
    setLoadError(null)
    const table = parseCsv(text)
    if (table.length === 0) return
    const signature = table[0].join('\u0001')
    if (signature === headerSeen.current) return
    headerSeen.current = signature
    const map = mapColumns(table[0], table.slice(1))
    setDirectionCol(map?.indicator ?? NONE)
    setFileCurrency(map ? tableCurrency(table[0], table.slice(1), map, CURRENCIES) : undefined)
    if (!map) {
      // No header we recognize: it is data when its cells already read as a date.
      setHasHeader(!table[0].some((c) => readDate(c)?.end === c.trimEnd().length))
      return
    }
    setHasHeader(true)
    setDateCol(map.date)
    if (map.description.length > 0) setMerchantCol(map.description[0])
    if (map.amount !== undefined) {
      setAmountCol(map.amount)
      setCreditCol(NONE)
    } else {
      setAmountCol(map.debit ?? map.credit ?? 0)
      setCreditCol(map.debit !== undefined && map.credit !== undefined ? map.credit : NONE)
    }
  }

  // Day first or month first is decided once for the whole file: one date with a part
  // above 12 settles it for every row.
  const dateGuess = useMemo(
    () => detectDateOrder(dataRows.map((r) => r[dateCol] ?? ''), store.settings.region === 'US' ? 'mdy' : 'dmy', true),
    [dataRows, dateCol, store.settings.region],
  )
  const order = dateFormat === 'auto' ? dateGuess.order : dateFormat
  // Likewise the decimal mark: 1.234,56 and 1,234.56 are told apart from the column as a whole.
  const decimal = useMemo(
    () => sniffDecimalMark(dataRows.flatMap((r) => [r[amountCol] ?? '', separate ? (r[creditCol] ?? '') : ''])),
    [dataRows, amountCol, creditCol, separate],
  )

  const parsed = useMemo(
    () =>
      readCsvRows(
        dataRows,
        {
          date: dateCol,
          merchant: merchantCol,
          amount: amountCol,
          credit: separate ? creditCol : undefined,
          direction: !separate && directionCol !== NONE ? directionCol : undefined,
          notes: notesCol === NONE ? undefined : notesCol,
        },
        { order, decimal, flipSign },
      ),
    [dataRows, dateCol, merchantCol, amountCol, creditCol, separate, directionCol, notesCol, order, decimal, flipSign],
  )
  // Amounts are recorded in the account's currency, never converted on the way in.
  const targetCurrency = account?.currency ?? store.settings.currencyCode
  const currencyMismatch = !!fileCurrency && !!account && fileCurrency !== targetCurrency

  // Rows that can be imported, and which of them the account already holds. Rows of
  // the file are never compared with each other: two identical lines are two purchases.
  const ready = useMemo(
    () => parsed.flatMap((p) => (p.ok && p.date && p.amount !== null ? [{ date: p.date, merchant: p.merchant, description: p.merchant, amount: roundMoney(p.amount), notes: p.notes }] : [])),
    [parsed],
  )
  const held = useMemo(
    () => findDuplicates(ready, store.transactions.filter((t) => t.accountId === accountId), { near: false }).map((m) => !!m),
    [ready, store.transactions, accountId],
  )
  const heldCount = held.filter(Boolean).length
  const importCount = skipHeld ? ready.length - heldCount : ready.length

  // learn merchant → most frequent category from existing data
  const merchantCategory = useMemo(() => {
    const counts = new Map<string, Map<string, number>>()
    for (const t of store.transactions) {
      if (!t.categoryId) continue
      const key = t.merchant.toLowerCase()
      const m = counts.get(key) ?? new Map<string, number>()
      m.set(t.categoryId, (m.get(t.categoryId) ?? 0) + 1)
      counts.set(key, m)
    }
    const best = new Map<string, string>()
    for (const [merchant, m] of counts) {
      let top: string | null = null
      let topN = 0
      for (const [cat, n] of m)
        if (n > topN) {
          top = cat
          topN = n
        }
      if (top) best.set(merchant, top)
    }
    return best
  }, [store])

  const doImport = () => {
    if (!account) return
    const txs: Transaction[] = ready
      .filter((_, i) => !(skipHeld && held[i]))
      .map((p) => ({
        id: newId('txn'),
        date: p.date,
        merchant: p.merchant,
        amount: p.amount,
        accountId: account.id,
        categoryId: merchantCategory.get(p.merchant.toLowerCase()),
        notes: p.notes || undefined,
        importedAs: p.merchant,
        needsReview: merchantCategory.has(p.merchant.toLowerCase()) ? undefined : true,
      }))
    mutate((d) => {
      d.transactions.push(...txs)
      d.transactions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    })
    setDone({ imported: txs.length, skipped: ready.length - txs.length, failed: parsed.length - ready.length, account: account.name })
  }

  const colOptions = (allowNone = false) => (
    <>
      {allowNone && <option value={NONE}>None</option>}
      {Array.from({ length: colCount }, (_, i) => (
        <option key={i} value={i}>
          {header?.[i] ? `${i + 1}: ${header[i].slice(0, 22)}` : `Column ${i + 1}`}
        </option>
      ))}
    </>
  )

  return (
    <Modal title="Import CSV" onClose={onClose} width={820}>
      {done ? (
        <div className="empty">
          <div className="big">
            Imported {plural(done.imported, 'transaction')} into {done.account}
          </div>
          <div>
            {[
              done.skipped > 0 && `${plural(done.skipped, 'row')} already in this account ${done.skipped === 1 ? 'was' : 'were'} skipped.`,
              done.failed > 0 && `${plural(done.failed, 'row')} could not be read.`,
              'Merchants seen before kept their category. New ones are flagged for review.',
            ]
              .filter(Boolean)
              .join(' ')}
          </div>
          <div style={{ marginTop: 14 }}>
            <button className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="row wrap" style={{ marginBottom: 10 }}>
            <label className="btn small">
              Choose file…
              <input
                type="file"
                accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  e.target.value = '' // so choosing the same file again is still a change
                  if (f) f.text().then(adopt, () => setLoadError(`${f.name} could not be read.`))
                }}
              />
            </label>
            <span className="small muted">or paste below</span>
            <div className="spacer" />
            <span className="row small muted">
              First row is a header <Switch checked={hasHeader} onChange={setHasHeader} label="First row is a header" />
            </span>
          </div>
          {loadError && <div className="small red" style={{ marginBottom: 8 }}>{loadError}</div>}
          <textarea
            className="control"
            style={{ width: '100%', minHeight: 90, fontFamily: 'Consolas, monospace', fontSize: 11.5 }}
            placeholder={'Date,Description,Amount\n2026-09-04,TRADER JOES #552,-84.27'}
            value={raw}
            onChange={(e) => adopt(e.target.value)}
          />
          {rows.length > 0 && (
            <>
              <div className="row wrap" style={{ marginTop: 12 }}>
                <div className="field mt0">
                  <label htmlFor="csv-into-account">Into account</label>
                  <select id="csv-into-account" className="control" value={accountId} onChange={(e) => setPickedAccountId(e.target.value)}>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {a.currency ? ` (${a.currency})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field mt0">
                  <label htmlFor="csv-date-column">Date column</label>
                  <select id="csv-date-column" className="control" value={dateCol} onChange={(e) => setDateCol(+e.target.value)}>
                    {colOptions()}
                  </select>
                </div>
                <div className="field mt0">
                  <label htmlFor="csv-merchant-column">Merchant column</label>
                  <select id="csv-merchant-column" className="control" value={merchantCol} onChange={(e) => setMerchantCol(+e.target.value)}>
                    {colOptions()}
                  </select>
                </div>
                <div className="field mt0">
                  <label htmlFor="csv-field">{separate ? 'Money out column' : 'Amount column'}</label>
                  <select id="csv-field" className="control" value={amountCol} onChange={(e) => setAmountCol(+e.target.value)}>
                    {colOptions()}
                  </select>
                </div>
                <div className="field mt0">
                  <label htmlFor="csv-money-in-column">Money in column</label>
                  <select id="csv-money-in-column" className="control" value={creditCol} onChange={(e) => setCreditCol(+e.target.value)} title="For files that keep money in and money out in two columns">
                    {colOptions(true)}
                  </select>
                </div>
                {!separate && (
                  <div className="field mt0">
                    <label htmlFor="csv-direction-column">Direction column</label>
                    <select id="csv-direction-column"
                      className="control"
                      value={directionCol}
                      onChange={(e) => setDirectionCol(+e.target.value)}
                      title="For files that write every amount without a sign and say Dr or Cr, Debit or Credit in a column of its own"
                    >
                      {colOptions(true)}
                    </select>
                  </div>
                )}
                <div className="field mt0">
                  <label htmlFor="csv-notes-column">Notes column</label>
                  <select id="csv-notes-column" className="control" value={notesCol} onChange={(e) => setNotesCol(+e.target.value)}>
                    {colOptions(true)}
                  </select>
                </div>
                <div className="field mt0">
                  <label htmlFor="csv-date-format">Date format</label>
                  <select id="csv-date-format" className="control" value={dateFormat} onChange={(e) => setDateFormat(e.target.value as 'auto' | DateOrder)}>
                    <option value="auto">Auto</option>
                    <option value="dmy">Day first (DD/MM/YYYY)</option>
                    <option value="mdy">Month first (MM/DD/YYYY)</option>
                  </select>
                </div>
                {!separate && (
                  <div className="field mt0">
                    <label>Positive = spent?</label>
                    <span className="row" style={{ height: 32 }}>
                      <Switch checked={flipSign} onChange={setFlipSign} label="Positive amounts are money spent: flip signs" />
                      <span className="small muted">flip signs</span>
                    </span>
                  </div>
                )}
                <div className="field mt0">
                  <label>Already in this account</label>
                  <span className="row" style={{ height: 32 }}>
                    <Switch checked={skipHeld} onChange={setSkipHeld} label="Skip rows already in this account" />
                    <span className="small muted">skip those rows</span>
                  </span>
                </div>
              </div>
              {currencyMismatch && (
                <div className="notice warn" role="status" style={{ marginTop: 10 }}>
                  <AlertTriangle size={16} />
                  <span>
                    This file is in {fileCurrency}, and {account?.name} is held in {targetCurrency}. Amounts are recorded as {targetCurrency} without converting, so choose an account held in {fileCurrency} to keep them right.
                  </span>
                </div>
              )}
              {dateFormat === 'auto' && dateGuess.ambiguous && (
                <div className="small muted" style={{ marginTop: 8 }}>
                  Nothing in the date column says whether the day or the month comes first. It is read {order === 'mdy' ? 'month first' : 'day first'}; change Date format if that is wrong.
                </div>
              )}
              <div style={{ marginTop: 12, border: '1px solid var(--border-soft)', borderRadius: 8, overflow: 'hidden' }}>
                <table className="plain">
                  <thead>
                    <tr>
                      <th>OK</th>
                      <th>Date</th>
                      <th style={{ textAlign: 'left' }}>Merchant</th>
                      <th>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {parsed.slice(0, 8).map((p, i) => (
                      <tr key={i}>
                        <td style={{ textAlign: 'left' }}>{p.ok ? '✓' : <span className="red">✗</span>}</td>
                        <td>{p.date ?? 'n/a'}</td>
                        <td style={{ textAlign: 'left' }}>{p.merchant || 'n/a'}</td>
                        <td className={p.amount !== null && p.amount > 0 ? 'green' : ''}>{p.amount !== null ? fmtMoneyIn(account?.currency, p.amount) : 'n/a'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
                <span className="small muted">
                  {ready.length} of {plural(parsed.length, 'row')} ready
                  {heldCount > 0 && `, ${heldCount} already in this account`}
                </span>
                <button className="btn primary" disabled={importCount === 0 || !account} onClick={doImport}>
                  Import {plural(importCount, 'transaction')}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  )
}
