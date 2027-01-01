// Checks whether a newer release exists, using the GitHub Releases API for a public
// repository (keyless). This is the ONLY part of the app that contacts a server the
// user did not configure themselves, so it never runs unless asked: either the user
// presses "Check now" or they turn on the automatic check.

export interface ReleaseInfo {
  version: string
  /** Tag as published, e.g. "v0.2.0". */
  tag: string
  name: string
  notes: string
  url: string
  publishedAt: string
  /** Installers and packages attached to the release. */
  assets: { name: string; url: string; size: number }[]
}

export interface UpdateCheck {
  /** The repository that was asked, as "owner/repo". */
  repo: string
  current: string
  latest?: ReleaseInfo
  /** True when `latest` is newer than `current`. */
  updateAvailable: boolean
  checkedAt: number
}

/**
 * "owner/repo", from whatever was pasted: a full GitHub URL, a clone URL ending in
 * ".git", or a link to a page inside the repository.
 */
export function normalizeRepo(input: string): string {
  const path = input
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/[?#].*$/, '')
    .replace(/^\/+|\/+$/g, '')
  // A deeper link (…/releases/latest) still names the repository in its first two parts.
  const [owner, repo] = path.split('/')
  if (!owner || !repo) return path
  return `${owner}/${repo.replace(/\.git$/i, '')}`
}

export function isValidRepo(input: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(normalizeRepo(input))
}

/** Split "v1.2.3-beta.1+build" into its numbers and its pre-release identifiers. */
function parseVersion(v: string): { core: number[]; pre: string[] } {
  const clean = v.trim().replace(/^v/i, '').replace(/\+.*$/, '')
  const dash = clean.indexOf('-')
  const core = (dash < 0 ? clean : clean.slice(0, dash)).split('.').slice(0, 3).map((n) => Number.parseInt(n, 10) || 0)
  const pre = dash < 0 ? [] : clean.slice(dash + 1).split('.').filter(Boolean)
  return { core, pre }
}

/**
 * Positive when a is newer than b, 0 when equal, negative when older. Follows semantic
 * versioning: 1.2.0-beta.1 comes before 1.2.0, so someone on a beta is offered the
 * finished release.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  for (let i = 0; i < 3; i++) {
    const d = (pa.core[i] ?? 0) - (pb.core[i] ?? 0)
    if (d !== 0) return d
  }
  if (pa.pre.length === 0 || pb.pre.length === 0) return pb.pre.length - pa.pre.length
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d
    } else if (nx !== ny) return nx ? -1 : 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

interface GhRelease {
  tag_name?: string
  name?: string
  body?: string
  html_url?: string
  published_at?: string
  draft?: boolean
  prerelease?: boolean
  assets?: { name?: string; browser_download_url?: string; size?: number }[]
}

/**
 * Fetch the newest published release for a repo. Throws with a readable message when
 * the repo is wrong or has no releases yet, which is the common case while setting up.
 */
export async function fetchLatestRelease(repo: string): Promise<ReleaseInfo> {
  const slug = normalizeRepo(repo)
  if (!isValidRepo(slug)) throw new Error('Enter the repository as "owner/repo".')

  let res: Response
  try {
    res = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new Error('Could not reach GitHub. Check your connection and try again.')
  }
  if (res.status === 404) throw new Error(`No published release found for ${slug}. Publish a release (not a draft) and try again.`)
  if (res.status === 403) throw new Error('GitHub rate-limited this check. Try again in a few minutes.')
  if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status}.`)

  const r = (await res.json()) as GhRelease
  const tag = r.tag_name ?? ''
  if (!tag) throw new Error('That release has no tag, so its version cannot be read.')

  return {
    version: tag.replace(/^v/i, ''),
    tag,
    name: r.name || tag,
    notes: (r.body ?? '').trim(),
    url: r.html_url ?? `https://github.com/${slug}/releases`,
    publishedAt: r.published_at ?? '',
    assets: (r.assets ?? [])
      .filter((a) => a.name && a.browser_download_url)
      .map((a) => ({ name: a.name as string, url: a.browser_download_url as string, size: a.size ?? 0 })),
  }
}

export async function checkForUpdate(repo: string, currentVersion: string): Promise<UpdateCheck> {
  const latest = await fetchLatestRelease(repo)
  const result: UpdateCheck = {
    repo: normalizeRepo(repo),
    current: currentVersion,
    latest,
    updateAvailable: compareVersions(latest.version, currentVersion) > 0,
    checkedAt: Date.now(),
  }
  publish(result)
  return result
}

// The most recent check of this session, shared so the notice in the app frame and the
// Updates card in Settings show the same answer from a single request.
let lastCheck: UpdateCheck | null = null
const listeners = new Set<() => void>()
function publish(result: UpdateCheck) {
  lastCheck = result
  for (const fn of listeners) fn()
}
export const getLastUpdateCheck = () => lastCheck
export function subscribeUpdateCheck(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

let launchChecked = false
/** The opt-in check at launch: at most once per run of the app, and never throws. */
export async function checkOnLaunch(repo: string, currentVersion: string): Promise<void> {
  if (launchChecked || !isValidRepo(repo)) return
  launchChecked = true
  try {
    await checkForUpdate(repo, currentVersion)
  } catch {
    /* a failed background check is not worth interrupting anyone for */
  }
}

/**
 * The installer for the platform the app is running on, or undefined when the release
 * has none. Deliberately no fallback to "whatever is first": handing a Windows user a
 * macOS archive is worse than sending them to the release page to choose.
 */
export function assetForPlatform(assets: ReleaseInfo['assets'], platform: 'electron' | 'capacitor' | 'browser', userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent) {
  if (platform === 'browser') return undefined
  const want = platform === 'capacitor' ? /\.apk$/i : /\.(exe|msi)$/i
  const arm = /arm64|aarch64/i.test(userAgent)
  // A release can carry several files of the right type (per processor, debug builds,
  // portable editions). Rank them rather than taking whichever is listed first.
  const score = (name: string) => {
    let n = 0
    if (/setup|install/i.test(name)) n += 2
    if (/debug|unsigned|portable/i.test(name)) n -= 4
    const forArm = /arm64|aarch64/i.test(name)
    if (forArm !== arm) n -= forArm ? 3 : platform === 'capacitor' ? 0 : 1
    return n
  }
  return assets
    .filter((a) => want.test(a.name))
    .sort((a, b) => score(b.name) - score(a.name))[0]
}

export const fmtBytes = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`)
