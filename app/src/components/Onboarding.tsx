import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { LayoutDashboard, FilePlus2 } from 'lucide-react'
import { APP_NAME, APP_TAGLINE, CURRENCIES } from '../lib/constants'
import { useStoreCtx } from '../lib/store'
import { REGIONS } from '../lib/terms'
import type { Region } from '../lib/terms'
import { REGION_CURRENCY, addStarterCategories, guessLocale } from '../lib/starter'
import { Logo } from './Shell'

const WHERE: Record<'electron' | 'capacitor' | 'browser', string> = {
  electron: 'a local file on this PC',
  capacitor: 'this phone',
  browser: 'this browser',
}

export default function Onboarding() {
  const { initDemo, initEmpty, storageKind } = useStoreCtx()
  const guess = useMemo(() => guessLocale(typeof navigator === 'undefined' ? undefined : navigator.language), [])
  const [region, setRegion] = useState<Region>(guess.region)
  const [currency, setCurrency] = useState(guess.currency)

  const navigate = useNavigate()

  // An empty app opens on the page where a position is entered, not on an empty list.
  const startEmpty = () => {
    navigate('/setup', { replace: true })
    initEmpty((s) => {
      s.settings.region = region
      s.settings.currencyCode = currency
      addStarterCategories(s)
    })
  }

  // The route may be left over from a store that was just erased (Settings).
  const startDemo = () => {
    navigate('/', { replace: true })
    initDemo()
  }

  return (
    <div className="onboard">
      <div className="card onboard-card">
        <div style={{ display: 'flex', justifyContent: 'center' }}>
          <Logo size={44} />
        </div>
        <h1>Welcome to {APP_NAME}</h1>
        <p>
          {APP_TAGLINE}. All data stays in {WHERE[storageKind]}, no accounts, no cloud.
        </p>

        <div className="field-row onboard-fields">
          <div className="field">
            <label htmlFor="onboard-region">Where you manage money</label>
            <select
              id="onboard-region"
              className="control"
              value={region}
              onChange={(e) => {
                const next = e.target.value as Region
                setRegion(next)
                // Follow the region with its usual currency unless a different one was already picked.
                if (currency === REGION_CURRENCY[region]) setCurrency(REGION_CURRENCY[next])
              }}
            >
              {REGIONS.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="onboard-currency">Main currency</label>
            <select id="onboard-currency" className="control" value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="onboard-choices">
          <button className="btn primary" style={{ justifyContent: 'center', padding: '11px' }} onClick={startEmpty}>
            <FilePlus2 /> Start with my own data
          </button>
          <button className="btn" style={{ justifyContent: 'center', padding: '11px' }} onClick={startDemo}>
            <LayoutDashboard /> Explore with demo data
          </button>
        </div>
        <p className="small muted" style={{ marginTop: 18, marginBottom: 0 }}>
          Starting with your own data sets up everyday categories in {currency}. The demo is a sample US household in dollars. Either can be erased or replaced anytime in Settings, and both choices above can be changed later.
        </p>
      </div>
    </div>
  )
}
