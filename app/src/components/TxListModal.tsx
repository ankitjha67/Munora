import { useState } from 'react'
import type { Transaction } from '../lib/types'
import { useStore } from '../lib/store'
import { toBase } from '../lib/selectors'
import { Modal } from './ui'
import { TxTable } from './TxTable'
import { TxDrawer } from './TxDrawer'
import { fmtMoney } from '../lib/format'

/**
 * The transactions behind a figure. `total` is what they come to in the base currency;
 * pass it when only part of a transaction counts (one split of several), otherwise it
 * is the sum of the rows. Rows open in the editor, so a wrong category can be fixed
 * from the place it was noticed.
 */
export function TxListModal({ title, txs, total, onClose }: { title: string; txs: Transaction[]; total?: number; onClose: () => void }) {
  const store = useStore()
  const [editing, setEditing] = useState<Transaction | null>(null)
  // Rows show each account's own currency, so they cannot simply be added up.
  const sum = total ?? txs.reduce((a, t) => a + toBase(store, t.accountId, t.amount), 0)
  const count = `${txs.length} ${txs.length === 1 ? 'transaction' : 'transactions'}`
  return (
    <>
      <Modal title={title} onClose={onClose} actions={<span className="muted small num">{txs.length > 0 ? `${count} · ${fmtMoney(sum)}` : count}</span>}>
        <TxTable txs={txs} showHead={false} onRowClick={setEditing} />
      </Modal>
      {editing && <TxDrawer key={editing.id} tx={editing} onClose={() => setEditing(null)} />}
    </>
  )
}
