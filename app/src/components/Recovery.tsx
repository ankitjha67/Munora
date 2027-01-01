import { useRef, useState } from 'react'
import { FolderOpen, RotateCw, Upload, FilePlus2 } from 'lucide-react'
import { APP_NAME } from '../lib/constants'
import { useStoreCtx } from '../lib/store'
import { readBackup } from '../lib/backup'

/**
 * Shown when stored data exists but cannot be opened. The welcome screen must never
 * appear in this situation: starting from it would save an empty store over the file.
 * Nothing is written until the person chooses one of the options here.
 */
export default function Recovery() {
  const { unreadable, storageKind, reload, startFresh, replaceStore, openDataFolder } = useStoreCtx()
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  if (!unreadable) return null

  const where = storageKind === 'electron' ? 'data folder' : storageKind === 'capacitor' ? "app's storage" : "browser's storage"
  const explain =
    unreadable.reason === 'newer'
      ? `This data was saved by a newer version of ${APP_NAME} than the one you are running. Opening it here could drop what the newer version added, so it has been left untouched. Install the latest version and start the app again.`
      : unreadable.reason === 'corrupt'
        ? 'The data file is damaged and the automatic backup copy could not be read either. Nothing has been changed or deleted.'
        : 'The data file could not be read. This can be temporary, for example when another program has the file open. Nothing has been changed or deleted.'

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setNote('')
    try {
      await fn()
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const restore = (f: File) =>
    run(async () => {
      const { store: next } = readBackup(await f.text())
      // Keep the unreadable file under another name before anything is written.
      await startFresh()
      replaceStore(next)
    })

  return (
    <div className="onboard">
      <div className="card onboard-card recovery-card">
        <h1>Your data could not be opened</h1>
        <p>{explain}</p>
        {unreadable.detail && <div className="recovery-detail">{unreadable.detail}</div>}

        <div className="recovery-actions">
          <button className="btn primary" disabled={busy} onClick={() => run(reload)}>
            <RotateCw /> Try again
          </button>
          {storageKind === 'electron' && (
            <button className="btn" onClick={openDataFolder}>
              <FolderOpen /> Open data folder
            </button>
          )}
          <button className="btn" disabled={busy} onClick={() => fileRef.current?.click()}>
            <Upload /> Restore from a backup file
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) void restore(f)
            }}
          />
          <button
            className="btn"
            disabled={busy}
            onClick={() => {
              if (window.confirm(`Start over with an empty ${APP_NAME}? The unreadable data is kept under another name in the ${where}, so it can still be recovered later.`)) void run(startFresh)
            }}
          >
            <FilePlus2 /> Start fresh
          </button>
        </div>
        {note && <p className="small red" style={{ marginTop: 12, marginBottom: 0 }}>{note}</p>}
        <p className="small muted" style={{ marginTop: 14, marginBottom: 0 }}>
          Restoring or starting fresh keeps the unreadable data under another name in the {where}; it is never deleted.
        </p>
      </div>
    </div>
  )
}
