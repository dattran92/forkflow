// Config resolution.
//
// Precedence, highest wins:
//   1. CLI flags            --release-base staging
//   2. Environment vars     UPSTREAM_REMOTE=fork
//   3. Config file          forkflow.config.js / .forkflowrc.json / package.json#forkflow
//   4. Git auto-detection   upstream repo + fork owner read from the git remotes
//   5. Built-in defaults
//
// Nothing here is required: in a repo with `origin` and `upstream` remotes and
// a `staging` branch, `npx forkflow release patch` works with zero config.

import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { parseRepoUrl, remoteUrl } from './git.js'
import { toBoolean, toList, toNumber } from './args.js'
import { warn } from './log.js'

const CONFIG_FILES = [
  'forkflow.config.js',
  'forkflow.config.mjs',
  'forkflow.config.cjs',
  'forkflow.config.json',
  '.forkflowrc.json',
  '.forkflowrc',
]

export const DEFAULTS = {
  release: {
    // Remote names. `upstreamRemote` is the canonical repo PRs target;
    // `originRemote` is where your branch is pushed (a fork, or the same repo
    // when you have write access and don't fork).
    upstreamRemote: 'upstream',
    originRemote: 'origin',
    // Derived from the remotes above unless set explicitly.
    upstreamRepo: null, // "owner/repo"
    forkUser: null, // GitHub owner of originRemote
    // Branch the release PR targets.
    releaseBase: 'staging',
    // Branches a release may be started from. Empty array = allow any branch.
    sourceBranches: ['dev', 'prestaging'],
    // Optional label appended to the release PR title: `v1.5.6 (label)`.
    releaseVersion: null,
    tagPrefix: 'v',
    bumpMessage: 'chore: bump version to v%s',
    stateFile: '.release-state.json',
    // CI polling.
    ciPollIntervalMs: 30_000,
    ciMaxAttempts: 20, // 10 minutes
    // Manual-merge polling.
    mergePollIntervalMs: 30_000,
    mergeMaxAttempts: 120, // 60 minutes
    // Post-merge steps.
    tag: true,
    githubRelease: true,
  },

  checkDeps: {
    minAgeDays: 15,
    // { [name]: version } — skip the age rule for this exact version only.
    exceptions: {},
    // Package names to skip entirely.
    ignore: [],
    concurrency: 8,
  },

  snapshot: {
    snapshotDir: '__snapshots__/storybook',
    port: 6006,
    // Command used to boot Storybook when nothing is listening on `port`.
    startCommand: null, // default: node_modules/.bin/storybook dev --port <port> --ci --no-open
    concurrency: 3,
    viewport: { width: 1280, height: 800 },
    // Canvas background behind stitched stories and size-mismatch padding.
    bgColor: { r: 17, g: 17, b: 17, a: 255 },
    storyGap: 4,
    padding: 24,
    ignoreTitles: [],
    // Optional CSS custom property to wait for before screenshotting. Proves
    // the stylesheet is live in Storybook dev mode, where Vite injects CSS via
    // JS after `networkidle` has already fired. Null = skip the check.
    readyCssVar: null,
    // Playwright route globs whose responses are fetched once, cached, and
    // replayed. Use for remote assets (icons, fonts) that would otherwise
    // flake a snapshot when the host has a bad second.
    cacheRoutes: [],
    settleMs: null, // default: 400 in CI, 150 locally
    threshold: 0.1,
  },
}

/** Load the first config file found in `root`, or {} when there is none. */
async function loadConfigFile(root) {
  for (const name of CONFIG_FILES) {
    const path = resolve(root, name)
    if (!existsSync(path)) continue
    try {
      if (name.endsWith('.js') || name.endsWith('.mjs') || name.endsWith('.cjs')) {
        const mod = await import(pathToFileURL(path).href)
        return mod.default ?? mod
      }
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (err) {
      warn(`Ignoring ${name} — ${err.message}`)
      return {}
    }
  }

  const pkgPath = resolve(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (pkg.forkflow) return pkg.forkflow
    } catch {
      // A malformed package.json is the caller's problem, not ours.
    }
  }

  return {}
}

/**
 * Read an env var under both its bare name and a FORKFLOW_-prefixed alias.
 * Bare names (UPSTREAM_REMOTE) are convenient; prefixed names avoid clashing
 * with unrelated CI variables. Prefixed wins when both are set.
 */
function env(name) {
  return process.env[`FORKFLOW_${name}`] ?? process.env[name]
}

/** First value that is neither undefined nor null. */
function pick(...values) {
  for (const v of values) if (v !== undefined && v !== null) return v
  return undefined
}

/** `['*']` / `['any']` is the explicit opt-out from the branch allowlist. */
function anyBranch(list) {
  if (list.length === 1 && (list[0] === '*' || list[0] === 'any')) return []
  return list
}

export async function loadConfig(root, flags = {}) {
  const file = await loadConfigFile(root)
  const f = { release: {}, checkDeps: {}, snapshot: {}, ...file }
  const d = DEFAULTS

  const release = {
    upstreamRemote: pick(
      flags.upstreamRemote,
      env('UPSTREAM_REMOTE'),
      f.release.upstreamRemote,
      d.release.upstreamRemote
    ),
    // `UPSTREAM_ORIGIN` is the documented name; `ORIGIN_REMOTE` reads better
    // and is accepted as an alias so either spelling works.
    originRemote: pick(
      flags.originRemote,
      env('UPSTREAM_ORIGIN'),
      env('ORIGIN_REMOTE'),
      f.release.originRemote,
      d.release.originRemote
    ),
    upstreamRepo: pick(flags.upstreamRepo, env('UPSTREAM_REPO'), f.release.upstreamRepo),
    forkUser: pick(flags.forkUser, env('FORK_USER'), f.release.forkUser),
    releaseBase: pick(
      flags.releaseBase,
      env('RELEASE_BASE'),
      f.release.releaseBase,
      d.release.releaseBase
    ),
    // `*` means "any branch". An empty string deliberately does NOT clear the
    // list — a CI variable that happens to be blank must not silently disable
    // the branch guard, so opting out has to be explicit.
    sourceBranches: anyBranch(
      toList(
        pick(flags.sourceBranches, env('SOURCE_BRANCHES'), f.release.sourceBranches),
        d.release.sourceBranches
      )
    ),
    tagPrefix: pick(flags.tagPrefix, env('TAG_PREFIX'), f.release.tagPrefix, d.release.tagPrefix),
    bumpMessage: pick(
      flags.bumpMessage,
      env('BUMP_MESSAGE'),
      f.release.bumpMessage,
      d.release.bumpMessage
    ),
    // A per-release label (e.g. a sprint or marketing name) appended to the
    // release PR title: `v1.5.6 (label)`. Flag/env only — a value in the
    // config file would go stale after one release.
    // A bare `--release-version` with no value parses as `true` — ignore it.
    releaseVersion:
      [flags.releaseVersion, env('RELEASE_VERSION')].find(
        (v) => typeof v === 'string' && v.trim()
      ) ?? null,
    stateFile: pick(
      flags.stateFile,
      env('STATE_FILE'),
      f.release.stateFile,
      d.release.stateFile
    ),
    ciPollIntervalMs: toNumber(
      pick(flags.ciPollInterval, env('CI_POLL_INTERVAL_MS'), f.release.ciPollIntervalMs),
      d.release.ciPollIntervalMs
    ),
    ciMaxAttempts: toNumber(
      pick(flags.ciMaxAttempts, env('CI_MAX_ATTEMPTS'), f.release.ciMaxAttempts),
      d.release.ciMaxAttempts
    ),
    mergePollIntervalMs: toNumber(
      pick(
        flags.mergePollInterval,
        env('MERGE_POLL_INTERVAL_MS'),
        f.release.mergePollIntervalMs
      ),
      d.release.mergePollIntervalMs
    ),
    mergeMaxAttempts: toNumber(
      pick(flags.mergeMaxAttempts, env('MERGE_MAX_ATTEMPTS'), f.release.mergeMaxAttempts),
      d.release.mergeMaxAttempts
    ),
    tag: toBoolean(pick(flags.tag, env('TAG'), f.release.tag), d.release.tag),
    githubRelease: toBoolean(
      pick(flags.githubRelease, env('GITHUB_RELEASE'), f.release.githubRelease),
      d.release.githubRelease
    ),
  }

  // ── Auto-detect repo slug + fork owner from the git remotes ────────────────
  if (!release.upstreamRepo) {
    // Fall back to origin when there is no separate upstream remote: plenty of
    // teams work directly on the canonical repo with no fork in the picture.
    const url =
      remoteUrl(release.upstreamRemote, root) ?? remoteUrl(release.originRemote, root)
    release.upstreamRepo = parseRepoUrl(url)?.slug ?? null
  }

  if (!release.forkUser) {
    release.forkUser = parseRepoUrl(remoteUrl(release.originRemote, root))?.owner ?? null
  }

  // When origin and upstream point at the same repo there is no fork, so PR
  // heads must be plain branch names rather than `owner:branch`.
  const originSlug = parseRepoUrl(remoteUrl(release.originRemote, root))?.slug ?? null
  release.isFork = Boolean(originSlug && release.upstreamRepo && originSlug !== release.upstreamRepo)

  const checkDeps = {
    minAgeDays: toNumber(
      pick(flags.minAgeDays, env('MIN_AGE_DAYS'), f.checkDeps.minAgeDays),
      d.checkDeps.minAgeDays
    ),
    exceptions: pick(f.checkDeps.exceptions, d.checkDeps.exceptions),
    ignore: toList(pick(flags.ignore, env('IGNORE_DEPS'), f.checkDeps.ignore), d.checkDeps.ignore),
    concurrency: toNumber(
      pick(flags.concurrency, env('CHECK_DEPS_CONCURRENCY'), f.checkDeps.concurrency),
      d.checkDeps.concurrency
    ),
  }

  const snapshot = {
    snapshotDir: pick(
      flags.snapshotDir,
      env('SNAPSHOT_DIR'),
      f.snapshot.snapshotDir,
      d.snapshot.snapshotDir
    ),
    port: toNumber(pick(flags.port, env('STORYBOOK_PORT'), f.snapshot.port), d.snapshot.port),
    startCommand: pick(
      flags.startCommand,
      env('STORYBOOK_START_COMMAND'),
      f.snapshot.startCommand,
      d.snapshot.startCommand
    ),
    concurrency: toNumber(
      pick(flags.concurrency, env('SNAPSHOT_CONCURRENCY'), f.snapshot.concurrency),
      d.snapshot.concurrency
    ),
    viewport: { ...d.snapshot.viewport, ...(f.snapshot.viewport ?? {}) },
    bgColor: { ...d.snapshot.bgColor, ...(f.snapshot.bgColor ?? {}) },
    storyGap: toNumber(f.snapshot.storyGap, d.snapshot.storyGap),
    padding: toNumber(f.snapshot.padding, d.snapshot.padding),
    ignoreTitles: toList(
      pick(flags.ignoreTitles, env('IGNORE_TITLES'), f.snapshot.ignoreTitles),
      d.snapshot.ignoreTitles
    ),
    readyCssVar: pick(
      flags.readyCssVar,
      env('READY_CSS_VAR'),
      f.snapshot.readyCssVar,
      d.snapshot.readyCssVar
    ),
    cacheRoutes: toList(f.snapshot.cacheRoutes, d.snapshot.cacheRoutes),
    settleMs: toNumber(
      pick(f.snapshot.settleMs, d.snapshot.settleMs),
      process.env.CI ? 400 : 150
    ),
    threshold: toNumber(f.snapshot.threshold, d.snapshot.threshold),
  }

  if (flags.viewport) {
    const [w, h] = String(flags.viewport).split('x').map(Number)
    if (Number.isFinite(w) && Number.isFinite(h)) snapshot.viewport = { width: w, height: h }
  }

  return { root, release, checkDeps, snapshot }
}
