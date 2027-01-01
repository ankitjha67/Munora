// Writing a file the user asked for (a backup, an export). Each platform has its own
// honest way to do it, and each reports whether a file really was written.

export type SaveOutcome =
  /** Written. `where` is a place a person can find it. */
  | { status: 'saved'; where: string }
  /** The person closed the save dialog. */
  | { status: 'canceled' }
  /** Handed to the browser's downloader; where it lands is the browser's choice. */
  | { status: 'started' }
  | { status: 'failed'; error: string }

function isCapacitorNative(): boolean {
  const c = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
  return !!(c && typeof c.isNativePlatform === 'function' && c.isNativePlatform())
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** "backup.json" to "backup-142530.json", using the local time of day. */
export function timestamped(name: string, now: Date = new Date()): string {
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join('')
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? `${name}-${stamp}` : `${name.slice(0, dot)}-${stamp}${name.slice(dot)}`
}

/** Save `text` as a file named `name`. Never claims success without a written file. */
export async function saveTextFile(name: string, text: string, mime = 'application/json'): Promise<SaveOutcome> {
  // Android: a link with a download attribute does nothing inside the app's web view,
  // so write the file to the shared Documents folder where the Files app shows it.
  if (isCapacitorNative()) {
    try {
      const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem')
      const write = async (fileName: string) => {
        const path = `Munora/${fileName}`
        await Filesystem.writeFile({ path, data: text, directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true })
        return path
      }
      try {
        return { status: 'saved', where: `Documents/${await write(name)}` }
      } catch {
        // A file of this name left by an earlier install belongs to that install and
        // cannot be replaced. A second name is always free.
        return { status: 'saved', where: `Documents/${await write(timestamped(name))}` }
      }
    } catch (err) {
      return { status: 'failed', error: reason(err) }
    }
  }

  // Desktop: a real Save dialog, so the result is known.
  const bridge = window.munora
  if (bridge?.saveTextFile) {
    try {
      const res = await bridge.saveTextFile({ name, text })
      if (res.ok && res.path) return { status: 'saved', where: res.path }
      if (res.canceled) return { status: 'canceled' }
      return { status: 'failed', error: res.error ?? 'The file could not be written.' }
    } catch (err) {
      return { status: 'failed', error: reason(err) }
    }
  }

  // Browser preview.
  try {
    const url = URL.createObjectURL(new Blob([text], { type: mime }))
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    // Revoking straight away can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
    return { status: 'started' }
  } catch (err) {
    return { status: 'failed', error: reason(err) }
  }
}
