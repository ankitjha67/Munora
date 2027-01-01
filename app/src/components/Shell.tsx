import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { NavLink, Outlet, useLocation, useParams } from 'react-router-dom'
import {
  ReceiptText,
  ArrowUpDown,
  ChartPie,
  TrendingUp,
  Landmark,
  HandCoins,
  Users,
  CircleDashed,
  Home,
  Settings as SettingsIcon,
  ChevronLeft,
  ChevronRight,
  LineChart,
  FileUp,
  ListChecks,
  Target,
  Sun,
  Moon,
  Menu,
  MoreHorizontal,
  MessageSquareText,
  ChartCandlestick,
  TriangleAlert,
  X,
} from 'lucide-react'
import { APP_NAME, DEFAULT_UPDATE_REPO } from '../lib/constants'
import { useStore, useStoreCtx } from '../lib/store'
import { useScopedStore } from '../lib/profiles'
import { currenciesWithoutRate, needsReviewCount, uncategorizedCount } from '../lib/selectors'
import { useRange } from '../lib/range'
import { useToday } from '../lib/hooks'
import { PRESETS, rangeLabel, monthKey, monthStartISO, monthEndISO } from '../lib/dates'
import type { PresetId } from '../lib/dates'
import { fmtTime } from '../lib/format'
import { checkOnLaunch, getLastUpdateCheck, normalizeRepo, subscribeUpdateCheck } from '../lib/updates'
import { ProfileSwitcher } from './ProfileSwitcher'
import { ErrorBoundary, PageError } from './ErrorBoundary'

export function Logo({ size = 26 }: { size?: number }) {
  // The logo is on screen more than once (side bar, top bar), so its gradient needs an id of its own each time.
  const gradient = useId()
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" style={{ flexShrink: 0, borderRadius: size * 0.28 }} aria-hidden="true">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#4338CA" />
          <stop offset="0.55" stopColor="#4F46E5" />
          <stop offset="1" stopColor="#6366F1" />
        </linearGradient>
      </defs>
      <rect x="16" y="16" width="480" height="480" rx="122" fill={`url(#${gradient})`} />
      <rect x="140" y="300" width="58" height="104" rx="18" fill="#FFFFFF" opacity="0.55" />
      <rect x="227" y="252" width="58" height="152" rx="18" fill="#FFFFFF" opacity="0.75" />
      <rect x="314" y="196" width="58" height="208" rx="18" fill="#FFFFFF" />
      <path d="M150 268 L 250 214 L 343 156" fill="none" stroke="#FFFFFF" strokeWidth="28" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M300 150 L 356 148 L 352 206" fill="none" stroke="#FFFFFF" strokeWidth="28" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

const PAGE_TITLES: Record<string, { title: string; range: boolean }> = {
  '/transactions': { title: 'Transactions', range: true },
  '/cashflow': { title: 'Cash flow', range: true },
  '/spending': { title: 'Spending', range: true },
  '/networth': { title: 'Net worth', range: true },
  '/accounts': { title: 'Accounts', range: false },
  '/household': { title: 'Household', range: false },
  '/loans': { title: 'Loans', range: false },
  '/investments': { title: 'Investments', range: false },
  '/funds': { title: 'Mutual funds', range: false },
  '/setup': { title: 'Quick setup', range: false },
  '/import': { title: 'Import statement', range: false },
  '/planning': { title: 'Planning', range: false },
  '/assistant': { title: 'Assistant', range: false },
  '/settings': { title: 'Settings', range: false },
}

function RangeControl() {
  const { range, preset, canNext, setPreset, setCustom, shift } = useRange()
  const thisMonth = monthKey(useToday())
  const startMonth = monthKey(range.start)
  const endMonth = monthKey(range.end)
  return (
    <>
      <div className="range-stepper">
        <button onClick={() => shift(-1)} aria-label="Previous period">
          <ChevronLeft size={15} />
        </button>
        <span className="range-label">{rangeLabel(range)}</span>
        <button onClick={() => shift(1)} disabled={!canNext} aria-label="Next period" title={canNext ? undefined : 'This is the latest period'}>
          <ChevronRight size={15} />
        </button>
      </div>
      <select className="control" value={preset} onChange={(e) => setPreset(e.target.value as PresetId)}>
        {PRESETS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      {preset === 'custom' && (
        <>
          {/* Picking a start after the end (or the reverse) moves the other bound with it, so the range can never be inside out. */}
          <input
            type="month"
            className="control"
            aria-label="From month"
            value={startMonth}
            max={thisMonth}
            onChange={(e) => {
              const m = e.target.value
              if (m) setCustom({ start: monthStartISO(m), end: m > endMonth ? monthEndISO(m) : range.end })
            }}
          />
          <input
            type="month"
            className="control"
            aria-label="To month"
            value={endMonth}
            max={thisMonth}
            onChange={(e) => {
              const m = e.target.value
              if (m) setCustom({ start: m < startMonth ? monthStartISO(m) : range.start, end: monthEndISO(m) })
            }}
          />
        </>
      )}
    </>
  )
}

function ThemeToggle() {
  // Re-renders with the store, which applies the theme to the document before it does.
  const { mutate } = useStoreCtx()
  const isDark = document.documentElement.dataset.theme === 'dark'
  return (
    <button
      className="iconbtn"
      title={isDark ? 'Switch to light' : 'Switch to dark'}
      aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      onClick={() => mutate((d) => { d.settings.theme = isDark ? 'light' : 'dark' })}
      style={{ border: '1px solid var(--border)', borderRadius: 9, width: 34, height: 34 }}
    >
      {isDark ? <Sun size={16} /> : <Moon size={16} />}
    </button>
  )
}

/** Things the person should know about wherever they are in the app. */
function Notices() {
  const store = useStore()
  const { saveError, recovered, flush, mutate, refreshFx } = useStoreCtx()
  const [hideRecovered, setHideRecovered] = useState(false)
  const [hideUpdate, setHideUpdate] = useState(false)
  const [hideUnprotected, setHideUnprotected] = useState(false)

  // The desktop app encrypts keys and passwords with the operating system's secure
  // storage. If that is unavailable they are written as plain text: say so.
  const [unprotected, setUnprotected] = useState(false)
  useEffect(() => {
    let alive = true
    window.munora
      ?.secretsProtected?.()
      .then((ok) => {
        if (alive) setUnprotected(!ok)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  const { llm, emailInbox, statementPasswords } = store.settings
  const hasSecrets = !!(llm?.apiKey || emailInbox?.password || statementPasswords?.length)

  // The opt-in update check runs once per launch from here, not only when Settings is open.
  const repo = store.settings.updateRepo ?? DEFAULT_UPDATE_REPO
  const auto = !!store.settings.autoCheckUpdates
  useEffect(() => {
    if (auto) void checkOnLaunch(repo, __APP_VERSION__)
  }, [auto, repo])
  const check = useSyncExternalStore(subscribeUpdateCheck, getLastUpdateCheck)
  // A result for another repository (the setting was changed since) says nothing about this one.
  const latest = check?.updateAvailable && check.repo === normalizeRepo(repo) ? check.latest : undefined
  const showUpdate = auto && !!latest && store.settings.skippedVersion !== latest.version && !hideUpdate

  // A currency with no exchange rate is counted one for one in every total. Rates are
  // fetched by themselves the moment one is needed, so wait a little before saying so:
  // the usual case is that they arrive first.
  const unrated = currenciesWithoutRate(store)
  const unratedKey = unrated.join(',')
  const [ratesWaited, setRatesWaited] = useState('')
  const [ratesBusy, setRatesBusy] = useState(false)
  const [ratesNote, setRatesNote] = useState<'' | 'failed' | 'unlisted'>('')
  const [hideRates, setHideRates] = useState('')
  useEffect(() => {
    if (!unratedKey) return
    const timer = window.setTimeout(() => setRatesWaited(unratedKey), 2500)
    return () => window.clearTimeout(timer)
  }, [unratedKey])
  const showRates = unrated.length > 0 && ratesWaited === unratedKey && hideRates !== unratedKey
  const loadRates = async () => {
    setRatesBusy(true)
    setRatesNote('')
    const ok = await refreshFx()
    setRatesBusy(false)
    // Still shown after a successful load: the rate service does not list the currency.
    setRatesNote(ok ? 'unlisted' : 'failed')
  }

  return (
    <>
      {saveError && (
        <div className="notice error" role="alert">
          <TriangleAlert size={16} />
          <span>
            <b>Your latest changes are not saved yet.</b> Writing to this device failed ({saveError}). The app keeps trying; keep it open until this message goes away.
          </span>
          <button className="btn small" onClick={() => void flush()}>
            Save now
          </button>
        </div>
      )}
      {showRates && (
        <div className="notice warn" role="status">
          <TriangleAlert size={16} />
          <span>
            <b>No exchange rate for {unrated.join(', ')} yet.</b>{' '}
            {ratesNote === 'failed'
              ? 'The rates could not be loaded. Check the connection and try again.'
              : ratesNote === 'unlisted'
                ? `The rate service has no rate for ${unrated.length === 1 ? 'it' : 'them'}, so amounts in ${unrated.length === 1 ? 'it' : 'them'} stay counted one for one in your totals.`
                : `Amounts in ${unrated.length === 1 ? 'it' : 'them'} are counted one for one in your totals until the rates are loaded.`}
          </span>
          <button className="btn small" disabled={ratesBusy} onClick={() => void loadRates()}>
            {ratesBusy ? 'Loading' : 'Load rates'}
          </button>
          <button className="iconbtn" aria-label="Dismiss" onClick={() => setHideRates(unratedKey)}>
            <X size={15} />
          </button>
        </div>
      )}
      {recovered && !hideRecovered && (
        <div className="notice warn" role="status">
          <TriangleAlert size={16} />
          <span>
            <b>Opened from the backup copy.</b> The main data file was damaged, so the copy from the save before it was loaded. Check that your most recent entries are here.
          </span>
          <button className="iconbtn" aria-label="Dismiss" onClick={() => setHideRecovered(true)}>
            <X size={15} />
          </button>
        </div>
      )}
      {unprotected && hasSecrets && !hideUnprotected && (
        <div className="notice warn" role="status">
          <TriangleAlert size={16} />
          <span>
            <b>Saved keys and passwords are not encrypted on this PC.</b> The system's secure storage is unavailable, so they sit in the data file as plain text. Anyone who can read your files can read them.
          </span>
          <NavLink className="btn small" to="/settings">
            Review in Settings
          </NavLink>
          <button className="iconbtn" aria-label="Dismiss" onClick={() => setHideUnprotected(true)}>
            <X size={15} />
          </button>
        </div>
      )}
      {showUpdate && latest && (
        <div className="notice" role="status">
          <span>
            <b>{latest.name} is available.</b> You have {__APP_VERSION__}.
          </span>
          <NavLink className="btn small" to="/settings">
            See what is new
          </NavLink>
          <button className="btn small" onClick={() => mutate((d) => { d.settings.skippedVersion = latest.version })}>
            Skip this version
          </button>
          <button className="iconbtn" aria-label="Dismiss" onClick={() => setHideUpdate(true)}>
            <X size={15} />
          </button>
        </div>
      )}
    </>
  )
}

export default function Shell() {
  const store = useStore()
  const scoped = useScopedStore()
  const { lastSavedAt, saveError, storageKind } = useStoreCtx()
  const { pathname, search } = useLocation()
  const params = useParams()
  const onUncategorized = pathname === '/transactions' && search.includes('filter=uncategorized')

  const [drawer, setDrawer] = useState(false)
  const closeDrawer = () => setDrawer(false)

  // A new page starts at its top, not wherever the previous one was scrolled to.
  const contentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    contentRef.current?.scrollTo(0, 0)
  }, [pathname])

  // Counts follow the person selected in the sidebar, like the lists they lead to.
  const review = needsReviewCount(scoped)
  const uncat = uncategorizedCount(scoped)

  let page = PAGE_TITLES[pathname]
  if (!page && pathname.startsWith('/property/')) {
    const prop = store.properties.find((p) => p.id === params.id)
    page = { title: prop?.name ?? 'Property', range: true }
  }
  page ??= { title: APP_NAME, range: false }

  const statusBits = [storageKind === 'browser' ? 'Browser storage (dev)' : storageKind === 'capacitor' ? 'On-device' : 'Local data file']
  if (saveError) statusBits.push('not saved')
  else if (lastSavedAt) statusBits.push(`saved ${fmtTime(lastSavedAt)}`)

  const navClass = (isActive: boolean) => `navitem${isActive ? ' active' : ''}`

  return (
    <div className="app">
      {drawer && <div className="drawer-scrim" onClick={closeDrawer} />}
      <aside className={`sidebar${drawer ? ' open' : ''}`} onClick={(e) => (e.target as HTMLElement).closest('a') && closeDrawer()}>
        <div className="sidebar-brand">
          <Logo />
          {store.settings.appName || APP_NAME}
        </div>

        <ProfileSwitcher />

        <NavLink to="/assistant" className={({ isActive }) => navClass(isActive)}>
          <MessageSquareText /> Assistant
        </NavLink>
        <NavLink to="/transactions" className={({ isActive }) => navClass(isActive && !onUncategorized)}>
          <ReceiptText /> Transactions {review > 0 && <span className="nav-badge">{review}</span>}
        </NavLink>
        <NavLink to="/cashflow" className={({ isActive }) => navClass(isActive)}>
          <ArrowUpDown /> Cash flow
        </NavLink>
        <NavLink to="/spending" className={({ isActive }) => navClass(isActive)}>
          <ChartPie /> Spending
        </NavLink>
        <NavLink to="/networth" className={({ isActive }) => navClass(isActive)}>
          <TrendingUp /> Net worth
        </NavLink>

        <div className="nav-section">Accounts</div>
        <NavLink to="/accounts" className={({ isActive }) => navClass(isActive)}>
          <Landmark /> Accounts
        </NavLink>
        <NavLink to="/loans" className={({ isActive }) => navClass(isActive)}>
          <HandCoins /> Loans
        </NavLink>
        <NavLink to="/household" className={({ isActive }) => navClass(isActive)}>
          <Users /> Household
        </NavLink>
        <NavLink to="/transactions?filter=uncategorized" className={() => navClass(onUncategorized)}>
          <CircleDashed /> Uncategorized {uncat > 0 && <span className="nav-badge">{uncat}</span>}
        </NavLink>

        <div className="nav-section">Investing</div>
        <NavLink to="/investments" className={({ isActive }) => navClass(isActive)}>
          <ChartCandlestick /> Investments
        </NavLink>
        <NavLink to="/funds" className={({ isActive }) => navClass(isActive)}>
          <LineChart /> Mutual funds
        </NavLink>
        <NavLink to="/planning" className={({ isActive }) => navClass(isActive)}>
          <Target /> Planning
        </NavLink>

        <div className="nav-section">Data</div>
        <NavLink to="/setup" className={({ isActive }) => navClass(isActive)}>
          <ListChecks /> Quick setup
        </NavLink>
        <NavLink to="/import" className={({ isActive }) => navClass(isActive)}>
          <FileUp /> Import statement
        </NavLink>

        {store.properties.length > 0 && (
          <>
            <div className="nav-section">Properties</div>
            {store.properties.map((p) => (
              <NavLink key={p.id} to={`/property/${p.id}`} className={({ isActive }) => navClass(isActive)}>
                <Home /> {p.name}
              </NavLink>
            ))}
          </>
        )}

        <div className="sidebar-bottom">
          <NavLink to="/settings" className={({ isActive }) => navClass(isActive)}>
            <SettingsIcon /> Settings
          </NavLink>
        </div>
      </aside>

      <div className="main">
        <div className="mobile-topbar">
          <button className="iconbtn" onClick={() => setDrawer(true)} aria-label="Menu">
            <Menu size={20} />
          </button>
          <Logo size={24} />
          <span className="mtb-title">{store.settings.appName || APP_NAME}</span>
          <div className="spacer" />
          <ThemeToggle />
        </div>
        <div className="header">
          <div>
            <h1>{page.title}</h1>
            <div className="status">{statusBits.join(' · ')}</div>
          </div>
          <div className="header-controls">
            {page.range && <RangeControl />}
            <span className="desktop-only">
              <ThemeToggle />
            </span>
          </div>
        </div>
        <div className="content" ref={contentRef}>
          <div className="content-inner">
            <Notices />
            {/* Keyed by page so an error on one page clears when another is opened. */}
            <ErrorBoundary key={pathname} fallback={(error, retry) => <PageError error={error} retry={retry} />}>
              <Outlet />
            </ErrorBoundary>
          </div>
        </div>
      </div>

      <nav className="bottombar">
        <NavLink to="/transactions" className={({ isActive }) => (isActive && !onUncategorized ? 'active' : '')}>
          <ReceiptText /> Transactions
        </NavLink>
        <NavLink to="/cashflow" className={({ isActive }) => (isActive ? 'active' : '')}>
          <ArrowUpDown /> Cash flow
        </NavLink>
        <NavLink to="/spending" className={({ isActive }) => (isActive ? 'active' : '')}>
          <ChartPie /> Spending
        </NavLink>
        <NavLink to="/networth" className={({ isActive }) => (isActive ? 'active' : '')}>
          <TrendingUp /> Net worth
        </NavLink>
        <button onClick={() => setDrawer(true)}>
          <MoreHorizontal /> More
        </button>
      </nav>
    </div>
  )
}
