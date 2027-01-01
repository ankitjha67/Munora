import { useState, useEffect } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Plus, Landmark, PiggyBank, Wallet, CreditCard, CandlestickChart, Umbrella, Home, HandCoins, Trash2, Pencil } from 'lucide-react'
import type { Account, AccountType } from '../lib/types'
import { DEFAULT_PROFILE_ID } from '../lib/types'
import { useStore, useStoreCtx } from '../lib/store'
import { useScopedStore, useProfileScope } from '../lib/profiles'
import { accountBalanceOn, balanceToBase } from '../lib/selectors'
import { fmtMoney, fmtMoneyIn } from '../lib/format'
import { isValidISODate, monthKey, todayISO } from '../lib/dates'
import { upsertBalancePoint } from '../lib/balances'
import { accountFootprint, removeAccount } from '../lib/remove'
import { HOLDING_ACCOUNT_TYPES, syncHoldingBalances } from '../lib/holdings'
import { roundMoney } from '../lib/money'
import { ACCOUNT_TYPE_LABEL, ASSET_TYPES, CURRENCIES, LIABILITY_TYPES } from '../lib/constants'
import { accountTypeLabel } from '../lib/terms'
import { vehicleLabel, vehiclesForRegion, vehicle } from '../lib/vehicles'
import { Drawer, Switch } from '../components/ui'
import { Avatar } from '../components/ProfileSwitcher'
import { newId } from '../lib/ids'

const TYPE_ICON: Record<string, React.ComponentType<{ size?: number }>> = {
  checking: Landmark,
  savings: PiggyBank,
  cash: Wallet,
  credit: CreditCard,
  investment: CandlestickChart,
  retirement: Umbrella,
  real_estate: Home,
  loan: HandCoins,
}

const TYPE_COLORS: Record<string, string> = {
  checking: '#F59E0B',
  savings: '#10B981',
  cash: '#84CC16',
  credit: '#EC4899',
  investment: '#14B8A6',
  retirement: '#8B5CF6',
  real_estate: '#3B82F6',
  loan: '#EF4444',
}

/** Types usually tracked by a month-end value instead of by their transactions. */
const VALUED: AccountType[] = ['investment', 'retirement', 'real_estate', 'loan']

/** A card or a loan is money owed. It is stored as a negative balance and typed as a positive "amount owed". */
const isLiability = (t: AccountType) => (LIABILITY_TYPES as readonly string[]).includes(t)

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
/** "a", "a and b", "a, b and c". */
const listOf = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`)
/** Plain number text for an input, without float noise: 1234.5, never 1234.5000000001. */
const numText = (n: number) => String(roundMoney(n) + 0)

export default function AccountsPage() {
  const store = useScopedStore()
  const base = useStore()
  const { scope } = useProfileScope()
  const { mutate } = useStoreCtx()
  const [drawer, setDrawer] = useState<Account | 'new' | null>(null)
  const today = todayISO()
  const showOwner = scope === 'all' && base.profiles.length > 1

  // Other pages (Loans, Properties) link here as /accounts?edit=<id> to open the
  // editor for one account directly.
  const [params, setParams] = useSearchParams()
  const editId = params.get('edit')
  useEffect(() => {
    if (!editId) return
    const target = base.accounts.find((a) => a.id === editId)
    if (target) setDrawer(target)
    params.delete('edit')
    setParams(params, { replace: true })
  }, [editId, base.accounts, params, setParams])

  const order: AccountType[] = [...ASSET_TYPES, ...LIABILITY_TYPES] as AccountType[]
  const profileOf = (id?: string) => base.profiles.find((p) => p.id === (id ?? DEFAULT_PROFILE_ID))

  return (
    <>
      <div className="row">
        <span className="muted small">{store.accounts.length} accounts</span>
        <div className="spacer" />
        <button className="btn primary" onClick={() => setDrawer('new')}>
          <Plus /> Add account
        </button>
      </div>

      {order
        .filter((t) => store.accounts.some((a) => a.type === t))
        .map((type) => (
          <div className="card" key={type} style={{ padding: '10px 16px' }}>
            <div className="card-title" style={{ margin: '8px 0' }}>
              {accountTypeLabel(type)}
            </div>
            {store.accounts
              .filter((a) => a.type === type)
              .map((a) => {
                const Icon = TYPE_ICON[a.type] ?? Landmark
                const bal = accountBalanceOn(store, a, today)
                const foreign = a.currency && a.currency !== store.settings.currencyCode
                const owner = profileOf(a.profileId)
                return (
                  <div key={a.id} className="acctrow" style={{ cursor: 'pointer' }} onClick={() => setDrawer(a)}>
                    <span className="typechip" style={{ background: TYPE_COLORS[a.type] }}>
                      <Icon size={15} />
                    </span>
                    <span className="grow">
                      <div className="a-name">{a.name}</div>
                      <div className="a-sub">
                        {[vehicleLabel(a.subtype), a.institution, a.mask ? `····${a.mask}` : '', a.interestRate ? `${a.interestRate}%` : '', foreign ? a.currency : '']
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    </span>
                    {showOwner && owner && (
                      <span className="row small muted owner-badge" title={owner.name}>
                        <Avatar name={owner.name} color={owner.color} size="sm" />
                      </span>
                    )}
                    <span className="row small muted" onClick={(e) => e.stopPropagation()}>
                      <span className="hide-label">Hidden</span>
                      <Switch
                        label={`Hide ${a.name}`}
                        checked={!!a.hidden}
                        onChange={(v) =>
                          mutate((d) => {
                            const acc = d.accounts.find((x) => x.id === a.id)
                            if (acc) acc.hidden = v || undefined
                          })
                        }
                      />
                    </span>
                    <span className="a-bal" style={{ minWidth: 120 }}>
                      {fmtMoneyIn(a.currency, bal)}
                      {foreign && <div className="a-sub num">≈ {fmtMoney(balanceToBase(store, a, bal))}</div>}
                    </span>
                    {/* The whole row opens the editor, but a visible control makes
                        editing and deleting discoverable rather than a hidden gesture. */}
                    <button className="iconbtn row-edit" title={`Edit or delete ${a.name}`} aria-label={`Edit or delete ${a.name}`} onClick={(e) => { e.stopPropagation(); setDrawer(a) }}>
                      <Pencil size={15} />
                    </button>
                  </div>
                )
              })}
          </div>
        ))}

      {drawer !== null && (
        <AccountDrawer
          account={drawer === 'new' ? null : drawer}
          defaultProfileId={scope === 'all' ? DEFAULT_PROFILE_ID : scope}
          onClose={() => setDrawer(null)}
        />
      )}
    </>
  )
}

function AccountDrawer({ account, defaultProfileId, onClose }: { account: Account | null; defaultProfileId: string; onClose: () => void }) {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const today = todayISO()

  // `account` is the record as it was when the editor opened. Prices and other writers
  // may have touched it since, so anything saved back is read from the store, not from it.
  const live = account ? (store.accounts.find((a) => a.id === account.id) ?? account) : null
  const base = store.settings.currencyCode

  const [name, setName] = useState(account?.name ?? '')
  const [type, setType] = useState<AccountType>(account?.type ?? 'checking')
  const [subtype, setSubtype] = useState(account?.subtype ?? '')
  const [profileId, setProfileId] = useState(account?.profileId ?? defaultProfileId)
  const [currency, setCurrencyState] = useState(account?.currency ?? '')
  const [institution, setInstitution] = useState(account?.institution ?? '')
  const [mask, setMask] = useState(account?.mask ?? '')
  const [openingDate, setOpeningDate] = useState(account?.openingDate ?? today)
  const [interestRate, setInterestRate] = useState(account?.interestRate ? String(account.interestRate) : '')
  const [originalPrincipal, setOriginalPrincipal] = useState(account?.originalPrincipal ? String(account.originalPrincipal) : '')

  const startsOwed = account ? isLiability(account.type) : false
  const hasHistory = (live?.balanceHistory?.length ?? 0) > 0
  const balanceNow = live ? accountBalanceOn(store, live, today) : 0
  // Balances are typed the way people say them: what a card or loan owes is a positive figure.
  const [openingBalance, setOpeningBalance] = useState(account ? numText(startsOwed ? -account.openingBalance : account.openingBalance) : '')
  const [currentBalance, setCurrentBalance] = useState(account && hasHistory ? numText(startsOwed ? -balanceNow : balanceNow) : '')

  const owed = isLiability(type)
  const sign = owed ? -1 : 1
  const foot = account ? accountFootprint(store, account.id) : { transactions: 0, holdings: 0, goals: 0, properties: 0, recurring: 0 }
  const fromHoldings = foot.holdings > 0
  const showValue = !fromHoldings && (hasHistory || VALUED.includes(type))
  const { region: regionVehicles, other } = vehiclesForRegion(store.settings.region ?? 'US')
  const currencyOptions = [...new Set([...(currency ? [currency] : []), ...CURRENCIES])].filter((c) => c !== base)

  const pickVehicle = (key: string) => {
    setSubtype(key)
    const v = vehicle(key)
    if (v) setType(v.type)
  }

  const opening = openingBalance.trim() === '' ? 0 : Number(openingBalance)
  const current = currentBalance.trim() === '' ? undefined : Number(currentBalance)
  const rate = interestRate.trim() === '' ? undefined : Number(interestRate)
  const principal = originalPrincipal.trim() === '' ? undefined : Number(originalPrincipal)

  const problem = !name.trim()
    ? ''
    : !Number.isFinite(opening)
      ? 'The opening balance is not a number.'
      : !isValidISODate(openingDate)
        ? 'Choose the date the opening balance is from.'
        : openingDate > today
          ? 'The opening date cannot be in the future: the account would be left out of your totals until then.'
          : current !== undefined && !Number.isFinite(current)
            ? 'The current balance is not a number.'
            : rate !== undefined && !(Number.isFinite(rate) && rate >= 0 && rate <= 100)
              ? 'The interest rate should be between 0 and 100.'
              : principal !== undefined && !(Number.isFinite(principal) && principal > 0)
                ? 'The original principal should be above zero.'
                : fromHoldings && !HOLDING_ACCOUNT_TYPES.includes(type)
                  ? `This account has ${plural(foot.holdings, 'holding')}. Move or delete them on the Investments page before changing it to ${accountTypeLabel(type).toLowerCase()}.`
                  : ''

  const save = () => {
    if (!name.trim() || problem) return
    mutate((d) => {
      const existing = account ? d.accounts.find((x) => x.id === account.id) : undefined
      // Deleted elsewhere while the editor was open: there is nothing to save into.
      if (account && !existing) return
      const rec: Account = existing ?? { id: newId('acc'), name: '', type, openingBalance: 0, openingDate }
      const currencyChanged = (rec.currency || undefined) !== (currency || undefined)
      rec.name = name.trim()
      rec.type = type
      rec.subtype = subtype || undefined
      rec.profileId = profileId
      rec.institution = institution.trim() || undefined
      rec.mask = mask.trim() || undefined
      rec.openingBalance = roundMoney(sign * opening) + 0
      rec.openingDate = openingDate
      rec.currency = currency || undefined
      rec.interestRate = rate
      rec.originalPrincipal = type === 'loan' ? principal : undefined
      if (!existing) d.accounts.push(rec)

      if (fromHoldings) {
        // The balance is the sum of the holdings; a new currency changes that sum.
        if (currencyChanged) syncHoldingBalances(d)
      } else if (showValue && current !== undefined) {
        // Only a figure that differs from the balance on record is a new valuation.
        // Saving an unrelated edit must not stamp a point on this month.
        const value = roundMoney(sign * current) + 0
        const onRecord = existing ? accountBalanceOn(d, rec, today) : undefined
        const tracked = (rec.balanceHistory?.length ?? 0) > 0
        if (!tracked || value !== onRecord) upsertBalancePoint(rec, monthKey(today), value)
      }
    })
    onClose()
  }

  const remove = () => {
    if (!account) return
    const taken = [
      foot.transactions ? plural(foot.transactions, 'transaction') : '',
      foot.holdings ? plural(foot.holdings, 'holding') : '',
      foot.recurring ? plural(foot.recurring, 'recurring investment') : '',
    ].filter(Boolean)
    const unlinked = [foot.goals ? plural(foot.goals, 'goal') : '', foot.properties ? plural(foot.properties, 'property', 'properties') : ''].filter(Boolean)
    const detail =
      (taken.length ? ` This also deletes its ${listOf(taken)}.` : '') + (unlinked.length ? ` It will stop counting towards ${unlinked.join(' and ')}.` : '')
    if (!window.confirm(`Delete "${account.name}"?${detail} This cannot be undone.`)) return
    mutate((d) => removeAccount(d, account.id))
    onClose()
  }

  /** Go back to a balance worked out from the opening balance and the transactions. */
  const followTransactions = () => {
    if (!account) return
    if (!window.confirm(`Stop tracking "${account.name}" by month-end value? Its recorded monthly values are removed and its balance is worked out from the opening balance and its transactions instead.`)) return
    mutate((d) => {
      const rec = d.accounts.find((x) => x.id === account.id)
      if (rec) delete rec.balanceHistory
    })
    setCurrentBalance('')
  }

  const balanceLabel = owed ? 'owed' : type === 'real_estate' || type === 'investment' || type === 'retirement' ? 'value' : 'balance'
  const shownCurrency = currency || base

  return (
    <Drawer onClose={onClose}>
      <div className="row between">
        <h3>{account ? 'Edit account' : 'Add account'}</h3>
        {account && (
          <button className="iconbtn" onClick={remove} title="Delete account" aria-label={`Delete ${account.name}`}>
            <Trash2 />
          </button>
        )}
      </div>
      <div className="field">
        <label htmlFor="acc-name">Name</label>
        <input id="acc-name" className="control" value={name} onChange={(e) => setName(e.target.value)} placeholder="Joint Checking" autoFocus={!account} />
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="acc-owner">Owner</label>
          <select id="acc-owner" className="control" value={profileId} onChange={(e) => setProfileId(e.target.value)}>
            {store.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.relationship ? ` (${p.relationship})` : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="acc-vehicle">Vehicle</label>
          <select id="acc-vehicle" className="control" value={subtype} onChange={(e) => pickVehicle(e.target.value)}>
            <option value="">Generic ({accountTypeLabel(type)})</option>
            <optgroup label="Common">
              {regionVehicles.map((v) => (
                <option key={v.key} value={v.key}>
                  {v.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Other regions">
              {other.map((v) => (
                <option key={v.key} value={v.key}>
                  {v.label} ({v.region})
                </option>
              ))}
            </optgroup>
          </select>
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="acc-type">Type</label>
          <select id="acc-type" className="control" value={type} onChange={(e) => setType(e.target.value as AccountType)}>
            {Object.keys(ACCOUNT_TYPE_LABEL).map((k) => (
              <option key={k} value={k}>
                {accountTypeLabel(k)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="acc-inst">Institution</label>
          <input id="acc-inst" className="control" value={institution} onChange={(e) => setInstitution(e.target.value)} placeholder="Chase" />
        </div>
      </div>
      <div className="field">
        <label htmlFor="acc-cur">Currency (this account's amounts)</label>
        <select id="acc-cur" className="control" value={currency} onChange={(e) => setCurrencyState(e.target.value)}>
          <option value="">Base ({base})</option>
          {currencyOptions.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        {account && (currency || base) !== (account.currency || base) && (foot.transactions > 0 || hasHistory) && (
          <div className="small orange" style={{ marginTop: 4 }}>
            This relabels the amounts already on the account as {shownCurrency}. It does not convert them.
          </div>
        )}
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="acc-mask">Last 4 digits</label>
          <input id="acc-mask" className="control" value={mask} onChange={(e) => setMask(e.target.value)} placeholder="4821" maxLength={4} inputMode="numeric" />
        </div>
        <div className="field">
          <label htmlFor="acc-rate">Interest rate % (optional)</label>
          <input id="acc-rate" type="number" step="0.01" min="0" inputMode="decimal" className="control" value={interestRate} onChange={(e) => setInterestRate(e.target.value)} />
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="acc-open">{owed ? 'Amount owed at the start' : 'Opening balance'}</label>
          <input id="acc-open" type="number" step="0.01" inputMode="decimal" className="control" placeholder="0" value={openingBalance} onChange={(e) => setOpeningBalance(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="acc-date">As of</label>
          <input id="acc-date" type="date" max={today} className="control" value={openingDate} onChange={(e) => setOpeningDate(e.target.value)} />
        </div>
      </div>
      {owed && opening < 0 && <div className="small orange">A negative amount owed means the lender owes you. Enter what you owe as a positive figure.</div>}
      {type === 'loan' && (
        <div className="field">
          <label htmlFor="acc-principal">Original principal (what was borrowed)</label>
          <input id="acc-principal" type="number" step="0.01" min="0" inputMode="decimal" className="control" value={originalPrincipal} onChange={(e) => setOriginalPrincipal(e.target.value)} />
        </div>
      )}
      {fromHoldings && (
        <p className="small muted">
          Its {balanceLabel} today, {fmtMoneyIn(live?.currency, balanceNow)}, is calculated from {plural(foot.holdings, 'holding')} at live prices. Edit them on the{' '}
          <Link to="/investments" onClick={onClose}>
            Investments page
          </Link>
          .
        </p>
      )}
      {showValue && (
        <div className="field">
          <label htmlFor="acc-now">{owed ? 'Amount owed today' : `Current ${balanceLabel}`}</label>
          <input
            id="acc-now"
            type="number"
            step="0.01"
            inputMode="decimal"
            className="control"
            placeholder={account && !hasHistory ? numText(sign * balanceNow) : ''}
            value={currentBalance}
            onChange={(e) => setCurrentBalance(e.target.value)}
          />
          <div className="small muted" style={{ marginTop: 4 }}>
            {hasHistory
              ? 'A new figure is saved as this month\u2019s value. Earlier months keep theirs.'
              : account
                ? 'Leave this empty to keep working the balance out from its transactions. A figure here tracks the account by month-end value from now on.'
                : 'Optional. A figure here tracks the account by month-end value, the usual way for investments, property and loans.'}
          </div>
        </div>
      )}
      {account && hasHistory && !fromHoldings && foot.transactions > 0 && (
        <p className="small muted">
          The balance follows the month-end values, so its {plural(foot.transactions, 'transaction')} do not change it.{' '}
          <button type="button" className="linkbtn" onClick={followTransactions}>
            Follow the transactions instead
          </button>
        </p>
      )}
      {account && !(hasHistory && foot.transactions > 0) && <p className="small muted">{plural(foot.transactions, 'transaction')} on this account.</p>}
      {problem && <div className="small red" style={{ marginTop: 8 }}>{problem}</div>}
      <div className="row" style={{ marginTop: 20, justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={!name.trim() || problem !== ''} onClick={save}>
          {account ? 'Save changes' : 'Add account'}
        </button>
      </div>
    </Drawer>
  )
}
