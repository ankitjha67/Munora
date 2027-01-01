import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Plus, Search, Upload, ChevronRight } from 'lucide-react'
import { useStore, useStoreCtx } from '../lib/store'
import { useScopedStore } from '../lib/profiles'
import { useRange } from '../lib/range'
import { useToday } from '../lib/hooks'
import { accountById, categoryById, categoryColor, futureTx, groupOfCategory, hasUncategorized, merchantColor, reviewTx, toBase, uncategorizedTx } from '../lib/selectors'
import { fmtMoney } from '../lib/format'
import { monthLabel } from '../lib/dates'
import { DEFAULT_PROFILE_ID } from '../lib/types'
import type { Transaction } from '../lib/types'
import { parseAmount } from '../lib/txForm'
import { TxTable } from '../components/TxTable'
import { TxDrawer, CategorySelect, NO_CATEGORY } from '../components/TxDrawer'
import { CsvImportModal } from '../components/CsvImport'
import { UNCATEGORIZED_COLOR } from '../lib/constants'

type Chip = 'all' | 'review' | 'uncategorized' | 'split' | 'hidden' | 'future'
type GroupBy = 'none' | 'month' | 'category' | 'group' | 'merchant' | 'account' | 'type' | 'tag' | 'owner' | 'review'
type SortBy = 'date_desc' | 'date_asc' | 'amt_desc' | 'amt_asc'

const CHIPS: { key: Chip; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'review', label: 'Needs review' },
  { key: 'uncategorized', label: 'Uncategorized' },
  { key: 'split', label: 'Split' },
  { key: 'hidden', label: 'Hidden' },
  { key: 'future', label: 'Future dated' },
]

/**
 * Filters that are a list of things to deal with, not a view of a period. They cover
 * every date, so they hold exactly what the sidebar badge counts and nothing is out of
 * reach because the period on screen does not include it.
 */
const ALL_DATES: readonly Chip[] = ['review', 'uncategorized', 'future']

/** Rows drawn per open group before "Show more". */
const GROUP_PAGE = 100

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

const GROUP_OPTIONS: { key: GroupBy; label: string }[] = [
  { key: 'none', label: 'No grouping' },
  { key: 'month', label: 'Month' },
  { key: 'category', label: 'Category' },
  { key: 'group', label: 'Category group' },
  { key: 'merchant', label: 'Merchant' },
  { key: 'account', label: 'Account' },
  { key: 'type', label: 'Type' },
  { key: 'tag', label: 'Tag' },
  { key: 'owner', label: 'Owner' },
  { key: 'review', label: 'Review status' },
]

interface Group {
  key: string
  label: string
  color?: string
  total: number
  count: number
  txs: Transaction[]
}

export default function TransactionsPage() {
  const store = useScopedStore()
  const { mutate } = useStoreCtx()
  const { range } = useRange()
  const today = useToday()
  const [params, setParams] = useSearchParams()

  const asked = params.get('filter')
  const chip: Chip = CHIPS.some((c) => c.key === asked) ? (asked as Chip) : 'all'
  const setChip = (c: Chip) => setParams(c === 'all' ? {} : { filter: c }, { replace: true })
  const allDates = ALL_DATES.includes(chip)

  const [q, setQ] = useState('')
  const [typeF, setTypeF] = useState('all')
  const [accountF, setAccountF] = useState('all')
  const [categoryF, setCategoryF] = useState('all')
  const [tagF, setTagF] = useState('all')
  const [amtMin, setAmtMin] = useState('')
  const [amtMax, setAmtMax] = useState('')
  const [groupBy, setGroupBy] = useState<GroupBy>('none')
  const [sortBy, setSortBy] = useState<SortBy>('date_desc')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [drawerTx, setDrawerTx] = useState<Transaction | 'new' | null>(null)
  const [csvOpen, setCsvOpen] = useState(false)
  const [limit, setLimit] = useState(400)
  // Groups open by default while there are few of them; a click on one overrides that.
  const [groupOpen, setGroupOpen] = useState<Record<string, boolean>>({})
  const [groupLimits, setGroupLimits] = useState<Record<string, number>>({})
  const [note, setNote] = useState<string | null>(null)

  const cats = categoryById(store)
  const accs = accountById(store)
  const baseAmt = (t: Transaction) => toBase(store, t.accountId, t.amount)

  // A filter can outlive what it points at: the person in view changes, or a category
  // or tag is deleted. The menu would then read "All" while the list stayed filtered
  // to nothing, so a choice that no longer exists counts as no choice.
  const accountFilter = store.accounts.some((a) => a.id === accountF) ? accountF : 'all'
  const categoryFilter = categoryF === 'none' || cats.has(categoryF) ? categoryF : 'all'
  const tagFilter = store.tags.some((t) => t.id === tagF) ? tagF : 'all'

  const upcoming = futureTx(store, today)

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    // Amounts are compared in the base currency whichever way round they were typed.
    const bounds = [parseAmount(amtMin), parseAmount(amtMax)].map((n) => (n === null ? null : Math.abs(n)))
    const [min, max] = bounds[0] !== null && bounds[1] !== null && bounds[0] > bounds[1] ? [bounds[1], bounds[0]] : bounds
    const queue =
      chip === 'uncategorized'
        ? new Set(uncategorizedTx(store).map((t) => t.id))
        : chip === 'review'
          ? new Set(reviewTx(store).map((t) => t.id))
          : chip === 'future'
            ? new Set(upcoming.map((t) => t.id))
            : null
    return store.transactions.filter((t) => {
      if (queue) {
        if (!queue.has(t.id)) return false
      } else {
        if (t.date < range.start || t.date > range.end) return false
        if (chip === 'hidden') {
          if (!t.hidden) return false
        } else if (t.hidden) return false
        if (chip === 'split' && !(t.splits && t.splits.length > 0)) return false
      }
      if (typeF === 'income' && (t.amount <= 0 || t.transfer)) return false
      if (typeF === 'expense' && (t.amount >= 0 || t.transfer)) return false
      if (typeF === 'transfer' && !t.transfer) return false
      if (accountFilter !== 'all' && t.accountId !== accountFilter) return false
      if (categoryFilter !== 'all') {
        const inSplits = t.splits?.some((s) => s.categoryId === categoryFilter)
        if (categoryFilter === 'none' ? !hasUncategorized(t) : t.categoryId !== categoryFilter && !inSplits) return false
      }
      if (tagFilter !== 'all' && !t.tagIds?.includes(tagFilter)) return false
      if (min !== null || max !== null) {
        const a = Math.abs(baseAmt(t))
        if (min !== null && a < min) return false
        if (max !== null && a > max) return false
      }
      if (needle) {
        const catName = t.categoryId ? (cats.get(t.categoryId)?.name.toLowerCase() ?? '') : ''
        const hay = `${t.merchant} ${t.notes ?? ''} ${t.importedAs ?? ''} ${catName} ${Math.abs(t.amount).toFixed(2)}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, range, chip, typeF, accountFilter, categoryFilter, tagFilter, q, amtMin, amtMax, cats, upcoming])

  const sorted = useMemo(() => {
    const arr = [...filtered]
    switch (sortBy) {
      case 'date_asc':
        arr.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1))
        break
      case 'amt_desc':
        arr.sort((a, b) => baseAmt(b) - baseAmt(a))
        break
      case 'amt_asc':
        arr.sort((a, b) => baseAmt(a) - baseAmt(b))
        break
      default:
        arr.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? 1 : -1))
    }
    return arr
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, sortBy, store])

  const groups = useMemo<Group[]>(() => {
    if (groupBy === 'none') return []
    const map = new Map<string, Group>()
    const put = (key: string, label: string, color: string | undefined, t: Transaction) => {
      const g = map.get(key) ?? { key, label, color, total: 0, count: 0, txs: [] }
      g.total += baseAmt(t)
      g.count++
      g.txs.push(t)
      map.set(key, g)
    }
    for (const t of sorted) {
      switch (groupBy) {
        case 'month': {
          const m = t.date.slice(0, 7)
          put(m, monthLabel(m), 'var(--accent)', t)
          break
        }
        case 'category': {
          if (t.splits && t.splits.length) put('__split', 'Split', UNCATEGORIZED_COLOR, t)
          else if (t.categoryId) put(t.categoryId, cats.get(t.categoryId)?.name ?? 'Unknown', categoryColor(store, t.categoryId), t)
          else if (t.transfer) put('__transfer', 'Transfers', UNCATEGORIZED_COLOR, t)
          else put('__uncat', 'Uncategorized', UNCATEGORIZED_COLOR, t)
          break
        }
        case 'group': {
          const g = groupOfCategory(store, t.categoryId)
          if (g) put(g.id, g.name, g.color, t)
          else if (t.transfer) put('__transfer', 'Transfers', UNCATEGORIZED_COLOR, t)
          else if (t.splits && t.splits.length) put('__split', 'Split', UNCATEGORIZED_COLOR, t)
          else put('__uncat', 'Uncategorized', UNCATEGORIZED_COLOR, t)
          break
        }
        case 'merchant':
          put(t.merchant, t.merchant, merchantColor(t.merchant), t)
          break
        case 'account':
          put(t.accountId, accs.get(t.accountId)?.name ?? 'Unknown', undefined, t)
          break
        case 'type': {
          if (t.transfer) put('transfer', 'Transfers', UNCATEGORIZED_COLOR, t)
          else if (baseAmt(t) >= 0) put('income', 'Income', 'var(--green)', t)
          else put('expense', 'Expenses', 'var(--accent)', t)
          break
        }
        case 'owner': {
          const pid = accs.get(t.accountId)?.profileId ?? DEFAULT_PROFILE_ID
          const p = store.profiles.find((x) => x.id === pid)
          put(pid, p?.name ?? 'You', p?.color, t)
          break
        }
        case 'tag': {
          if (t.tagIds && t.tagIds.length) {
            for (const id of t.tagIds) put(`tag_${id}`, store.tags.find((x) => x.id === id)?.name ?? 'Tag', 'var(--accent)', t)
          } else put('__untagged', 'Untagged', UNCATEGORIZED_COLOR, t)
          break
        }
        case 'review':
          put(t.needsReview ? 'review' : 'reviewed', t.needsReview ? 'Needs review' : 'Reviewed', t.needsReview ? 'var(--accent)' : 'var(--green)', t)
          break
      }
    }
    const list = [...map.values()]
    if (groupBy === 'month') list.sort((a, b) => (a.key < b.key ? 1 : -1))
    else list.sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
    return list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sorted, groupBy, store, cats, accs])

  const groupsOpenByDefault = groups.length <= 10
  const isOpen = (key: string) => groupOpen[key] ?? groupsOpenByDefault

  // What a bulk action applies to: the ticked rows that are still in the list. A row
  // ticked before the filters changed is not something the user can see any more, so
  // "Delete" must not reach it.
  const active = useMemo(() => {
    if (selected.size === 0) return selected
    const out = new Set<string>()
    for (const t of filtered) if (selected.has(t.id)) out.add(t.id)
    return out
  }, [filtered, selected])
  useEffect(() => {
    if (active.size !== selected.size) setSelected(active)
  }, [active, selected])

  const summary = useMemo(() => {
    let inn = 0
    let out = 0
    let review = 0
    for (const t of filtered) {
      if (!t.transfer) {
        const base = baseAmt(t)
        if (base > 0) inn += base
        else out -= base
      }
      if (t.needsReview) review++
    }
    return { inn, out, review }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, store])

  const toggle = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const toggleDay = (ids: string[], on: boolean) =>
    setSelected((cur) => {
      const next = new Set(cur)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })

  const toggleGroup = (key: string) => setGroupOpen((cur) => ({ ...cur, [key]: !(cur[key] ?? groupsOpenByDefault) }))

  const changeGrouping = (g: GroupBy) => {
    setGroupBy(g)
    setGroupOpen({})
    setGroupLimits({})
  }

  const bulk = (fn: (t: Transaction) => void) => {
    mutate((d) => {
      for (const t of d.transactions) if (active.has(t.id)) fn(t)
    })
    setSelected(new Set())
    setNote(null)
  }

  /** Split transactions keep their splits: one category for all would erase them. */
  const bulkCategory = (choice: string) => {
    const categoryId = choice === NO_CATEGORY ? undefined : choice
    let kept = 0
    mutate((d) => {
      for (const t of d.transactions) {
        if (!active.has(t.id)) continue
        if (t.splits && t.splits.length > 0) {
          kept++
          continue
        }
        t.categoryId = categoryId
        t.needsReview = undefined
      }
    })
    setSelected(new Set())
    setNote(kept > 0 ? `${plural(kept, 'split transaction')} kept ${kept === 1 ? 'its' : 'their'} own categories. Open ${kept === 1 ? 'it' : 'one'} to change how it is split.` : null)
  }

  const bulkDelete = () => {
    if (!window.confirm(`Delete ${plural(active.size, 'transaction')}? This cannot be undone.`)) return
    mutate((d) => {
      d.transactions = d.transactions.filter((t) => !active.has(t.id))
    })
    setSelected(new Set())
    setNote(null)
  }

  const clearFilters = () => {
    setQ('')
    setTypeF('all')
    setAccountF('all')
    setCategoryF('all')
    setTagF('all')
    setAmtMin('')
    setAmtMax('')
    setChip('all')
  }
  const anyFilter = q || typeF !== 'all' || accountFilter !== 'all' || categoryFilter !== 'all' || tagFilter !== 'all' || amtMin || amtMax || chip !== 'all'
  const code = store.settings.currencyCode

  return (
    <>
      <div className="row wrap">
        <div className="search-wrap">
          <Search />
          <input className="control" placeholder="Search merchant, notes, category or amount" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="spacer" />
        <button className="btn" onClick={() => setCsvOpen(true)}>
          <Upload /> Import CSV
        </button>
        <button className="btn primary" onClick={() => setDrawerTx('new')}>
          <Plus /> Add transaction
        </button>
      </div>

      <div className="row wrap">
        <div className="chips">
          {CHIPS.filter((c) => c.key !== 'future' || upcoming.length > 0 || chip === 'future').map((c) => (
            <button key={c.key} className={`chip${chip === c.key ? ' active' : ''}`} aria-pressed={chip === c.key} onClick={() => setChip(c.key)}>
              {c.key === 'future' ? `${c.label} (${upcoming.length})` : c.label}
            </button>
          ))}
        </div>
        <div className="spacer" />
        <select className="control" aria-label="Type" value={typeF} onChange={(e) => setTypeF(e.target.value)}>
          <option value="all">All types</option>
          <option value="income">Income</option>
          <option value="expense">Expense</option>
          <option value="transfer">Transfers</option>
        </select>
        <select className="control" aria-label="Account" value={accountFilter} onChange={(e) => setAccountF(e.target.value)}>
          <option value="all">All accounts</option>
          {store.accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select className="control" aria-label="Category" value={categoryFilter} onChange={(e) => setCategoryF(e.target.value)}>
          <option value="all">All categories</option>
          <option value="none">Uncategorized</option>
          {store.categoryGroups.map((g) => (
            <optgroup key={g.id} label={g.name}>
              {store.categories
                .filter((c) => c.groupId === g.id)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        {store.tags.length > 0 && (
          <select className="control" aria-label="Tag" value={tagFilter} onChange={(e) => setTagF(e.target.value)}>
            <option value="all">All tags</option>
            {store.tags.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="row wrap" style={{ gap: 8 }}>
        <label className="small muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          Group by
          <select className="control" value={groupBy} onChange={(e) => changeGrouping(e.target.value as GroupBy)}>
            {GROUP_OPTIONS.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="small muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          Sort
          <select className="control" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortBy)}>
            <option value="date_desc">Newest first</option>
            <option value="date_asc">Oldest first</option>
            <option value="amt_desc">Amount: high to low</option>
            <option value="amt_asc">Amount: low to high</option>
          </select>
        </label>
        <span className="row" style={{ gap: 4 }}>
          <input
            className="control"
            style={{ width: 104 }}
            type="number"
            min="0"
            inputMode="decimal"
            placeholder={`Min ${code}`}
            aria-label={`Smallest amount in ${code}`}
            title={`Amounts are compared in ${code}, whichever currency the account is in`}
            value={amtMin}
            onChange={(e) => setAmtMin(e.target.value)}
          />
          <span className="muted small">to</span>
          <input
            className="control"
            style={{ width: 104 }}
            type="number"
            min="0"
            inputMode="decimal"
            placeholder={`Max ${code}`}
            aria-label={`Largest amount in ${code}`}
            title={`Amounts are compared in ${code}, whichever currency the account is in`}
            value={amtMax}
            onChange={(e) => setAmtMax(e.target.value)}
          />
        </span>
        {anyFilter && (
          <button className="btn small ghost" onClick={clearFilters}>
            Clear filters
          </button>
        )}
      </div>

      <div className="tx-summary">
        <b>{plural(filtered.length, 'transaction')}</b>
        {allDates && (
          <>
            <span>·</span>
            <span>all dates</span>
          </>
        )}
        <span>·</span>
        <span className="in num">{fmtMoney(summary.inn)} in</span>
        <span>·</span>
        <span className="num">{fmtMoney(summary.out)} out</span>
        {groupBy !== 'none' && (
          <>
            <span>·</span>
            <span>{plural(groups.length, 'group')}</span>
          </>
        )}
        {summary.review > 0 && chip !== 'review' && (
          <>
            <span>·</span>
            <button className="review-link" onClick={() => setChip('review')}>
              {summary.review} {summary.review === 1 ? 'needs' : 'need'} review
            </button>
          </>
        )}
      </div>
      {note && (
        <div className="notice" role="status">
          <span>{note}</span>
          <button className="btn small" onClick={() => setNote(null)}>
            Dismiss
          </button>
        </div>
      )}

      {groupBy === 'none' ? (
        <div className="card" style={{ padding: '4px 6px' }}>
          <TxTable txs={sorted} selectable selected={selected} onToggle={toggle} onToggleDay={toggleDay} onRowClick={(t) => setDrawerTx(t)} limit={limit} onShowMore={() => setLimit((l) => l + 400)} />
        </div>
      ) : (
        <div className="card" style={{ padding: '4px 6px' }}>
          {groups.map((g) => {
            const open = isOpen(g.key)
            const shown = groupLimits[g.key] ?? GROUP_PAGE
            return (
              <div key={g.key}>
                <div className="tx-group" role="button" tabIndex={0} aria-expanded={open} onClick={() => toggleGroup(g.key)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggleGroup(g.key))}>
                  <ChevronRight className={`caret${open ? ' open' : ''}`} />
                  {g.color && <span className="dot" style={{ background: g.color }} />}
                  <span className="g-name">{g.label}</span>
                  <span className="g-count">{g.count}</span>
                  <span className={`g-total num${g.total >= 0 ? ' green' : ''}`}>{fmtMoney(g.total)}</span>
                </div>
                {open && (
                  <div style={{ paddingBottom: 6 }}>
                    <TxTable
                      txs={g.txs}
                      selectable
                      selected={selected}
                      onToggle={toggle}
                      onToggleDay={toggleDay}
                      onRowClick={(t) => setDrawerTx(t)}
                      showHead={false}
                      limit={shown}
                      onShowMore={() => setGroupLimits((cur) => ({ ...cur, [g.key]: shown + GROUP_PAGE * 2 }))}
                    />
                  </div>
                )}
              </div>
            )
          })}
          {groups.length === 0 && <div className="empty">No transactions match</div>}
        </div>
      )}

      {active.size > 0 && (
        <div className="bulkbar">
          <span className="small" style={{ fontWeight: 650 }}>
            {active.size} selected
          </span>
          <BulkCategory onApply={bulkCategory} />
          <button className="btn small" onClick={() => bulk((t) => (t.needsReview = undefined))}>
            Mark reviewed
          </button>
          <button className="btn small" onClick={() => bulk((t) => (t.hidden = !t.hidden))}>
            Hide / unhide
          </button>
          <button className="btn small" onClick={bulkDelete}>
            Delete
          </button>
          <button className="btn small" onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}

      {drawerTx !== null && <TxDrawer tx={drawerTx} onClose={() => setDrawerTx(null)} key={drawerTx === 'new' ? 'new' : drawerTx.id} />}
      {csvOpen && <CsvImportModal onClose={() => setCsvOpen(false)} />}
    </>
  )
}

/** Nothing is chosen to begin with, so a stray click cannot strip every category. */
function BulkCategory({ onApply }: { onApply: (choice: string) => void }) {
  const store = useStore()
  const [val, setVal] = useState('')
  return (
    <span className="row" style={{ gap: 6 }}>
      <CategorySelect store={store} value={val} onChange={setVal} placeholder="Choose a category" label="Category for the selected transactions" />
      <button className="btn small" disabled={val === ''} onClick={() => onApply(val)}>
        Set category
      </button>
    </span>
  )
}
