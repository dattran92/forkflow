import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { loadConfig } from '../src/lib/config.js'

const ENV_KEYS = [
  'UPSTREAM_REMOTE',
  'FORKFLOW_UPSTREAM_REMOTE',
  'UPSTREAM_ORIGIN',
  'ORIGIN_REMOTE',
  'RELEASE_BASE',
  'SOURCE_BRANCHES',
]

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k]
})

/** A throwaway git repo with the given remotes and optional config file. */
function makeRepo({ remotes = {}, config = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'forkflow-test-'))
  execFileSync('git', ['init', '-q', dir])
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0' }))
  for (const [name, url] of Object.entries(remotes)) {
    execFileSync('git', ['remote', 'add', name, url], { cwd: dir })
  }
  if (config) writeFileSync(join(dir, '.forkflowrc.json'), JSON.stringify(config))
  return dir
}

test('detects upstream repo and fork owner from remotes', async () => {
  const dir = makeRepo({
    remotes: {
      origin: 'git@github.com:me/app.git',
      upstream: 'git@github.com:acme/app.git',
    },
  })
  const cfg = await loadConfig(dir)
  assert.equal(cfg.release.upstreamRepo, 'acme/app')
  assert.equal(cfg.release.forkUser, 'me')
  assert.equal(cfg.release.isFork, true)
  rmSync(dir, { recursive: true, force: true })
})

test('origin === upstream is not a fork, even across URL schemes', async () => {
  const dir = makeRepo({
    remotes: {
      origin: 'git@github.com:acme/app.git',
      upstream: 'https://github.com/acme/app.git',
    },
  })
  const cfg = await loadConfig(dir)
  assert.equal(cfg.release.isFork, false)
  rmSync(dir, { recursive: true, force: true })
})

test('falls back to origin when there is no upstream remote', async () => {
  const dir = makeRepo({ remotes: { origin: 'git@github.com:acme/app.git' } })
  const cfg = await loadConfig(dir)
  assert.equal(cfg.release.upstreamRepo, 'acme/app')
  rmSync(dir, { recursive: true, force: true })
})

test('upstreamRepo is null when nothing is detectable', async () => {
  const dir = makeRepo()
  const cfg = await loadConfig(dir)
  assert.equal(cfg.release.upstreamRepo, null)
  rmSync(dir, { recursive: true, force: true })
})

test('precedence: flag > FORKFLOW_ env > bare env > file > default', async () => {
  const dir = makeRepo({ config: { release: { releaseBase: 'from-file' } } })

  assert.equal((await loadConfig(dir)).release.releaseBase, 'from-file')

  process.env.RELEASE_BASE = 'from-env'
  assert.equal((await loadConfig(dir)).release.releaseBase, 'from-env')

  process.env.FORKFLOW_RELEASE_BASE = 'from-prefixed'
  assert.equal((await loadConfig(dir)).release.releaseBase, 'from-prefixed')

  const withFlag = await loadConfig(dir, { releaseBase: 'from-flag' })
  assert.equal(withFlag.release.releaseBase, 'from-flag')

  delete process.env.FORKFLOW_RELEASE_BASE
  rmSync(dir, { recursive: true, force: true })
})

test('UPSTREAM_ORIGIN and ORIGIN_REMOTE both set the push remote', async () => {
  const dir = makeRepo()

  process.env.UPSTREAM_ORIGIN = 'fork'
  assert.equal((await loadConfig(dir)).release.originRemote, 'fork')
  delete process.env.UPSTREAM_ORIGIN

  process.env.ORIGIN_REMOTE = 'mine'
  assert.equal((await loadConfig(dir)).release.originRemote, 'mine')

  rmSync(dir, { recursive: true, force: true })
})

test("sourceBranches: '*' means any, blank does not disable the guard", async () => {
  const dir = makeRepo()

  assert.deepEqual((await loadConfig(dir)).release.sourceBranches, ['dev', 'prestaging'])
  assert.deepEqual((await loadConfig(dir, { sourceBranches: '*' })).release.sourceBranches, [])
  assert.deepEqual((await loadConfig(dir, { sourceBranches: 'any' })).release.sourceBranches, [])

  // A blank value falls back to the default rather than clearing the list.
  assert.deepEqual((await loadConfig(dir, { sourceBranches: '' })).release.sourceBranches, [
    'dev',
    'prestaging',
  ])

  process.env.SOURCE_BRANCHES = ''
  assert.deepEqual((await loadConfig(dir)).release.sourceBranches, ['dev', 'prestaging'])

  rmSync(dir, { recursive: true, force: true })
})

test('a malformed config file is ignored, not fatal', async () => {
  const dir = makeRepo()
  writeFileSync(join(dir, '.forkflowrc.json'), '{not json')
  const cfg = await loadConfig(dir)
  assert.equal(cfg.release.releaseBase, 'staging')
  rmSync(dir, { recursive: true, force: true })
})
