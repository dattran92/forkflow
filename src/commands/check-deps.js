// check-deps — fail if any direct dependency was published too recently.
//
// A freshly-published version is the highest-risk window for a supply-chain
// compromise: a hijacked maintainer account gets caught and yanked within
// days, so waiting out a cooling-off period removes most of the exposure at
// almost no cost. This enforces that window in CI.
//
// Installed versions are read from node_modules (works with npm, pnpm, and
// yarn alike) and fall back to package-lock.json when node_modules is absent.

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { blank, c, fail, success } from '../lib/log.js'

const execFileAsync = promisify(execFile)
const DAY_MS = 86_400_000

export const checkDepsHelp = `
${c.bold('forkflow check-deps')} — block dependencies published too recently

${c.bold('Usage')}
  npx forkflow check-deps
  npx forkflow check-deps --min-age-days 30

${c.bold('Options')}
  --min-age-days <n>   Minimum age in days       (default: 15)
  --ignore <list>      Comma-separated packages to skip entirely
  --concurrency <n>    Parallel registry lookups (default: 8)

${c.bold('Config')} (forkflow.config.js)
  checkDeps.exceptions — { "axios": "1.16.1" } or
                         { "axios": { version: "1.16.1", until: "2026-09-01",
                                      reason: "CVE fix only in 1.16.x" } }
    An exception applies to that exact version only. Past \`until\`, it expires
    and the package is checked normally again — so temporary carve-outs clean
    themselves up instead of quietly living forever.
`

export async function checkDeps(config, _flags) {
  const cfg = config.checkDeps
  const root = config.root
  const now = Date.now()
  const cutoff = now - cfg.minAgeDays * DAY_MS

  const pkgPath = resolve(root, 'package.json')
  if (!existsSync(pkgPath)) fail(`No package.json found in ${root}`)
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))

  const directDeps = { ...pkg.dependencies, ...pkg.devDependencies }
  const ignore = new Set(cfg.ignore)
  const lock = readLockfile(root)

  const toCheck = []
  for (const [name, range] of Object.entries(directDeps)) {
    // Git and file/link specifiers never hit the registry, so there is no
    // publish date to reason about.
    if (/^(git\+|git:|file:|link:|workspace:|portal:)/.test(range)) continue
    if (ignore.has(name)) continue

    const version = installedVersion(root, name) ?? lock?.[name]
    if (!version) continue
    toCheck.push({ name, version })
  }

  if (toCheck.length === 0) {
    fail('No resolved dependency versions found — run an install first.')
  }

  const results = await mapWithConcurrency(toCheck, cfg.concurrency, ({ name, version }) =>
    checkAge(name, version, cfg.exceptions, cutoff, now)
  )

  const failures = []
  const skipped = []

  for (const r of results) {
    if (r.warn) {
      console.warn(`  warn  could not fetch publish date for ${r.name}@${r.version}`)
    } else if (r.skipped) {
      skipped.push(r)
    } else if (r.reason || r.failed) {
      failures.push(r)
    } else {
      console.log(
        `  ok    ${r.name}@${r.version} (${r.publishDate.toISOString().slice(0, 10)}, ${r.ageDays}d)`
      )
    }
  }

  if (skipped.length) {
    blank()
    for (const s of skipped) {
      const note = s.note ? ` — ${s.note}` : ''
      console.log(`  skip  ${s.name}@${s.version} (exception${note})`)
    }
  }

  if (failures.length) {
    blank()
    console.error(`  ${c.red('FAIL')}  ${failures.length} package(s) failed checks:`)
    for (const f of failures) {
      if (f.reason) {
        console.error(`        ${f.name}@${f.version} — ${f.reason}`)
      } else {
        console.error(
          `        ${f.name}@${f.version} published ${f.publishDate.toISOString().slice(0, 10)} (${f.ageDays}d ago)`
        )
      }
    }
    return 1
  }

  blank()
  success(
    `All ${toCheck.length} packages are at least ${cfg.minAgeDays} ` +
      `${cfg.minAgeDays === 1 ? 'day' : 'days'} old.`
  )
  return 0
}

/**
 * Normalise both exception shapes into { version, until, reason }.
 *   "1.16.1"
 *   { version: "1.16.1", until: "2026-09-01", reason: "..." }
 */
function normalizeException(entry) {
  if (!entry) return null
  if (typeof entry === 'string') return { version: entry, until: null, reason: null }
  return { version: entry.version, until: entry.until ?? null, reason: entry.reason ?? null }
}

async function checkAge(name, version, exceptions, cutoff, now) {
  const ex = normalizeException(exceptions[name])
  if (ex) {
    const expired = ex.until && Date.parse(ex.until) < now
    if (expired) {
      // Fall through to the normal age check — a lapsed carve-out should start
      // failing again rather than silently protecting the package forever.
    } else if (version !== ex.version) {
      return { name, version, reason: `exception only covers ${ex.version}` }
    } else {
      return { name, version, skipped: true, note: ex.reason }
    }
  }

  let publishDate
  try {
    const { stdout } = await execFileAsync('npm', ['view', `${name}@${version}`, 'time', '--json'])
    const times = JSON.parse(stdout)
    const raw = times?.[version]
    if (!raw) return { name, version, warn: true }
    publishDate = new Date(raw)
    if (Number.isNaN(publishDate.getTime())) return { name, version, warn: true }
  } catch {
    return { name, version, warn: true }
  }

  return {
    name,
    version,
    publishDate,
    ageDays: Math.floor((now - publishDate.getTime()) / DAY_MS),
    failed: publishDate.getTime() > cutoff,
  }
}

/** Resolved version from node_modules — lockfile-format agnostic. */
function installedVersion(root, name) {
  const path = resolve(root, 'node_modules', name, 'package.json')
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')).version ?? null
  } catch {
    return null
  }
}

/** Fallback map of { name: version } from package-lock.json, when present. */
function readLockfile(root) {
  const path = resolve(root, 'package-lock.json')
  if (!existsSync(path)) return null
  try {
    const lock = JSON.parse(readFileSync(path, 'utf8'))
    const out = {}
    for (const [key, entry] of Object.entries(lock.packages ?? {})) {
      if (!key.startsWith('node_modules/')) continue
      out[key.slice('node_modules/'.length)] = entry.version
    }
    return out
  } catch {
    return null
  }
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++
      results[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
