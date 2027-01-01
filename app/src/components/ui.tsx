import type { InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { fmtMoney, fmtPct } from '../lib/format'
import type { RankRow } from '../lib/selectors'
import { merchantColor } from '../lib/selectors'

export function StatCard({ label, value, sub, dotColor, valueClass }: { label: string; value: ReactNode; sub?: ReactNode; dotColor?: string; valueClass?: string }) {
  return (
    <div className="statcard">
      <div className="label">
        {dotColor && <span className="dot" style={{ background: dotColor }} />}
        {label}
      </div>
      <div className={`value ${valueClass ?? ''}`}>{value}</div>
      {sub && <div className="sub">{sub}</div>}
    </div>
  )
}

export function Seg<T extends string>({ options, value, onChange }: { options: { key: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={o.key} type="button" aria-pressed={o.key === value} className={o.key === value ? 'active' : ''} onClick={() => onChange(o.key)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

// Overlays can stack: an editor opened from a list that is itself in a dialog. Escape
// closes the one on top only, so it takes one press per layer instead of dropping the
// whole stack and the half-finished edit with it.
const openOverlays: symbol[] = []

const TAB_STOPS = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * What an overlay owes the keyboard. Escape closes it. The focus moves into it when it
 * opens, Tab goes round inside it instead of wandering off into the page behind, and
 * when it closes the focus goes back to whatever opened it. Returns the ref for the
 * dialog's own box.
 */
function useOverlay(onClose: () => void) {
  const box = useRef<HTMLDivElement>(null)
  const latest = useRef(onClose)
  useEffect(() => {
    latest.current = onClose
  })
  useEffect(() => {
    const id = Symbol('overlay')
    openOverlays.push(id)
    const el = box.current
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (el) {
      // A field marked autoFocus has the focus already. Otherwise the box takes it, so
      // the next Tab lands on its first control and a screen reader says what opened.
      if (!el.contains(document.activeElement)) el.focus({ preventScroll: true })
      if (!el.hasAttribute('aria-labelledby')) {
        const heading = el.querySelector('h1, h2, h3')?.textContent
        if (heading) el.setAttribute('aria-label', heading)
      }
    }
    const h = (e: KeyboardEvent) => {
      if (openOverlays[openOverlays.length - 1] !== id) return
      if (e.key === 'Escape') return latest.current()
      if (e.key !== 'Tab' || !el) return
      const stops = [...el.querySelectorAll<HTMLElement>(TAB_STOPS)].filter((x) => x.getClientRects().length > 0)
      const at = document.activeElement
      if (stops.length === 0) {
        e.preventDefault()
        el.focus({ preventScroll: true })
      } else if (!el.contains(at)) {
        e.preventDefault()
        stops[0].focus()
      } else if (e.shiftKey && (at === stops[0] || at === el)) {
        e.preventDefault()
        stops[stops.length - 1].focus()
      } else if (!e.shiftKey && at === stops[stops.length - 1]) {
        e.preventDefault()
        stops[0].focus()
      }
    }
    window.addEventListener('keydown', h)
    return () => {
      window.removeEventListener('keydown', h)
      const i = openOverlays.indexOf(id)
      if (i >= 0) openOverlays.splice(i, 1)
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  return box
}

export function Modal({ title, onClose, children, width, actions }: { title: ReactNode; onClose: () => void; children: ReactNode; width?: number; actions?: ReactNode }) {
  const box = useOverlay(onClose)
  const titleId = useId()
  return (
    <div className="overlay center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" ref={box} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} style={width ? { width } : undefined}>
        <div className="modal-head">
          <h3 id={titleId}>{title}</h3>
          <div className="row">
            {actions}
            <button className="iconbtn" onClick={onClose} aria-label="Close">
              <X />
            </button>
          </div>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  )
}

export function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const box = useOverlay(onClose)
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="drawer" ref={box} role="dialog" aria-modal="true" tabIndex={-1}>
        {children}
      </div>
    </div>
  )
}

/** A switch. Give it `label` wherever it does not sit inside a <label> that already names it. */
export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <span className="switch">
      <input type="checkbox" role="switch" aria-label={label} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="knob" />
    </span>
  )
}

export function EmptyState({ title, sub, action }: { title: string; sub?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="big">{title}</div>
      {sub && <div>{sub}</div>}
      {action && <div style={{ marginTop: 14 }}>{action}</div>}
    </div>
  )
}

export function MerchantChip({ name }: { name: string }) {
  const initial = (name.replace(/^(Sq \*|PayPal \*|Toast \*)/i, '').trim()[0] ?? '?').toUpperCase()
  return (
    <span className="merchant-chip" style={{ background: merchantColor(name) }}>
      {initial}
    </span>
  )
}

/** Ranked horizontal bar list ("Mortgage · 1418 Linden Ave   $24,157.08  32%"). */
/**
 * What turns a row that opens something on a click into one the keyboard can open
 * too: it takes the focus, and Enter or Space does what the click does. For rows with
 * nothing else to press inside them. A row that holds a checkbox or a link keeps its
 * click and gets a real button on its name instead (see TxTable, Loans).
 */
export function pressable(run: () => void) {
  return {
    role: 'button' as const,
    tabIndex: 0,
    onClick: run,
    onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
      e.preventDefault() // Space would scroll the page
      run()
    },
  }
}

export function BarList({ rows, onRowClick, selectedKeys, limit }: { rows: RankRow[]; onRowClick?: (row: RankRow) => void; selectedKeys?: Set<string>; limit?: number }) {
  // Rows arrive largest first. A row can be negative (refunds beat the spending), so
  // the scale comes from the largest positive row and a negative one draws no bar.
  const max = rows.length && rows[0].amount > 0 ? rows[0].amount : 1
  const shown = limit ? rows.slice(0, limit) : rows
  return (
    <div className="barlist">
      {shown.map((r) => {
        const selected = selectedKeys?.has(r.key)
        return (
          <div
            key={r.key}
            className="barrow"
            {...(onRowClick ? pressable(() => onRowClick(r)) : undefined)}
            aria-pressed={onRowClick && selectedKeys ? !!selected : undefined}
            style={selected ? { background: 'var(--accent-soft)' } : undefined}
            title={`${r.name}, ${fmtMoney(r.amount)} (${fmtPct(r.share)})`}
          >
            <span className="name">
              <span className="dot" style={{ background: r.color }} />
              <span className="txt">{r.name}</span>
              {r.sub && <span className="sub txt"> · {r.sub}</span>}
            </span>
            <span className="amt">{fmtMoney(r.amount)}</span>
            <span className="share">{fmtPct(r.share)}</span>
            <span className="track">
              <span className="fill" style={{ width: r.amount > 0 ? `${Math.min(100, Math.max(2, (r.amount / max) * 100))}%` : 0, background: r.color }} />
            </span>
          </div>
        )
      })}
      {rows.length === 0 && <div className="empty small">Nothing in this range</div>}
    </div>
  )
}


/**
 * A text field that saves when it loses focus or Enter is pressed, and only when the
 * text really changed. While nobody is typing it shows the stored value, so restoring a
 * backup or resetting the data can never leave old text behind to be saved into new data,
 * and tabbing through a field never saves the figure it happened to be showing.
 */
export function CommitInput({
  value,
  onCommit,
  allowEmpty,
  ...rest
}: { value: string; onCommit: (next: string) => void; allowEmpty?: boolean } & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'onChange' | 'onBlur'>) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    if (draft === null) return
    const next = draft.trim()
    setDraft(null)
    if (next !== value && (next !== '' || allowEmpty)) onCommit(next)
  }
  return (
    <input
      className="control"
      {...rest}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        if (e.key === 'Escape') setDraft(null)
      }}
    />
  )
}
