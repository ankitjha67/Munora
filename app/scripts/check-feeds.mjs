// One real request to every keyless data feed the app relies on, through the app's own
// fetchers and parsers (scripts/feed-checks.ts).
//
//   npm run check:feeds                    every feed, under Node
//   npm run check:feeds -- yahoo           only checks whose name contains "yahoo"
//   npm run check:feeds:desktop            every feed, inside the real desktop app
//   npm run check:feeds:desktop -- amfi    the same, filtered
//
// Under Node the desktop app's two transports are rebuilt (scripts/check-feeds.entry.ts),
// so a feed that stops allowing cross-origin reading is caught without starting the
// app. The desktop run needs the built app (the npm script builds it) and proves the
// real page, policy, bridge and proxy.

import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'node_modules', '.cache', 'munora-feeds', String(process.pid))

const args = process.argv.slice(2)
const desktop = args.includes('--desktop')
const filters = args.filter((a) => a !== '--desktop')

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// No dev server in either run: requests go out as they do in the packaged apps.
const define = { __APP_VERSION__: '"0.0.0-check"', 'import.meta.env.DEV': 'false' }

let res
if (desktop) {
  const outFile = path.join(outDir, 'check-feeds.desktop.js')
  await build({
    entryPoints: [path.join(root, 'scripts', 'check-feeds.desktop.entry.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    logLevel: 'error',
    define,
  })
  // Asked of Node, the electron package answers with the path of its executable.
  const electron = createRequire(import.meta.url)('electron')
  res = spawnSync(electron, [path.join(root, 'scripts', 'check-feeds-electron.cjs'), outFile, ...filters], { stdio: 'inherit', cwd: root })
} else {
  const outFile = path.join(outDir, 'check-feeds.mjs')
  await build({
    entryPoints: [path.join(root, 'scripts', 'check-feeds.entry.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: 'inline',
    logLevel: 'error',
    define,
  })
  res = spawnSync(process.execPath, ['--enable-source-maps', outFile, ...filters], { stdio: 'inherit' })
}

rmSync(outDir, { recursive: true, force: true })
if (res.error) console.error(`Could not start the check: ${res.error.message}`)
process.exit(res.status ?? 1)
