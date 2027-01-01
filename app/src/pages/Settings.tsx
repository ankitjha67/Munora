import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Plus, Trash2, FolderOpen, Download, Upload, RefreshCw, Globe, Eye, EyeOff, Loader2, Package as PackageIcon } from 'lucide-react'
import { useStore, useStoreCtx } from '../lib/store'
import { getStorage } from '../lib/storage'
import { Logo } from '../components/Shell'
import { MarketsEditor } from '../components/MarketsEditor'
import { DEFAULT_PROFILE_ID } from '../lib/types'
import type { LlmConfig } from '../lib/types'
import { buildDemoStore } from '../lib/seed'
import { clearFeedCaches } from '../lib/caches'
import { newId } from '../lib/ids'
import { APP_NAME, CURRENCIES, DEFAULT_UPDATE_REPO, RELATIONSHIPS, PROFILE_COLORS } from '../lib/constants'
import { GLOSSARY, REGIONS } from '../lib/terms'
import { fxRate, fxStale } from '../lib/fx'
import { fmtDateTime } from '../lib/format'
import { baseSwitchNeedsRate, switchBaseCurrency } from '../lib/baseCurrency'
import { holdingCurrencies, syncHoldingBalances } from '../lib/holdings'
import { buildBackup, backupFileName, readBackup, countStore, keepDeviceSettings } from '../lib/backup'
import { saveTextFile } from '../lib/files'
import { canRemoveProfile, heirOf, removeCategories, removeCategoryGroup, removeProfile, removeTag } from '../lib/remove'
import { checkForUpdate, getLastUpdateCheck, subscribeUpdateCheck, isValidRepo, normalizeRepo, assetForPlatform, fmtBytes } from '../lib/updates'
import { Avatar } from '../components/ProfileSwitcher'
import { CommitInput } from '../components/ui'
import { LLM_PROVIDERS, llmProvider, resolveLlm } from '../lib/llmProviders'
import { testLlm, autoPickModel } from '../lib/statements/llm'

type Flash = (text: string, bad?: boolean) => void

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

/** Whether the desktop app can encrypt keys and passwords. null = not the desktop app, or not known yet. */
function useSecretsProtected(): boolean | null {
  const [state, setState] = useState<boolean | null>(null)
  useEffect(() => {
    let alive = true
    window.munora
      ?.secretsProtected?.()
      .then((ok) => {
        if (alive) setState(ok)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  return state
}

export default function SettingsPage() {
  const store = useStore()
  const { mutate, replaceStore, erase, epoch, refreshFx, storageKind, openDataFolder } = useStoreCtx()
  const fileRef = useRef<HTMLInputElement>(null)
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null)
  const msgTimer = useRef<number | undefined>(undefined)
  const [busy, setBusy] = useState<'export' | 'base' | 'erase' | null>(null)
  const secretsProtected = useSecretsProtected()

  useEffect(() => () => window.clearTimeout(msgTimer.current), [])

  const flash: Flash = useCallback((text, bad = false) => {
    window.clearTimeout(msgTimer.current)
    setMsg({ text, bad })
    msgTimer.current = window.setTimeout(() => setMsg(null), bad ? 10000 : 6000)
  }, [])

  const counts = countStore(store)

  const exportJson = async (includeSecrets: boolean) => {
    if (busy) return
    setBusy('export')
    try {
      const file = buildBackup(store, { includeSecrets, appVersion: __APP_VERSION__ })
      const n = plural(file.manifest.counts.transactions, 'transaction')
      const out = await saveTextFile(backupFileName(includeSecrets), JSON.stringify(file, null, 2))
      const keysNote = includeSecrets ? ' It contains your keys and passwords, so delete it once the other device is set up.' : ''
      if (out.status === 'saved') flash(`Backup saved to ${out.where} (${n}).${keysNote}`)
      else if (out.status === 'started') flash(`Download started (${n}). Look in your browser's downloads.${keysNote}`)
      else if (out.status === 'failed') flash(`The backup was not saved: ${out.error}`, true)
      // 'canceled': the save dialog was closed, so there is nothing to report.
    } finally {
      setBusy(null)
    }
  }

  const importJson = async (f: File) => {
    try {
      const { store: restored, manifest, warnings } = readBackup(await f.text())
      // A normal backup carries no keys. Keep the ones this device already has.
      const next = keepDeviceSettings(restored, store)
      const c = countStore(next)
      const summary = [
        plural(c.transactions, 'transaction'),
        plural(c.accounts, 'account'),
        c.holdings ? plural(c.holdings, 'holding') : '',
        c.plans ? plural(c.plans, 'goal') : '',
        c.properties ? plural(c.properties, 'property', 'properties') : '',
      ]
        .filter(Boolean)
        .join(', ')
      const nl = String.fromCharCode(10)
      const from = manifest ? `${nl}${nl}Saved ${manifest.exportedAt.slice(0, 10)} by version ${manifest.appVersion}.` : ''
      const keptKeys = !manifest?.includesSecrets && !!(store.settings.llm?.apiKey || store.settings.emailInbox?.password || store.settings.statementPasswords?.length)
      const keys = keptKeys ? `${nl}${nl}The keys and passwords saved on this device are kept.` : ''
      const warn = warnings.length ? `${nl}${nl}${warnings.join(nl)}` : ''
      if (!window.confirm(`Replace everything currently in ${APP_NAME} with this backup?${nl}${nl}${summary}.${from}${keys}${warn}`)) return
      replaceStore(next)
      flash(`Restored ${summary}.`)
    } catch (e) {
      flash(`This file could not be restored: ${e instanceof Error ? e.message : String(e)}`, true)
    } finally {
      // Without this, choosing the same file a second time does nothing.
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const changeBase = async (newBase: string) => {
    const oldBase = store.settings.currencyCode
    if (newBase === oldBase || busy) return
    setBusy('base')
    try {
      // Goals, purchase prices and the planning spend are stored in the base currency
      // and have to be converted, which needs a rate between the two.
      if (baseSwitchNeedsRate(store) && fxRate(oldBase, newBase, store.fx) === undefined) await refreshFx()
      const converted = (store.plans?.length ?? 0) > 0 || store.properties.some((p) => p.purchasePrice !== undefined || p.lastRatePerArea !== undefined) || store.settings.fireMonthlyExpenses !== undefined
      let switched = false
      mutate((d) => {
        switched = switchBaseCurrency(d, newBase)
        if (switched) syncHoldingBalances(d)
      })
      if (switched) flash(`Base currency is now ${newBase}.${converted ? ` Goals, property purchase prices and planning amounts were converted from ${oldBase} at the current rate.` : ''} Account balances stay in their own currencies.`)
      else flash(`Could not switch to ${newBase}: there is no exchange rate for it yet. Connect to the internet and try again.`, true)
    } finally {
      setBusy(null)
    }
  }

  const eraseAll = async () => {
    if (busy) return
    if (
      !window.confirm(
        `Erase everything ${APP_NAME} has stored on this device? Accounts, transactions, goals, settings and saved keys are deleted and the app returns to the welcome screen. This cannot be undone, so download a backup first if you may want any of it back.`,
      )
    )
      return
    setBusy('erase')
    try {
      await erase()
    } catch (e) {
      setBusy(null)
      flash(`The data could not be erased: ${e instanceof Error ? e.message : String(e)}`, true)
    }
  }

  const dataPlace =
    storageKind === 'electron'
      ? `Your data lives in a single JSON file on this PC, with an automatic backup copy beside it.${
          secretsProtected === true
            ? ' API keys and passwords inside it are encrypted with your Windows account.'
            : secretsProtected === false
              ? ' Windows secure storage is not available on this PC, so API keys and passwords inside it are kept as plain text.'
              : ''
        }`
      : storageKind === 'capacitor'
        ? 'Your data is stored privately on this device and is left out of Android cloud backup and device-to-device transfer, so the only copies are the ones you download here.'
        : 'Browser preview: data is kept in this browser only. Use the desktop or mobile app for file storage.'

  return (
    <Fragment key={epoch}>
      {msg && (
        <div className={`notice flash ${msg.bad ? 'error' : ''}`} role="status">
          <span>{msg.text}</span>
          <button className="btn small" onClick={() => setMsg(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="card">
        <div className="card-title">General</div>
        <div className="row wrap" style={{ gap: 16 }}>
          <div className="field mt0">
            <label htmlFor="set-app-name">App name</label>
            <CommitInput
              id="set-app-name"
              value={store.settings.appName ?? APP_NAME}
              allowEmpty
              maxLength={40}
              onCommit={(v) =>
                mutate((d) => {
                  d.settings.appName = v && v !== APP_NAME ? v : undefined
                })
              }
            />
          </div>
          <div className="field mt0">
            <label htmlFor="set-base-currency">Base currency</label>
            <select id="set-base-currency" className="control" value={store.settings.currencyCode} disabled={busy === 'base'} onChange={(e) => void changeBase(e.target.value)}>
              {[...new Set([store.settings.currencyCode, ...CURRENCIES])].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>

          <div className="field mt0" style={{ flex: '1 1 260px' }}>
            <label htmlFor="set-show-amounts-in">Show amounts in</label>
            <select id="set-show-amounts-in"
              className="control"
              value={store.settings.displayInBase ? 'base' : 'native'}
              onChange={(e) =>
                mutate((d) => {
                  d.settings.displayInBase = e.target.value === 'base' || undefined
                })
              }
            >
              <option value="base">{store.settings.currencyCode} everywhere (convert)</option>
              <option value="native">Each account's own currency</option>
            </select>
            <div className="small muted" style={{ marginTop: 4 }}>
              {store.settings.displayInBase
                ? `Every amount, including individual transactions, is converted to ${store.settings.currencyCode} using live rates.`
                : 'Totals and charts use your base currency; individual accounts and their transactions stay in their own currency.'}
            </div>
          </div>
          <div className="field mt0">
            <label htmlFor="set-region-finance-terminology">Region (finance terminology)</label>
            <select id="set-region-finance-terminology"
              className="control"
              value={store.settings.region ?? 'US'}
              onChange={(e) =>
                mutate((d) => {
                  d.settings.region = e.target.value as NonNullable<typeof d.settings.region>
                })
              }
            >
              {REGIONS.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field mt0">
            <label htmlFor="set-theme">Theme</label>
            <select id="set-theme"
              className="control"
              value={store.settings.theme ?? 'system'}
              onChange={(e) =>
                mutate((d) => {
                  d.settings.theme = e.target.value as 'light' | 'dark' | 'system'
                })
              }
            >
              <option value="system">Match system</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </div>
        </div>
        <p className="small muted" style={{ marginBottom: 0 }}>
          Every account keeps its own currency, and foreign amounts are converted into the base currency for totals using the live rates below. Changing the base
          currency converts goals, property purchase prices and planning amounts; account balances are not rewritten. Region adapts labels across the app
          (Checking or Current account, Monthly payment or EMI, k/M or lakh/crore for ₹); see the glossary at the bottom.
        </p>
      </div>

      <PeopleCard flash={flash} />
      <FxCard />

      <div className="card">
        <div className="card-title">Your data</div>
        <p className="card-sub">
          {dataPlace} Download a copy to move to another machine, to move between desktop and mobile, or to keep your own backup.
        </p>

        <div className="data-counts">
          {(
            [
              ['transaction', counts.transactions, undefined],
              ['account', counts.accounts, undefined],
              ['holding', counts.holdings, undefined],
              ['goal', counts.plans, undefined],
              ['property', counts.properties, 'properties'],
              ['person', counts.profiles, 'people'],
              ['tracked fund', counts.trackedFunds, undefined],
            ] as [string, number, string | undefined][]
          ).map(([one, n, many]) => (
            <span key={one}>
              <b>{n.toLocaleString()}</b> {n === 1 ? one : (many ?? `${one}s`)}
            </span>
          ))}
        </div>

        <div className="row wrap">
          {storageKind === 'electron' && (
            <button className="btn" onClick={openDataFolder}>
              <FolderOpen /> Open data folder
            </button>
          )}
          <button className="btn primary" disabled={busy !== null} onClick={() => void exportJson(false)}>
            <Download /> {busy === 'export' ? 'Saving…' : 'Download all my data'}
          </button>
          <button className="btn" disabled={busy !== null} onClick={() => fileRef.current?.click()}>
            <Upload /> Restore from a file
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void importJson(f)
            }}
          />
          <div className="spacer" />
          <button
            className="btn"
            disabled={busy !== null}
            onClick={() => {
              if (!window.confirm('Replace everything with the sample household? Your own records are removed. Keys and passwords saved on this device are kept.')) return
              replaceStore(keepDeviceSettings(buildDemoStore(), store))
              flash('Sample data loaded.')
            }}
          >
            <RefreshCw /> Reset to demo data
          </button>
          <button className="btn danger" disabled={busy !== null} onClick={() => void eraseAll()}>
            <Trash2 /> {busy === 'erase' ? 'Erasing…' : 'Erase all data'}
          </button>
        </div>

        <details className="data-advanced">
          <summary>Moving to a new machine?</summary>
          <p className="small muted">
            The download above leaves out your AI key, mailbox password and statement passwords, because a backup file travels and those would travel with it. For
            a one-step move you can include them, then delete the file once the new machine is set up.
          </p>
          <button className="btn small" disabled={busy !== null} onClick={() => void exportJson(true)}>
            <Download size={13} /> Download including keys and passwords
          </button>
        </details>

        {storageKind === 'electron' && (
          <p className="small muted" style={{ marginTop: 10 }}>
            Installing a newer version of {APP_NAME} does not touch this data: it is kept in your user profile, not in the installed program, so an upgrade keeps
            everything as it is.
          </p>
        )}
        {storageKind === 'capacitor' && (
          <p className="small muted" style={{ marginTop: 10 }}>
            Downloads are written to Documents/{APP_NAME} on this device. Uninstalling the app removes its private data, so keep a download before you do.
          </p>
        )}
      </div>

      <UpdatesCard flash={flash} />

      <CategoriesCard />
      <TagsCard />
      <PropertiesCard />

      <div className="card">
        <div className="card-title">Markets and live prices</div>
        <p className="card-sub">
          Holdings and the markets strip on the Investments page are priced from Yahoo Finance, CoinGecko, gold-api.com and AMFI. Only instrument symbols are sent,
          never your balances or quantities.
        </p>
        <label className="row small" style={{ gap: 8, marginBottom: 12, cursor: 'pointer' }}>
          <input
            type="checkbox"
            className="cb"
            checked={store.settings.autoRefreshPrices !== false}
            onChange={(e) =>
              mutate((d) => {
                d.settings.autoRefreshPrices = e.target.checked ? undefined : false
              })
            }
          />
          <span>Update the prices of my holdings when {APP_NAME} opens and when they go stale</span>
        </label>
        <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>
          Markets strip
        </div>
        <MarketsEditor />
        <div className="row wrap" style={{ marginTop: 14 }}>
          <button
            className="btn small"
            onClick={() => {
              clearFeedCaches()
              flash('Cached prices, fund data, statistics and rate histories cleared. Each is fetched again the next time it is shown.')
            }}
          >
            <RefreshCw size={13} /> Clear cached market data
          </button>
        </div>
      </div>

      <LlmCard />
      <SavedSecretsCard />
      <ImportRulesCard />

      <GlossaryCard />
      <AboutCard />
    </Fragment>
  )
}

function AboutCard() {
  const store = useStore()
  const REPO = 'https://github.com/' + DEFAULT_UPDATE_REPO
  return (
    <div className="card">
      <div className="card-title">
        <span className="row" style={{ gap: 8 }}>
          <Logo size={18} /> About {APP_NAME}
        </span>
        <span className="small muted">v{__APP_VERSION__}</span>
      </div>
      <p className="card-sub">
        {APP_NAME} is a local-first personal-finance app for your whole household. Accounts, transactions, investments, loans and property in one place, with every
        figure kept on this device. There is no account to create and no server that holds your data; the only network calls are to services you choose (market
        and macro data, the update check, and your own AI provider).
      </p>
      <div className="about-grid">
        <div>
          <span className="small muted">Version</span>
          <b>{__APP_VERSION__}</b>
        </div>
        <div>
          <span className="small muted">Storage</span>
          <b>On this {storageLabel()}</b>
        </div>
        <div>
          <span className="small muted">Base currency</span>
          <b>{store.settings.currencyCode}</b>
        </div>
        <div>
          <span className="small muted">License</span>
          <b>MIT, open source</b>
        </div>
      </div>
      <div className="row wrap" style={{ gap: 8, marginTop: 12 }}>
        <a className="btn" href={REPO} target="_blank" rel="noreferrer">
          <Globe size={14} /> Project on GitHub
        </a>
        <a className="btn" href={REPO + '/releases'} target="_blank" rel="noreferrer">
          <Download size={14} /> All releases
        </a>
        <a className="btn" href={REPO + '/issues/new'} target="_blank" rel="noreferrer">
          Report an issue
        </a>
      </div>
      <p className="small muted" style={{ marginTop: 10 }}>
        Not affiliated with any commercial finance product. Nothing here is financial advice; for personalized investment, tax or legal decisions, consult a
        qualified professional.
      </p>
    </div>
  )
}

function storageLabel(): string {
  const k = getStorage().kind
  return k === 'electron' ? 'PC (local file)' : k === 'capacitor' ? 'device' : 'browser (preview)'
}

function FxCard() {
  const store = useStore()
  const { refreshFx } = useStoreCtx()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)

  const base = store.settings.currencyCode
  // Every currency something is held in: accounts, and positions priced in another currency.
  const inUse = useMemo(() => {
    const codes = new Set<string>()
    for (const a of store.accounts) if (a.currency && a.currency !== base) codes.add(a.currency)
    for (const c of holdingCurrencies(store)) if (c !== base) codes.add(c)
    return [...codes].sort()
  }, [store, base])
  const fx = store.fx
  // A table stamped 0 is the built-in set shipped with the app, not something fetched.
  const fetched = !!fx && fx.fetchedAt > 0
  const stale = fxStale(fx)

  const doRefresh = async () => {
    setBusy(true)
    setNote(null)
    const ok = await refreshFx()
    setBusy(false)
    setNote(ok ? { text: 'Rates updated.', bad: false } : { text: 'Could not fetch rates. Check your internet connection; the saved rates are still in use.', bad: true })
  }

  return (
    <div className="card">
      <div className="card-title">
        Currency &amp; live rates
        <button className="btn small" onClick={() => void doRefresh()} disabled={busy}>
          <RefreshCw /> {busy ? 'Fetching…' : 'Refresh rates'}
        </button>
      </div>
      <p className="card-sub">
        {fetched
          ? `Rates${fx.source ? ` from ${fx.source}` : ''}, updated ${fmtDateTime(fx.fetchedAt)}${stale ? ' (more than 12 hours old)' : ''}.`
          : 'Using the approximate rates built into the app. Refresh to fetch live rates.'}{' '}
        They refresh automatically when {APP_NAME} opens if they are older than 12 hours and anything is held in a foreign currency.
      </p>
      {note && <p className={`small ${note.bad ? 'red' : 'green'}`}>{note.text}</p>}
      {inUse.length === 0 ? (
        <p className="small muted" style={{ margin: 0 }}>
          Everything is in {base}. Set a currency on an account (Accounts, then edit) or add a holding priced in another currency and it will be converted here.
        </p>
      ) : (
        <div className="table-scroll">
          <table className="plain">
            <tbody>
              {inUse.map((c) => {
                const toBase = fxRate(c, base, fx)
                const fromBase = fxRate(base, c, fx)
                return (
                  <tr key={c}>
                    <td style={{ textAlign: 'left', fontWeight: 600 }}>{c}</td>
                    <td className={toBase ? undefined : 'red'}>{toBase ? `1 ${c} = ${toBase.toPrecision(4)} ${base}` : 'No rate yet: amounts are counted 1:1 until rates are refreshed'}</td>
                    <td>{fromBase ? `1 ${base} = ${fromBase.toPrecision(6)} ${c}` : ''}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function GlossaryCard() {
  return (
    <div className="card">
      <div className="card-title">
        <span className="row" style={{ gap: 8 }}>
          <Globe size={15} /> Finance terms around the world
        </span>
      </div>
      <p className="card-sub">The same concept, different names. The Region setting above switches which of these the app uses for its labels.</p>
      <div className="table-scroll">
        <table className="plain" style={{ minWidth: 640 }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left' }}>Concept</th>
              <th style={{ textAlign: 'left' }}>United States</th>
              <th style={{ textAlign: 'left' }}>United Kingdom</th>
              <th style={{ textAlign: 'left' }}>India</th>
            </tr>
          </thead>
          <tbody>
            {GLOSSARY.map((g) => (
              <tr key={g.concept}>
                <td style={{ textAlign: 'left', fontWeight: 600 }}>{g.concept}</td>
                <td style={{ textAlign: 'left' }}>{g.us}</td>
                <td style={{ textAlign: 'left' }}>{g.uk}</td>
                <td style={{ textAlign: 'left' }}>{g.in_}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const GROUP_COLORS = ['#64748B', '#0EA5E9', '#16A34A', '#DB2777', '#EA580C', '#7C3AED', '#0D9488', '#CA8A04']

function CategoriesCard() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const [newCat, setNewCat] = useState<Record<string, string>>({})
  const [adding, setAdding] = useState(false)
  const [groupName, setGroupName] = useState('')
  const [groupKind, setGroupKind] = useState<'expense' | 'income'>('expense')

  // Counted once per change to the data, not once per category on every render.
  const usage = useMemo(() => {
    const m = new Map<string, number>()
    const bump = (id?: string) => {
      if (id) m.set(id, (m.get(id) ?? 0) + 1)
    }
    for (const t of store.transactions) {
      if (t.splits?.length) for (const sp of t.splits) bump(sp.categoryId)
      else bump(t.categoryId)
    }
    return m
  }, [store.transactions])
  const used = (ids: string[]) => ids.reduce((n, id) => n + (usage.get(id) ?? 0), 0)
  const rulesFor = (ids: string[]) => store.importRules.filter((r) => r.categoryId && ids.includes(r.categoryId)).length

  const addGroup = () => {
    const name = groupName.trim()
    if (!name) return
    mutate((d) => {
      d.categoryGroups.push({ id: newId('grp'), name, kind: groupKind, color: GROUP_COLORS[d.categoryGroups.length % GROUP_COLORS.length] })
    })
    setGroupName('')
    setAdding(false)
  }

  const addCategory = (groupId: string) => {
    const name = (newCat[groupId] ?? '').trim()
    if (!name) return
    mutate((d) => {
      d.categories.push({ id: newId('cat'), groupId, name })
    })
    setNewCat((cur) => ({ ...cur, [groupId]: '' }))
  }

  const consequences = (ids: string[]) => {
    const parts = [`${plural(used(ids), 'transaction')} become uncategorized`]
    const rules = rulesFor(ids)
    if (rules) parts.push(`${plural(rules, 'import rule')} that used ${ids.length === 1 ? 'it' : 'them'} ${rules === 1 ? 'is' : 'are'} removed`)
    return parts.join(' and ')
  }

  return (
    <div className="card">
      <div className="card-title">
        Categories
        {!adding && (
          <button className="btn small" onClick={() => setAdding(true)}>
            <Plus /> Add group
          </button>
        )}
      </div>
      {adding && (
        <form
          className="subpanel row wrap"
          style={{ alignItems: 'flex-end', marginTop: 0, marginBottom: 10 }}
          onSubmit={(e) => {
            e.preventDefault()
            addGroup()
          }}
        >
          <div className="field mt0" style={{ flex: '1 1 180px' }}>
            <label htmlFor="new-group-name">Group name</label>
            <input id="new-group-name" className="control" autoFocus maxLength={60} placeholder="Household, Travel, Side income" value={groupName} onChange={(e) => setGroupName(e.target.value)} />
          </div>
          <div className="field mt0">
            <label htmlFor="new-group-kind">Counts as</label>
            <select id="new-group-kind" className="control" value={groupKind} onChange={(e) => setGroupKind(e.target.value as 'expense' | 'income')}>
              <option value="expense">Spending</option>
              <option value="income">Income</option>
            </select>
          </div>
          <button type="submit" className="btn primary" disabled={!groupName.trim()}>
            Add group
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setAdding(false)
              setGroupName('')
            }}
          >
            Cancel
          </button>
        </form>
      )}
      {store.categoryGroups.length === 0 && !adding && <p className="small muted" style={{ margin: 0 }}>No categories yet. Add a group, then the categories inside it.</p>}
      {store.categoryGroups.map((g) => {
        const cats = store.categories.filter((c) => c.groupId === g.id)
        return (
          <div key={g.id} style={{ borderTop: '1px solid var(--border-soft)', padding: '10px 0' }}>
            <div className="row">
              <input
                type="color"
                value={g.color}
                title="Group color"
                aria-label={`Color of ${g.name}`}
                style={{ width: 26, height: 26, border: 'none', background: 'none', padding: 0, cursor: 'pointer' }}
                onChange={(e) =>
                  mutate((d) => {
                    const gg = d.categoryGroups.find((x) => x.id === g.id)
                    if (gg) gg.color = e.target.value
                  })
                }
              />
              <CommitInput
                aria-label="Group name"
                style={{ fontWeight: 650, width: 220, minWidth: 0, flex: '0 1 220px' }}
                maxLength={60}
                value={g.name}
                onCommit={(v) =>
                  mutate((d) => {
                    const gg = d.categoryGroups.find((x) => x.id === g.id)
                    if (gg) gg.name = v
                  })
                }
              />
              <span className="badge">{g.kind === 'income' ? 'income' : 'spending'}</span>
              <div className="spacer" />
              <button
                className="iconbtn"
                title="Delete group"
                aria-label={`Delete group ${g.name}`}
                onClick={() => {
                  const ids = cats.map((c) => c.id)
                  if (!window.confirm(`Delete the group "${g.name}" and its ${plural(cats.length, 'category', 'categories')}? ${ids.length ? `${consequences(ids)}.` : ''}`)) return
                  mutate((d) => removeCategoryGroup(d, g.id))
                }}
              >
                <Trash2 />
              </button>
            </div>
            <div className="chips" style={{ marginTop: 8, paddingLeft: 34 }}>
              {cats.map((c) => (
                <span key={c.id} className="chip active" title={plural(usage.get(c.id) ?? 0, 'transaction')}>
                  {c.name}
                  <button
                    className="iconbtn"
                    style={{ padding: 0 }}
                    aria-label={`Delete category ${c.name}`}
                    onClick={() => {
                      if (!window.confirm(`Delete the category "${c.name}"? ${consequences([c.id])}.`)) return
                      mutate((d) => removeCategories(d, new Set([c.id])))
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                </span>
              ))}
              <form
                className="row"
                style={{ gap: 4 }}
                onSubmit={(e) => {
                  e.preventDefault()
                  addCategory(g.id)
                }}
              >
                <input
                  className="control"
                  style={{ width: 150, padding: '4px 9px' }}
                  placeholder="Add category…"
                  aria-label={`New category in ${g.name}`}
                  maxLength={60}
                  value={newCat[g.id] ?? ''}
                  onChange={(e) => setNewCat((cur) => ({ ...cur, [g.id]: e.target.value }))}
                />
                {(newCat[g.id] ?? '').trim() && (
                  <button type="submit" className="btn small">
                    Add
                  </button>
                )}
              </form>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function TagsCard() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const [name, setName] = useState('')
  const exists = store.tags.some((t) => t.name.toLowerCase() === name.trim().toLowerCase())
  const add = () => {
    const n = name.trim()
    if (!n || exists) return
    mutate((d) => {
      d.tags.push({ id: newId('tag'), name: n })
    })
    setName('')
  }
  return (
    <div className="card">
      <div className="card-title">Tags</div>
      <div className="chips">
        {store.tags.map((t) => (
          <span key={t.id} className="chip active">
            {t.name}
            <button
              className="iconbtn"
              style={{ padding: 0 }}
              aria-label={`Delete tag ${t.name}`}
              onClick={() => {
                const n = store.transactions.filter((x) => x.tagIds?.includes(t.id)).length
                if (n > 0 && !window.confirm(`Delete the tag "${t.name}"? It is removed from ${plural(n, 'transaction')}.`)) return
                mutate((d) => removeTag(d, t.id))
              }}
            >
              <Trash2 size={11} />
            </button>
          </span>
        ))}
        <form
          className="row"
          style={{ gap: 4 }}
          onSubmit={(e) => {
            e.preventDefault()
            add()
          }}
        >
          <input className="control" style={{ width: 150, padding: '4px 9px' }} placeholder="Add tag…" aria-label="New tag" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
          {name.trim() && !exists && (
            <button type="submit" className="btn small">
              Add
            </button>
          )}
        </form>
      </div>
      {exists && <p className="small muted" style={{ margin: '8px 0 0' }}>A tag with that name already exists.</p>}
    </div>
  )
}

function PropertiesCard() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')

  const add = () => {
    const n = name.trim()
    if (!n) return
    mutate((d) => {
      d.properties.push({ id: newId('prp'), name: n })
    })
    setName('')
    setAdding(false)
  }

  const update = (id: string, fn: (p: (typeof store.properties)[number]) => void) =>
    mutate((d) => {
      const pp = d.properties.find((x) => x.id === id)
      if (pp) fn(pp)
    })

  return (
    <div className="card">
      <div className="card-title">
        Properties
        {!adding && (
          <button className="btn small" onClick={() => setAdding(true)}>
            <Plus /> Add property
          </button>
        )}
      </div>
      <p className="card-sub">Each property gets its own page: link a valuation account, mortgage, income category, and expense group.</p>
      {adding && (
        <form
          className="subpanel row wrap"
          style={{ alignItems: 'flex-end', marginTop: 0, marginBottom: 10 }}
          onSubmit={(e) => {
            e.preventDefault()
            add()
          }}
        >
          <div className="field mt0" style={{ flex: '1 1 220px' }}>
            <label htmlFor="new-property-name">Property name</label>
            <input id="new-property-name" className="control" autoFocus maxLength={80} placeholder="412 Maple St" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <button type="submit" className="btn primary" disabled={!name.trim()}>
            Add property
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setAdding(false)
              setName('')
            }}
          >
            Cancel
          </button>
        </form>
      )}
      {store.properties.map((p) => (
        <div key={p.id} className="row wrap" style={{ borderTop: '1px solid var(--border-soft)', padding: '10px 0', alignItems: 'flex-end' }}>
          <div className="field mt0" style={{ flex: '1 1 170px', minWidth: 0 }}>
            <label htmlFor={`set-property-name-${p.id}`}>Name</label>
            <CommitInput id={`set-property-name-${p.id}`} style={{ fontWeight: 650 }} maxLength={80} value={p.name} onCommit={(v) => update(p.id, (pp) => void (pp.name = v))} />
          </div>
          <PropSelect
            label="Valuation"
            value={p.valuationAccountId ?? ''}
            options={store.accounts.filter((a) => a.type === 'real_estate').map((a) => [a.id, a.name])}
            onChange={(v) => update(p.id, (pp) => void (pp.valuationAccountId = v || undefined))}
          />
          <PropSelect
            label="Mortgage"
            value={p.mortgageAccountId ?? ''}
            options={store.accounts.filter((a) => a.type === 'loan').map((a) => [a.id, a.name])}
            onChange={(v) => update(p.id, (pp) => void (pp.mortgageAccountId = v || undefined))}
          />
          <PropSelect
            label="Income category"
            value={p.incomeCategoryId ?? ''}
            options={store.categories.filter((c) => store.categoryGroups.find((g) => g.id === c.groupId)?.kind === 'income').map((c) => [c.id, c.name])}
            onChange={(v) => update(p.id, (pp) => void (pp.incomeCategoryId = v || undefined))}
          />
          <PropSelect
            label="Expense group"
            value={p.expenseGroupId ?? ''}
            options={store.categoryGroups.filter((g) => g.kind === 'expense').map((g) => [g.id, g.name])}
            onChange={(v) => update(p.id, (pp) => void (pp.expenseGroupId = v || undefined))}
          />
          <button
            className="iconbtn"
            title="Remove property"
            aria-label={`Remove property ${p.name}`}
            onClick={() => {
              if (!window.confirm(`Remove the property "${p.name}"? Its accounts and categories are kept.`)) return
              mutate((d) => {
                d.properties = d.properties.filter((x) => x.id !== p.id)
              })
            }}
          >
            <Trash2 />
          </button>
        </div>
      ))}
    </div>
  )
}

function PropSelect({ label, value, options, onChange }: { label: string; value: string; options: [string, string][]; onChange: (v: string) => void }) {
  // Shown once per property, so the id is made for each one.
  const id = useId()
  return (
    <div className="field mt0" style={{ minWidth: 150, flex: '1 1 150px' }}>
      <label htmlFor={id}>{label}</label>
      <select id={id} className="control" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">None</option>
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </div>
  )
}

function PeopleCard({ flash }: { flash: Flash }) {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [relationship, setRelationship] = useState('Spouse')

  const owns = (pid: string) => ({
    accounts: store.accounts.filter((a) => (a.profileId ?? DEFAULT_PROFILE_ID) === pid).length,
    properties: store.properties.filter((p) => p.profileId === pid).length,
    goals: (store.plans ?? []).filter((p) => p.profileId === pid).length,
  })

  const addPerson = () => {
    const n = name.trim()
    if (!n) return
    mutate((d) => {
      const id = newId('prof')
      const color = PROFILE_COLORS[d.profiles.length % PROFILE_COLORS.length]
      d.profiles.push({ id, name: n, color, relationship })
      if (d.households[0]) d.households[0].profileIds.push(id)
      else d.households.push({ id: newId('hh'), name: 'Household', profileIds: d.profiles.map((p) => p.id) })
    })
    setName('')
    setAdding(false)
  }

  const del = (pid: string) => {
    const person = store.profiles.find((p) => p.id === pid)
    const heir = store.profiles.find((p) => p.id === heirOf(store, pid))
    if (!person || !heir || !canRemoveProfile(store, pid)) return
    const o = owns(pid)
    const moved = [o.accounts ? plural(o.accounts, 'account') : '', o.properties ? plural(o.properties, 'property', 'properties') : '', o.goals ? plural(o.goals, 'goal') : ''].filter(Boolean)
    const moving = moved.length ? ` Their ${moved.join(', ')} ${o.accounts + o.properties + o.goals === 1 ? 'moves' : 'move'} to ${heir.name}.` : ''
    if (!window.confirm(`Remove ${person.name}?${moving}`)) return
    mutate((d) => void removeProfile(d, pid))
    flash(`${person.name} was removed.`)
  }

  return (
    <div className="card">
      <div className="card-title">
        People &amp; household
        {!adding && (
          <button className="btn small" onClick={() => setAdding(true)}>
            <Plus /> Add person
          </button>
        )}
      </div>
      <p className="card-sub">
        Each account belongs to a person. Switch between one person and the combined household from the top of the sidebar; Net worth shows a per-person breakdown.
      </p>
      {adding && (
        <form
          className="subpanel row wrap"
          style={{ alignItems: 'flex-end', marginTop: 0, marginBottom: 10 }}
          onSubmit={(e) => {
            e.preventDefault()
            addPerson()
          }}
        >
          <div className="field mt0" style={{ flex: '1 1 180px' }}>
            <label htmlFor="new-person-name">Name</label>
            <input id="new-person-name" className="control" autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field mt0">
            <label htmlFor="new-person-rel">Relationship</label>
            <select id="new-person-rel" className="control" value={relationship} onChange={(e) => setRelationship(e.target.value)}>
              {RELATIONSHIPS.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </div>
          <button type="submit" className="btn primary" disabled={!name.trim()}>
            Add person
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setAdding(false)
              setName('')
            }}
          >
            Cancel
          </button>
        </form>
      )}
      {store.households[0] && (
        <div className="field mt0" style={{ maxWidth: 280, marginBottom: 6 }}>
          <label htmlFor="set-household-name">Household name</label>
          <CommitInput
            id="set-household-name"
            allowEmpty
            maxLength={60}
            value={store.households[0].name}
            onCommit={(v) =>
              mutate((d) => {
                if (d.households[0]) d.households[0].name = v || 'Household'
              })
            }
          />
        </div>
      )}
      {store.profiles.map((p) => {
        const removable = canRemoveProfile(store, p.id)
        return (
          <div key={p.id} className="row wrap" style={{ borderTop: '1px solid var(--border-soft)', padding: '10px 0', gap: 10 }}>
            <Avatar name={p.name} color={p.color} size="md" />
            <input
              type="color"
              value={p.color}
              title="Colour"
              aria-label={`Colour for ${p.name}`}
              style={{ width: 26, height: 26, border: 'none', background: 'none', padding: 0, cursor: 'pointer' }}
              onChange={(e) =>
                mutate((d) => {
                  const pp = d.profiles.find((x) => x.id === p.id)
                  if (pp) pp.color = e.target.value
                })
              }
            />
            <CommitInput
              aria-label="Name"
              style={{ width: 180, fontWeight: 600, minWidth: 0, flex: '0 1 180px' }}
              maxLength={60}
              value={p.name}
              onCommit={(v) =>
                mutate((d) => {
                  const pp = d.profiles.find((x) => x.id === p.id)
                  if (pp) pp.name = v
                })
              }
            />
            <select
              className="control"
              aria-label={`Relationship of ${p.name}`}
              value={p.relationship ?? 'Other'}
              onChange={(e) =>
                mutate((d) => {
                  const pp = d.profiles.find((x) => x.id === p.id)
                  if (pp) pp.relationship = e.target.value
                })
              }
            >
              {RELATIONSHIPS.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
            <span className="small muted">{plural(owns(p.id).accounts, 'account')}</span>
            <div className="spacer" />
            {removable ? (
              <button className="iconbtn" title="Remove person" aria-label={`Remove ${p.name}`} onClick={() => del(p.id)}>
                <Trash2 />
              </button>
            ) : (
              store.profiles.length > 1 && <span className="small muted">Main person</span>
            )}
          </div>
        )
      })}
    </div>
  )
}

function LlmCard() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const cfg: LlmConfig = store.settings.llm ?? { provider: 'none' }
  const [test, setTest] = useState<{ busy: boolean; msg: string; ok: boolean }>({ busy: false, msg: '', ok: false })
  const [models, setModels] = useState<string[]>([])
  const [picking, setPicking] = useState(false)
  const [pickMsg, setPickMsg] = useState('')
  const [keyNote, setKeyNote] = useState('')
  const [showKey, setShowKey] = useState(false)

  // A request can outlive the settings it was started with. Results are applied only
  // if the provider, address and key are still the ones that were asked.
  const target = `${cfg.provider}|${cfg.baseUrl ?? ''}|${cfg.apiKey ?? ''}`
  const targetRef = useRef(target)
  targetRef.current = target

  const set = (patch: Partial<LlmConfig>) =>
    mutate((d) => {
      d.settings.llm = { ...(d.settings.llm ?? { provider: 'none' }), ...patch }
    })

  const changeProvider = (next: string) => {
    if (next === cfg.provider) return
    const previous = llmProvider(cfg.provider)
    // A key belongs to the provider that issued it. Carrying it over would send it to
    // a different company's servers on the next request.
    setKeyNote(cfg.apiKey ? `The saved key was removed because it belonged to ${previous?.label ?? 'the previous provider'}.` : '')
    mutate((d) => {
      d.settings.llm = { provider: next }
    })
    setModels([])
    setPickMsg('')
    setTest({ busy: false, msg: '', ok: false })
    setShowKey(false)
  }

  const autoPick = async () => {
    const started = target
    setPicking(true)
    setPickMsg('Fetching models…')
    const progress = (m: string) => {
      if (targetRef.current === started) setPickMsg(m)
    }
    try {
      const res = await autoPickModel({ ...cfg }, { verify: true, onProgress: progress })
      if (targetRef.current !== started) return
      setModels(res.models)
      if (!res.best) {
        setPickMsg('No chat models returned by this provider')
      } else if (res.verified) {
        set({ model: res.best })
        setPickMsg(
          res.jsonCapable
            ? `Selected ${res.best}, verified working with clean JSON, from ${res.models.length} models`
            : `Selected ${res.best} from ${res.models.length} models. It replies but not as strict JSON, so the Assistant works while statement categorization may fall back to the built-in engine.`,
        )
      } else {
        // Never save a model that failed to answer: doing so leaves every AI
        // feature returning 404 until the user notices and fixes it by hand.
        setPickMsg(
          `Checked ${res.tried} of ${res.models.length} models and none responded on your account, so your current model was kept. ` +
            'Your key may not have these models enabled, pick one manually from the list or try another provider.',
        )
      }
    } catch (e) {
      if (targetRef.current === started) setPickMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setPicking(false)
    }
  }

  const provider = llmProvider(cfg.provider)
  const resolved = resolveLlm(cfg)
  const groups = ['Frontier', 'Cloud & aggregators', 'NVIDIA', 'Local', 'Custom'] as const

  const runTest = async () => {
    const started = target
    setTest({ busy: true, msg: '', ok: false })
    try {
      const r = await testLlm({ ...cfg })
      if (targetRef.current === started) setTest({ busy: false, msg: r, ok: true })
    } catch (e) {
      if (targetRef.current === started) setTest({ busy: false, msg: e instanceof Error ? e.message : String(e), ok: false })
    } finally {
      setTest((t) => (t.busy ? { busy: false, msg: '', ok: false } : t))
    }
  }

  return (
    <div className="card">
      <div className="card-title">AI model (optional)</div>
      <p className="card-sub">
        Used by the Assistant, the fund overlap check, and to categorize the statement rows the built-in engine is unsure about, and only when you ask. Bring your
        own key. Pick a frontier model, an open-source host, NVIDIA NIM, or a fully local server (Ollama, LM Studio, and others) to stay offline. Keys are stored
        only on this device. Use Auto-pick best to fetch the provider's models and choose a fast, current one, so you never have to type a model name.
      </p>
      <div className="row wrap" style={{ gap: 16, alignItems: 'flex-end' }}>
        <div className="field mt0">
          <label htmlFor="llm-provider">Provider</label>
          <select id="llm-provider" className="control" value={cfg.provider} onChange={(e) => changeProvider(e.target.value)}>
            <option value="none">Off</option>
            {groups.map((g) => (
              <optgroup key={g} label={g}>
                {LLM_PROVIDERS.filter((p) => p.group === g).map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        {provider && (
          <>
            <div className="field mt0">
              <label htmlFor="llm-url">Base URL</label>
              <CommitInput
                id="llm-url"
                style={{ width: 240 }}
                allowEmpty
                spellCheck={false}
                value={cfg.baseUrl ?? provider.baseUrl}
                placeholder={provider.baseUrl || 'https://host/v1'}
                onCommit={(v) => set({ baseUrl: v && v !== provider.baseUrl ? v : undefined })}
              />
            </div>
            <div className="field mt0">
              <label htmlFor="llm-model">Model</label>
              <div className="row wrap" style={{ gap: 6 }}>
                <CommitInput
                  id="llm-model"
                  list="llm-model-list"
                  style={{ flex: '1 1 150px', minWidth: 0 }}
                  allowEmpty
                  spellCheck={false}
                  value={cfg.model ?? provider.defaultModel}
                  placeholder={provider.defaultModel || 'model name'}
                  onCommit={(v) => set({ model: v && v !== provider.defaultModel ? v : undefined })}
                />
                <button className="btn" style={{ whiteSpace: 'nowrap' }} onClick={() => void autoPick()} disabled={picking}>
                  {picking ? 'Finding…' : 'Auto-pick best'}
                </button>
              </div>
              <datalist id="llm-model-list">
                {models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
            {provider.group !== 'Local' && (
              <div className="field mt0">
                <label htmlFor="llm-key">API key {provider.needsKey ? '' : '(optional)'}</label>
                <div className="row wrap" style={{ gap: 6 }}>
                  {/* Keyed by provider: text typed for one provider and not yet saved must
                      never stay in the field, to be saved as the key of the next one. */}
                  <CommitInput
                    key={cfg.provider}
                    id="llm-key"
                    style={{ flex: '1 1 150px', minWidth: 0 }}
                    type={showKey ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    allowEmpty
                    value={cfg.apiKey ?? ''}
                    placeholder="Paste your key"
                    onCommit={(v) => {
                      setKeyNote('')
                      set({ apiKey: v || undefined })
                    }}
                  />
                  <button className="iconbtn" title={showKey ? 'Hide key' : 'Show key'} aria-label={showKey ? 'Hide key' : 'Show key'} onClick={() => setShowKey((s) => !s)}>
                    {showKey ? <EyeOff /> : <Eye />}
                  </button>
                  {cfg.apiKey && (
                    <button
                      className="btn"
                      title="Remove saved key"
                      onClick={() => {
                        set({ apiKey: undefined })
                        setShowKey(false)
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
            )}
            <div className="field mt0">
              <label>&nbsp;</label>
              <button className="btn" onClick={() => void runTest()} disabled={test.busy}>
                {test.busy ? 'Testing…' : 'Test'}
              </button>
            </div>
          </>
        )}
      </div>
      {keyNote && <p className="small orange" style={{ marginBottom: 0 }}>{keyNote}</p>}
      {provider && (
        <p className="small muted" style={{ marginBottom: 0 }}>
          {resolved ? `Calls ${resolved.baseUrl || provider.baseUrl} as ${resolved.api}.` : ''}
          {provider.keyUrl ? ` Get a key at ${provider.keyUrl}.` : ''}
          {cfg.apiKey ? ' A key is saved. Type over it to change it, or Clear to remove it.' : ''}
        </p>
      )}
      {pickMsg && <p className="small muted" style={{ marginBottom: 0 }}>{pickMsg}</p>}
      {test.msg && (
        <p className={`small ${test.ok ? 'green' : 'red'}`} style={{ marginBottom: 0 }}>
          {test.ok ? 'Connected: ' : 'Failed: '}
          {test.msg}
        </p>
      )}
    </div>
  )
}

/** Everything secret that is saved on this device, in one place, each removable. */
function SavedSecretsCard() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const [reveal, setReveal] = useState(false)
  const { llm, emailInbox, statementPasswords } = store.settings
  const passwords = statementPasswords ?? []
  const provider = llm ? llmProvider(llm.provider) : undefined
  const nothing = !llm?.apiKey && !emailInbox?.password && passwords.length === 0

  return (
    <div className="card">
      <div className="card-title">
        Saved keys and passwords
        {passwords.length > 0 && (
          <button className="btn small" onClick={() => setReveal((r) => !r)}>
            {reveal ? <EyeOff size={13} /> : <Eye size={13} />} {reveal ? 'Hide' : 'Show'} passwords
          </button>
        )}
      </div>
      <p className="card-sub">
        What this device remembers so you do not have to type it again. None of it is included in a normal backup, and none of it leaves the device except to the
        service it belongs to.
      </p>
      {nothing ? (
        <p className="small muted" style={{ margin: 0 }}>Nothing is saved.</p>
      ) : (
        <div className="watch-list">
          {llm?.apiKey && (
            <div className="watch-row">
              <span style={{ flex: 1, minWidth: 0 }}>
                <div className="txt" style={{ fontWeight: 600 }}>AI key</div>
                <div className="small muted txt">{provider?.label ?? llm.provider}</div>
              </span>
              <button
                className="btn small"
                onClick={() =>
                  mutate((d) => {
                    if (d.settings.llm) delete d.settings.llm.apiKey
                  })
                }
              >
                Remove
              </button>
            </div>
          )}
          {emailInbox?.password && (
            <div className="watch-row">
              <span style={{ flex: 1, minWidth: 0 }}>
                <div className="txt" style={{ fontWeight: 600 }}>Mailbox password</div>
                <div className="small muted txt">
                  {emailInbox.user} on {emailInbox.host}
                </div>
              </span>
              <button
                className="btn small"
                onClick={() =>
                  mutate((d) => {
                    if (d.settings.emailInbox) delete d.settings.emailInbox.password
                  })
                }
              >
                Remove
              </button>
            </div>
          )}
          {passwords.map((pw, i) => (
            <div key={`${i}-${pw.length}`} className="watch-row">
              <span style={{ flex: 1, minWidth: 0 }}>
                <div className="txt" style={{ fontWeight: 600 }}>Statement password {i + 1}</div>
                <div className="small muted txt" style={{ fontFamily: reveal ? 'Consolas, monospace' : undefined }}>
                  {reveal ? pw : `${'•'.repeat(Math.min(pw.length, 12))} (${plural(pw.length, 'character')})`}
                </div>
              </span>
              <button
                className="btn small"
                onClick={() =>
                  mutate((d) => {
                    const kept = (d.settings.statementPasswords ?? []).filter((_, j) => j !== i)
                    if (kept.length > 0) d.settings.statementPasswords = kept
                    else delete d.settings.statementPasswords
                  })
                }
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      )}
      {passwords.length > 0 && (
        <p className="small muted" style={{ margin: '8px 0 0' }}>
          Statement passwords are tried in turn when a protected PDF is imported, so a bank's statements open without asking each month.
        </p>
      )}
    </div>
  )
}

function ImportRulesCard() {
  const store = useStore()
  const { mutate } = useStoreCtx()
  const catName = (id?: string) => (id ? (store.categories.find((c) => c.id === id)?.name ?? 'Uncategorized') : 'Rename only')
  const rules = store.importRules ?? []

  return (
    <div className="card">
      <div className="card-title">
        Import rules
        {rules.length > 0 && (
          <button
            className="btn small"
            onClick={() => {
              if (window.confirm(`Clear all ${plural(rules.length, 'import rule')}? Transactions already imported are not changed.`))
                mutate((d) => {
                  d.importRules = []
                })
            }}
          >
            Clear all
          </button>
        )}
      </div>
      <p className="card-sub">
        Learned automatically when you import a statement and confirm the categories, so the next import is smarter. {plural(rules.length, 'rule')}.
      </p>
      {rules.length === 0 ? (
        <p className="small muted" style={{ margin: 0 }}>No rules yet. Import a statement to build them.</p>
      ) : (
        <div style={{ maxHeight: 260, overflowY: 'auto' }}>
          {rules.map((r) => (
            <div key={r.id} className="row" style={{ borderTop: '1px solid var(--border-soft)', padding: '7px 0', gap: 10 }}>
              <span className="small" style={{ fontFamily: 'Consolas, monospace', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.match}</span>
              {r.merchant && <span className="small" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.merchant}</span>}
              <span className="badge">{catName(r.categoryId)}</span>
              <button
                className="iconbtn"
                aria-label={`Delete the rule for ${r.match}`}
                onClick={() =>
                  mutate((d) => {
                    d.importRules = d.importRules.filter((x) => x.id !== r.id)
                  })
                }
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Update checking. This is the only request the app makes to a server the user did not
 * configure, so it is off by default and always says where it is going. The check on
 * launch runs from the app frame; this card shows the same result and lets it be re-run.
 */
function UpdatesCard({ flash }: { flash: Flash }) {
  const store = useStore()
  const { mutate, storageKind } = useStoreCtx()
  const repo = store.settings.updateRepo ?? DEFAULT_UPDATE_REPO

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const last = useSyncExternalStore(subscribeUpdateCheck, getLastUpdateCheck)
  // A result for another repository says nothing about the one entered now.
  const result = last && last.repo === normalizeRepo(repo) ? last : null

  const run = async () => {
    if (!isValidRepo(repo)) {
      setError('Enter the repository as "owner/repo" first.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await checkForUpdate(repo, __APP_VERSION__)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const latest = result?.latest
  const asset = latest ? assetForPlatform(latest.assets, storageKind) : undefined
  const skipped = !!latest && store.settings.skippedVersion === latest.version

  return (
    <div className="card">
      <div className="card-title">
        <span className="row" style={{ gap: 8 }}>
          <PackageIcon size={15} /> Updates
        </span>
        <span className="small muted">
          You are running {APP_NAME} {__APP_VERSION__}
        </span>
      </div>
      <p className="card-sub">
        New versions are published as releases on GitHub. Checking asks github.com for the latest release number and nothing else; none of your financial data is
        sent. Your data stays where it is when you install an update.
      </p>

      <div className="row wrap" style={{ alignItems: 'flex-end' }}>
        <div className="field mt0" style={{ flex: '1 1 220px' }}>
          <label htmlFor="update-repo">Release repository</label>
          <CommitInput
            id="update-repo"
            placeholder="owner/repo"
            spellCheck={false}
            allowEmpty
            value={repo}
            onCommit={(v) => {
              const next = normalizeRepo(v)
              if (next && !isValidRepo(next)) {
                setError('That does not look like a GitHub repository. Use "owner/repo" or paste its address.')
                return
              }
              setError(null)
              mutate((d) => {
                d.settings.updateRepo = next && next !== DEFAULT_UPDATE_REPO ? next : undefined
              })
            }}
          />
        </div>
        <button className="btn" onClick={() => void run()} disabled={busy || !isValidRepo(repo)}>
          {busy ? (
            <>
              <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> Checking
            </>
          ) : (
            <>
              <RefreshCw size={14} /> Check now
            </>
          )}
        </button>
      </div>

      <label className="row small" style={{ gap: 8, marginTop: 10, cursor: 'pointer' }}>
        <input
          type="checkbox"
          className="cb"
          checked={!!store.settings.autoCheckUpdates}
          onChange={(e) =>
            mutate((d) => {
              d.settings.autoCheckUpdates = e.target.checked || undefined
            })
          }
        />
        <span>Check for a new release when {APP_NAME} starts</span>
      </label>

      {error && (
        <div className="small red" style={{ marginTop: 8 }}>
          {error}
        </div>
      )}

      {result && !result.updateAvailable && (
        <div className="small muted" style={{ marginTop: 10 }}>
          You are up to date. The latest published release is {latest?.tag ?? 'unknown'} (checked {fmtDateTime(result.checkedAt)}).
        </div>
      )}

      {result && result.updateAvailable && latest && (
        <div className="update-box">
          <div className="row between wrap">
            <b>{latest.name} is available</b>
            <span className="small muted">you have {result.current}</span>
          </div>
          {latest.notes && <pre className="update-notes">{latest.notes.slice(0, 1200)}</pre>}
          <div className="row wrap" style={{ gap: 8, marginTop: 10 }}>
            {asset && (
              <a className="btn primary" href={asset.url} target="_blank" rel="noreferrer">
                <Download size={14} /> Download {asset.name} ({fmtBytes(asset.size)})
              </a>
            )}
            <a className={asset ? 'btn' : 'btn primary'} href={latest.url} target="_blank" rel="noreferrer">
              {asset ? 'Release notes' : 'Open the release page'}
            </a>
            {skipped ? (
              <button
                className="btn small"
                onClick={() =>
                  mutate((d) => {
                    d.settings.skippedVersion = undefined
                  })
                }
              >
                Remind me about this version
              </button>
            ) : (
              <button
                className="btn small"
                onClick={() => {
                  mutate((d) => {
                    d.settings.skippedVersion = latest.version
                  })
                  flash(`You will not be reminded about ${latest.tag}.`)
                }}
              >
                Skip this version
              </button>
            )}
          </div>
          <p className="small muted" style={{ marginTop: 8 }}>
            Install it over your current version. Your accounts, transactions and settings are kept.
          </p>
        </div>
      )}
    </div>
  )
}
