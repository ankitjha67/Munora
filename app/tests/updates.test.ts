import test from 'node:test'
import assert from 'node:assert/strict'
import './setup'
import { assetForPlatform, compareVersions, isValidRepo, normalizeRepo } from '../src/lib/updates'

test('versions compare by semantic versioning, pre-releases before the release', () => {
  assert.ok(compareVersions('0.2.0', '0.1.9') > 0)
  assert.ok(compareVersions('v1.0.0', '0.9.9') > 0)
  assert.equal(compareVersions('1.2.3', 'v1.2.3'), 0)
  assert.equal(compareVersions('1.2.3+build.5', '1.2.3'), 0)
  assert.ok(compareVersions('0.2.0', '0.2.0-beta.1') > 0, 'someone on a beta is offered the release')
  assert.ok(compareVersions('0.2.0-beta.1', '0.2.0') < 0)
  assert.ok(compareVersions('0.2.0-beta.2', '0.2.0-beta.1') > 0)
  assert.ok(compareVersions('0.2.0-beta.10', '0.2.0-beta.9') > 0, 'numeric parts compare as numbers')
  assert.ok(compareVersions('0.2.0-rc.1', '0.2.0-beta.9') > 0)
  assert.ok(compareVersions('0.2.0-beta', '0.2.0-beta.1') < 0)
  assert.ok(compareVersions('0.10.0', '0.9.0') > 0)
})

test('the repository is recognised however it was pasted', () => {
  for (const input of [
    'ankitjha67/Munora',
    ' https://github.com/ankitjha67/Munora ',
    'https://github.com/ankitjha67/Munora/',
    'https://github.com/ankitjha67/Munora.git',
    'https://github.com/ankitjha67/Munora.git/',
    'github.com/ankitjha67/Munora/releases/latest',
    'https://www.github.com/ankitjha67/Munora?tab=readme#top',
    'git@github.com:ankitjha67/Munora.git',
  ]) {
    assert.equal(normalizeRepo(input), 'ankitjha67/Munora', input)
    assert.equal(isValidRepo(input), true, input)
  }
  assert.equal(isValidRepo('just-a-name'), false)
  assert.equal(isValidRepo(''), false)
  assert.equal(isValidRepo('owner/repo with space'), false)
})

test('the installer offered matches the platform, not whichever file is listed first', () => {
  const assets = [
    { name: 'Munora-0.2.0-arm64-Setup.exe', url: 'a', size: 1 },
    { name: 'Munora-portable-0.2.0.exe', url: 'b', size: 1 },
    { name: 'Munora-Setup-0.2.0.exe', url: 'c', size: 1 },
    { name: 'Munora-Setup-0.2.0.exe.blockmap', url: 'd', size: 1 },
    { name: 'munora-0.2.0-debug.apk', url: 'e', size: 1 },
    { name: 'munora-0.2.0.apk', url: 'f', size: 1 },
    { name: 'latest.yml', url: 'g', size: 1 },
  ]
  const x64 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
  assert.equal(assetForPlatform(assets, 'electron', x64)?.url, 'c')
  assert.equal(assetForPlatform(assets, 'electron', 'Mozilla/5.0 (Windows NT 10.0; ARM64)')?.url, 'a')
  assert.equal(assetForPlatform(assets, 'capacitor', 'Android')?.url, 'f')
  assert.equal(assetForPlatform(assets, 'browser', x64), undefined)
  assert.equal(assetForPlatform([{ name: 'notes.txt', url: 'x', size: 1 }], 'electron', x64), undefined)
})
