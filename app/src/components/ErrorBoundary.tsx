import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { RotateCw, Download } from 'lucide-react'
import { useStoreCtx } from '../lib/store'
import { buildBackup, backupFileName } from '../lib/backup'
import { saveTextFile } from '../lib/files'

interface BoundaryProps {
  children: ReactNode
  /** Rendered in place of the children after an error. `retry` re-renders them. */
  fallback: (error: Error, retry: () => void) => ReactNode
}

/**
 * Stops a rendering error in one part of the screen from blanking all of it. React
 * unmounts the whole tree on an uncaught render error, which in this app would leave
 * an empty window and no way to reach Settings or a backup.
 */
export class ErrorBoundary extends Component<BoundaryProps, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Render error', error, info.componentStack)
  }

  render() {
    const { error } = this.state
    if (error) return this.props.fallback(error, () => this.setState({ error: null }))
    return this.props.children
  }
}

/** Offer a copy of the data as it is in memory, so nothing depends on the broken screen. */
function BackupButton() {
  const { store } = useStoreCtx()
  if (!store) return null
  return (
    <button
      className="btn"
      onClick={() => {
        const file = buildBackup(store, { appVersion: __APP_VERSION__ })
        void saveTextFile(backupFileName(false), JSON.stringify(file, null, 2))
      }}
    >
      <Download /> Download my data
    </button>
  )
}

/** Fallback for one page inside the app shell: the sidebar stays usable. */
export function PageError({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <div className="card">
      <div className="card-title">This page ran into a problem</div>
      <p className="card-sub">
        Your data has not been changed by this. Try the page again, or open another one from the menu. If it keeps happening, download a copy of your data and
        report the message below from Settings, About.
      </p>
      <div className="recovery-detail">{error.message || String(error)}</div>
      <div className="row wrap" style={{ gap: 10, marginTop: 14 }}>
        <button className="btn primary" onClick={retry}>
          <RotateCw /> Try again
        </button>
        <BackupButton />
      </div>
    </div>
  )
}

/** Last resort, when the shell itself cannot render. */
export function AppError({ error }: { error: Error }) {
  const { flush } = useStoreCtx()
  return (
    <div className="onboard">
      <div className="card onboard-card recovery-card">
        <h1>Something went wrong</h1>
        <p>The app could not draw this screen. Your data on this device has not been changed by this.</p>
        <div className="recovery-detail">{error.message || String(error)}</div>
        <div className="recovery-actions">
          <button className="btn primary" onClick={() => void flush().finally(() => window.location.reload())}>
            <RotateCw /> Reload
          </button>
          <BackupButton />
        </div>
      </div>
    </div>
  )
}
