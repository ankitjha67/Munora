// An in-memory stand-in for the Capacitor Filesystem plugin, for the tests of the
// phone's storage adapter. scripts/run-tests.mjs points '@capacitor/filesystem' here,
// because the real plugin needs a device.
//
// It behaves the way the plugin's Android library (ionfilesystem-android 1.0.0, read
// from its class files on 2026-12-31) behaves where the adapter depends on it:
//   - reading, deleting, copying, renaming or asking about a file that is not there
//     fails with the code OS-PLUG-FILE-0008;
//   - a write empties the file and then fills it;
//   - copy replaces a destination that exists;
//   - rename deletes the destination first and only then moves the source, so being
//     stopped in between leaves no file under the destination's name.
// A test can make any step fail, or stop the app at that step and start it again.

export const Directory = { Data: 'DATA' } as const
export const Encoding = { UTF8: 'utf8' } as const

/** A point at which a test can step in. "writeFile:half" and "rename:gap" are inside one call. */
export type Step = 'readFile' | 'writeFile' | 'writeFile:half' | 'deleteFile' | 'copy' | 'rename' | 'rename:gap' | 'stat' | 'readdir'
/** What happens at a step: a failure the caller sees, or the app being killed there. */
export type Verdict = 'fail' | 'die' | undefined

/** The files in the app's data folder, by name. */
export const disk = new Map<string, string>()
/** Every call made, oldest first, such as "rename munora-data.json.tmp". */
export const calls: string[] = []

let rule: ((step: Step, path: string) => Verdict) | null = null
let dead = false

/** Empty folder, no rules, app running. */
export function reset() {
  disk.clear()
  calls.length = 0
  rule = null
  dead = false
}

/** Decide what happens at each step from here on. */
export function onStep(fn: ((step: Step, path: string) => Verdict) | null) {
  rule = fn
}

/** The app is started again after being killed: the files are as they were left. */
export function restart() {
  dead = false
  rule = null
}

const missing = (path: string) => Object.assign(new Error(`File does not exist: ${path}`), { code: 'OS-PLUG-FILE-0008' })

function reach(step: Step, path: string) {
  if (dead) throw new Error('the app is not running')
  const verdict = rule?.(step, path)
  if (verdict === 'die') {
    dead = true
    throw new Error(`the app was killed at ${step} ${path}`)
  }
  if (verdict === 'fail') throw Object.assign(new Error(`${step} failed`), { code: 'OS-PLUG-FILE-0013' })
}

function begin(step: Step, path: string) {
  // Recorded even when the step then fails: the call was made.
  if (!dead) calls.push(`${step} ${path}`)
  reach(step, path)
}

const info = (name: string) => ({ name, type: 'file' as const, size: disk.get(name)?.length ?? 0, ctime: 0, mtime: 0, uri: `file:///data/${name}` })

export const Filesystem = {
  async readFile({ path }: { path: string }) {
    begin('readFile', path)
    const data = disk.get(path)
    if (data === undefined) throw missing(path)
    return { data }
  },
  async writeFile({ path, data }: { path: string; data: string }) {
    begin('writeFile', path)
    disk.set(path, data.slice(0, Math.floor(data.length / 2)))
    reach('writeFile:half', path)
    disk.set(path, data)
    return { uri: info(path).uri }
  },
  async deleteFile({ path }: { path: string }) {
    begin('deleteFile', path)
    if (!disk.delete(path)) throw missing(path)
  },
  async copy({ from, to }: { from: string; to: string }) {
    begin('copy', from)
    const data = disk.get(from)
    if (data === undefined) throw missing(from)
    disk.set(to, data)
    return { uri: info(to).uri }
  },
  async rename({ from, to }: { from: string; to: string }) {
    begin('rename', from)
    const data = disk.get(from)
    if (data === undefined) throw missing(from)
    disk.delete(to)
    reach('rename:gap', from)
    disk.set(to, data)
    disk.delete(from)
  },
  async stat({ path }: { path: string }) {
    begin('stat', path)
    if (!disk.has(path)) throw missing(path)
    return info(path)
  },
  async readdir({ path }: { path: string }) {
    begin('readdir', path)
    if (path !== '') throw missing(path)
    return { files: [...disk.keys()].map(info) }
  },
}
