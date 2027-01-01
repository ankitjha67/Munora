import { HashRouter, Navigate, Route, Routes } from 'react-router-dom'
import { StoreProvider, useStoreCtx } from './lib/store'
import { RangeProvider } from './lib/range'
import { ProfileProvider } from './lib/profiles'
import { PricesProvider } from './lib/prices'
import Shell from './components/Shell'
import Onboarding from './components/Onboarding'
import Recovery from './components/Recovery'
import { AppError, ErrorBoundary } from './components/ErrorBoundary'
import TransactionsPage from './pages/Transactions'
import CashFlowPage from './pages/CashFlow'
import SpendingPage from './pages/Spending'
import NetWorthPage from './pages/NetWorth'
import AccountsPage from './pages/Accounts'
import HouseholdPage from './pages/Household'
import LoansPage from './pages/Loans'
import PropertyPage from './pages/Property'
import SettingsPage from './pages/Settings'
import MutualFundsPage from './pages/MutualFunds'
import InvestmentsPage from './pages/Investments'
import ImportPage from './pages/Import'
import PlanningPage from './pages/Fire'
import AssistantPage from './pages/Assistant'
import SetupPage from './pages/Setup'

/**
 * Where the app opens. While nothing has been entered yet that is Quick setup, the page
 * where a position is typed in, not an empty list. Decided here from the data, because
 * a redirect asked for by the welcome screen loses to this route's own: the store
 * arrives in one render and the new address in the next.
 */
function Home() {
  const { store } = useStoreCtx()
  const empty = !!store && store.accounts.length === 0 && store.transactions.length === 0
  return <Navigate to={empty ? '/setup' : '/transactions'} replace />
}

function Gate() {
  const { store, loading, unreadable } = useStoreCtx()
  if (loading) return <div className="loading-screen">Loading your data…</div>
  // Data that exists but cannot be read is not a first run: never offer to start over it silently.
  if (unreadable) return <Recovery />
  if (!store) return <Onboarding />
  return (
    <ProfileProvider>
      <RangeProvider>
        <PricesProvider>
          <Routes>
            <Route element={<Shell />}>
              <Route path="/" element={<Home />} />
              <Route path="/transactions" element={<TransactionsPage />} />
              <Route path="/cashflow" element={<CashFlowPage />} />
              <Route path="/spending" element={<SpendingPage />} />
              <Route path="/networth" element={<NetWorthPage />} />
              <Route path="/accounts" element={<AccountsPage />} />
              <Route path="/household" element={<HouseholdPage />} />
              <Route path="/loans" element={<LoansPage />} />
              <Route path="/investments" element={<InvestmentsPage />} />
              <Route path="/funds" element={<MutualFundsPage />} />
              <Route path="/overlap" element={<Navigate to="/funds" replace />} />
              <Route path="/planning" element={<PlanningPage />} />
              <Route path="/assistant" element={<AssistantPage />} />
              <Route path="/setup" element={<SetupPage />} />
              <Route path="/import" element={<ImportPage />} />
              <Route path="/property/:id" element={<PropertyPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={<Home />} />
            </Route>
          </Routes>
        </PricesProvider>
      </RangeProvider>
    </ProfileProvider>
  )
}

export default function App() {
  return (
    <StoreProvider>
      <ErrorBoundary fallback={(error) => <AppError error={error} />}>
        <HashRouter>
          <Gate />
        </HashRouter>
      </ErrorBoundary>
    </StoreProvider>
  )
}
