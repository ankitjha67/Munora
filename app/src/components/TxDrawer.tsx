import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Trash2, Plus } from 'lucide-react'
import type { Store, Transaction } from '../lib/types'
import { useStore, useStoreCtx } from '../lib/store'
import { useScopedStore } from '../lib/profiles'
import { useToday } from '../lib/hooks'
import { fmtMoneyIn } from '../lib/format'
import { monthEndISO, monthKey, todayISO } from '../lib/dates'
import { newId } from '../lib/ids'
import { roundMoney } from '../lib/money'
import type { SplitDraft } from '../lib/txForm'
import { checkSplits, dateProblem, defaultAccountId, parseAmount, splitDrafts } from '../lib/txForm'
import { Drawer, Seg, Switch } from './ui'

/** Option value for "no category" where the empty value is taken by a placeholder. */
export const NO_CATEGORY = '__none'

/**
 * Category picker grouped the way the reports are. With a `placeholder` nothing is
 * chosen to begin with and "Uncategorized" becomes a deliberate choice (NO_CATEGORY),
 * for places where applying the default by accident would wipe categories.
 */
export function CategorySelect({
  store,
  value,
  onChange,
  allowEmpty = true,
  placeholder,
  id,
  disabled,
  label,
}: {
  store: Store
  value: string
  onChange: (v: string) => void
  allowEmpty?: boolean
  placeholder?: string
  id?: string
  disabled?: boolean
  /** Spoken name, for a picker with no visible label of its own. */
  label?: string
}) {
  const groups = useMemo(() => {
    const inc = store.categoryGroups.filter((g) => g.kind === 'income')
    const exp = store.categoryGroups.filter((g) => g.kind === 'expense')
    return [...inc, ...exp].map((g) => ({ g, cats: store.categories.filter((c) => c.groupId === g.id) }))
  }, [store])
  return (
    <select id={id} className="control" aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {placeholder !== undefined && (
        <option value="" disabled>
          {placeholder}
        </option>
      )}
      {allowEmpty && <option value={placeholder !== undefined ? NO_CATEGORY : ''}>Uncategorized</option>}
      {groups.map(({ g, cats }) => (
        <optgroup key={g.id} label={g.name}>
          {cats.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )
}

type Direction = 'out' | 'in'

export function TxDrawer({ tx, onClose }: { tx: Transaction | 'new' | null; onClose: () => void }) {
  const store = useStore()
  const scoped = useScopedStore()
  const { mutate } = useStoreCtx()
  const today = useToday()
  const editing = tx !== 'new' && tx !== null ? tx : null

  // Amounts are stored signed (negative is money out). People think in a direction and
  // a figure, so that is what the form asks for; the sign is put back on save.
  const [dir, setDir] = useState<Direction>(editing && editing.amount > 0 ? 'in' : 'out')
  const sign = dir === 'out' ? -1 : 1
  const [date, setDate] = useState(editing?.date ?? todayISO())
  const [merchant, setMerchant] = useState(editing?.merchant ?? '')
  const [amount, setAmount] = useState<string>(editing ? String(Math.abs(editing.amount)) : '')
  // A new transaction starts on an account of the person being viewed.
  const [accountId, setAccountId] = useState(() => editing?.accountId ?? (defaultAccountId(scoped.accounts) || defaultAccountId(store.accounts)))
  // The account this form opened on stays in the list even when it is hidden, so the
  // picker always shows where the transaction really is.
  const [pinnedAccount] = useState(accountId)
  const [categoryId, setCategoryId] = useState(editing?.categoryId ?? '')
  const [tagIds, setTagIds] = useState<string[]>(editing?.tagIds ?? [])
  const [notes, setNotes] = useState(editing?.notes ?? '')
  const [needsReview, setNeedsReview] = useState(editing?.needsReview ?? false)
  const [reviewTouched, setReviewTouched] = useState(false)
  const [hidden, setHidden] = useState(editing?.hidden ?? false)
  const [transfer, setTransfer] = useState(editing?.transfer ?? false)
  const [splits, setSplits] = useState<SplitDraft[]>(() => splitDrafts(editing?.splits, editing && editing.amount > 0 ? 1 : -1))

  if (tx === null) return null

  const account = store.accounts.find((a) => a.id === accountId)
  const currency = account?.currency ?? store.settings.currencyCode
  const accountOptions = store.accounts.filter((a) => !a.hidden || a.id === pinnedAccount)

  const typed = parseAmount(amount)
  const magnitude = typed === null ? null : Math.abs(typed)
  const split = checkSplits(splits, magnitude)

  const problem =
    store.accounts.length === 0
      ? 'Add an account first. Every transaction belongs to one.'
      : !account
        ? 'Choose an account. The one this transaction was on no longer exists.'
        : dateProblem(date)
          ? dateProblem(date)
          : merchant.trim() === ''
            ? 'Say who it was paid to or received from.'
            : magnitude === null || magnitude === 0
              ? 'Enter an amount.'
              : split.problem

  // Categorising is usually what "needs review" was waiting for, so doing it clears
  // the flag unless the switch was set by hand in this edit.
  const categorized = () => {
    if (!reviewTouched) setNeedsReview(false)
  }

  const onAmount = (text: string) => {
    // A typed minus sign means money out, as it did when the field took signed amounts.
    const n = parseAmount(text)
    if (n !== null && n < 0) {
      setDir('out')
      setAmount(String(-n))
    } else setAmount(text)
  }

  const addSplit = () =>
    setSplits((cur) => {
      // The first part starts as the whole amount; each later one as what is left.
      const left = cur.length === 0 ? magnitude : split.remaining
      return [...cur, { id: newId('spl'), amount: left ? String(left) : '' }]
    })
  const editSplit = (id: string, patch: Partial<SplitDraft>) => setSplits((cur) => cur.map((x) => (x.id === id ? { ...x, ...patch } : x)))

  const save = () => {
    if (problem || magnitude === null) return
    const parts = split.splits.map((s) => ({ ...s, amount: roundMoney(s.amount * sign) }))
    const next: Transaction = {
      id: editing?.id ?? newId('txn'),
      date,
      merchant: merchant.trim(),
      amount: roundMoney(magnitude * sign),
      accountId,
      categoryId: parts.length > 0 ? undefined : categoryId || undefined,
      tagIds: tagIds.length ? tagIds : undefined,
      notes: notes.trim() || undefined,
      needsReview: needsReview || undefined,
      hidden: hidden || undefined,
      transfer: transfer || undefined,
      splits: parts.length ? parts : undefined,
      // What the statement called it stays with the transaction through every edit.
      importedAs: editing?.importedAs,
    }
    mutate((d) => {
      if (editing) {
        const i = d.transactions.findIndex((t) => t.id === editing.id)
        if (i >= 0) d.transactions[i] = next
      } else {
        d.transactions.push(next)
      }
      d.transactions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    })
    onClose()
  }

  const remove = () => {
    if (!editing) return
    if (!window.confirm('Delete this transaction?')) return
    mutate((d) => {
      d.transactions = d.transactions.filter((t) => t.id !== editing.id)
    })
    onClose()
  }

  const afterThisMonth = !dateProblem(date) && date > monthEndISO(monthKey(today))
  // A new form that nobody has typed in yet is incomplete, not wrong: say nothing.
  const showProblem = !!problem && (!!editing || merchant.trim() !== '' || amount.trim() !== '' || store.accounts.length === 0)

  return (
    <Drawer onClose={onClose}>
      <div className="row between">
        <h3>{editing ? 'Edit transaction' : 'Add transaction'}</h3>
        {editing && (
          <button className="iconbtn" onClick={remove} title="Delete transaction" aria-label="Delete transaction">
            <Trash2 />
          </button>
        )}
      </div>

      <div className="field">
        <Seg
          options={[
            { key: 'out', label: 'Money out' },
            { key: 'in', label: 'Money in' },
          ]}
          value={dir}
          onChange={setDir}
        />
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="tx-date">Date</label>
          <input id="tx-date" type="date" className="control" value={date} max="9999-12-31" onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="tx-amount">Amount in {currency}</label>
          <input id="tx-amount" type="number" step="0.01" min="0" inputMode="decimal" className="control" value={amount} placeholder="42.50" onChange={(e) => onAmount(e.target.value)} />
        </div>
      </div>
      {afterThisMonth && (
        <p className="small muted" style={{ marginTop: 0 }}>
          This date is after the current month. Reports pick it up when that month starts; until then it is listed under Future dated on the Transactions page.
        </p>
      )}
      <div className="field">
        <label htmlFor="tx-merchant">{dir === 'out' ? 'Paid to' : 'Received from'}</label>
        <input id="tx-merchant" className="control" value={merchant} placeholder={dir === 'out' ? "Trader Joe's" : 'Employer'} onChange={(e) => setMerchant(e.target.value)} />
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="tx-account">Account</label>
          <select id="tx-account" className="control" value={account ? accountId : ''} onChange={(e) => setAccountId(e.target.value)}>
            {!account && (
              <option value="" disabled>
                {store.accounts.length === 0 ? 'No accounts yet' : 'Choose an account'}
              </option>
            )}
            {accountOptions.map((a) => (
              <option key={a.id} value={a.id}>
                {a.hidden ? `${a.name} (hidden)` : a.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="tx-category">Category</label>
          {splits.length > 0 ? (
            <input id="tx-category" className="control" value="Split, see below" disabled readOnly />
          ) : (
            <CategorySelect
              id="tx-category"
              store={store}
              value={categoryId}
              onChange={(v) => {
                setCategoryId(v)
                if (v) categorized()
              }}
            />
          )}
        </div>
      </div>
      {store.accounts.length === 0 && (
        <p className="small muted" style={{ marginTop: 0 }}>
          <Link to="/accounts" onClick={onClose}>
            Add an account
          </Link>{' '}
          and come back.
        </p>
      )}
      {!!account?.balanceHistory?.length && (
        <p className="small muted" style={{ marginTop: 0 }}>
          The balance of {account.name} is entered by hand, so this transaction shows in the reports but does not change that balance.
        </p>
      )}
      {store.tags.length > 0 && (
        <div className="field">
          <label>Tags</label>
          <div className="chips">
            {store.tags.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={tagIds.includes(t.id)}
                className={`chip${tagIds.includes(t.id) ? ' active' : ''}`}
                onClick={() => setTagIds((cur) => (cur.includes(t.id) ? cur.filter((x) => x !== t.id) : [...cur, t.id]))}
              >
                {t.name}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="field">
        <label htmlFor="tx-notes">Notes</label>
        <textarea id="tx-notes" className="control" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        {editing?.importedAs && editing.importedAs !== merchant.trim() && editing.importedAs !== notes.trim() && (
          <div className="small muted" style={{ marginTop: 6, overflowWrap: 'anywhere' }}>
            On the statement: {editing.importedAs}
          </div>
        )}
      </div>

      <div className="field">
        <div className="row between">
          <label>
            Splits{' '}
            {splits.length > 0 && (
              <span className="muted">
                ({fmtMoneyIn(currency, split.sum)} of {magnitude !== null ? fmtMoneyIn(currency, magnitude) : 'n/a'})
              </span>
            )}
          </label>
          <button type="button" className="btn small" onClick={addSplit}>
            <Plus /> Add split
          </button>
        </div>
        {splits.length > 0 && <div className="small muted">Share the amount across categories. A part going the other way, such as a refund inside a purchase, takes a minus sign.</div>}
        {splits.map((sp, i) => (
          <div className="field-row" key={sp.id} style={{ marginTop: 6 }}>
            <input
              type="number"
              step="0.01"
              inputMode="decimal"
              className="control"
              style={{ width: 110 }}
              value={sp.amount}
              placeholder="10.00"
              aria-label={`Split ${i + 1} amount`}
              onChange={(e) => editSplit(sp.id, { amount: e.target.value })}
            />
            <div style={{ flex: 1 }}>
              <CategorySelect
                store={store}
                label={`Split ${i + 1} category`}
                value={sp.categoryId ?? ''}
                onChange={(v) => {
                  editSplit(sp.id, { categoryId: v || undefined })
                  if (v) categorized()
                }}
              />
            </div>
            <button type="button" className="iconbtn" onClick={() => setSplits((cur) => cur.filter((x) => x.id !== sp.id))} title="Remove this split" aria-label={`Remove split ${i + 1}`}>
              <Trash2 />
            </button>
          </div>
        ))}
        {splits.length > 0 && magnitude !== null && Math.abs(split.remaining) >= 0.005 && (
          <div className="small muted" style={{ marginTop: 6 }}>
            {split.remaining > 0 ? `${fmtMoneyIn(currency, split.remaining)} still to share out.` : `${fmtMoneyIn(currency, -split.remaining)} more than the transaction.`}
          </div>
        )}
      </div>

      <div className="field-row" style={{ marginTop: 16 }}>
        <label className="field row" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Switch
            checked={needsReview}
            onChange={(v) => {
              setNeedsReview(v)
              setReviewTouched(true)
            }}
          />{' '}
          <span className="small">Needs review</span>
        </label>
        <label className="field row" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Switch checked={hidden} onChange={setHidden} /> <span className="small">Hidden</span>
        </label>
        <label className="field row" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Switch checked={transfer} onChange={setTransfer} /> <span className="small">Transfer</span>
        </label>
      </div>
      {(hidden || transfer) && (
        <p className="small muted" style={{ marginTop: 0 }}>
          {transfer ? 'Transfers between your own accounts are left out of income and spending.' : 'Hidden transactions are left out of every report.'}
        </p>
      )}

      {showProblem && (
        <div className="small red" role="alert" style={{ marginTop: 14 }}>
          {problem}
        </div>
      )}
      <div className="row" style={{ marginTop: showProblem ? 8 : 22, justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn primary" disabled={!!problem} onClick={save}>
          {editing ? 'Save changes' : 'Add transaction'}
        </button>
      </div>
    </Drawer>
  )
}
