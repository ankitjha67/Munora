// Zero-dependency test runner. Bundles tests/*.test.ts with the esbuild that ships
// with Vite and runs them on Node's built-in test runner, once per time zone so the
// date math is exercised east and west of UTC.
//
//   npm test                 run everything
//   npm test -- holdings     only files whose name contains "holdings"
//   TEST_TZ=UTC npm test     a single time zone

import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testsDir = path.join(root, 'tests')
// One folder per run, so two runs at the same time cannot delete each other's bundles.
const outDir = path.join(root, 'node_modules', '.cache', 'munora-tests', String(process.pid))
const only = process.argv.slice(2)

const files = readdirSync(testsDir).filter((f) => f.endsWith('.test.ts') && (only.length === 0 || only.some((o) => f.includes(o))))
if (files.length === 0) {
  console.error('No test files matched.')
  process.exit(1)
}

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// Vite-only import suffixes (`?url`) have no meaning in Node; hand back the path.
const viteAssets = {
  name: 'vite-asset-stub',
  setup(b) {
    b.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: 'vite-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'vite-asset' }, (args) => ({ contents: `export default ${JSON.stringify(args.path)}`, loader: 'js' }))
  },
}

// The plugin that reads and writes files on a phone needs a device. Tests get an
// in-memory stand-in that behaves the way the plugin's Android library does.
const deviceFiles = {
  name: 'device-files-stub',
  setup(b) {
    b.onResolve({ filter: /^@capacitor\/filesystem$/ }, () => ({ path: path.join(testsDir, 'fakes', 'capacitor-filesystem.ts') }))
  },
}

await build({
  entryPoints: files.map((f) => path.join(testsDir, f)),
  outdir: outDir,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  jsx: 'automatic',
  outExtension: { '.js': '.mjs' },
  sourcemap: 'inline',
  logLevel: 'error',
  plugins: [viteAssets, deviceFiles],
  define: { __APP_VERSION__: '"0.0.0-test"', 'import.meta.env.DEV': 'false' },
})

const outputs = files.map((f) => path.join(outDir, f.replace(/\.ts$/, '.mjs')))
const zones = (process.env.TEST_TZ ?? 'UTC,Asia/Kolkata,America/Los_Angeles').split(',').map((z) => z.trim()).filter(Boolean)

let failed = false
for (const tz of zones) {
  console.log(`\n=== time zone: ${tz} ===`)
  const res = spawnSync(process.execPath, ['--enable-source-maps', '--test', ...outputs], { stdio: 'inherit', env: { ...process.env, TZ: tz } })
  if (res.status !== 0) failed = true
}
rmSync(outDir, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
