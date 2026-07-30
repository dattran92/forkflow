// Thin wrapper around the GitHub CLI (`gh`). We shell out rather than talk to
// the REST API directly so the user's existing `gh auth` session, enterprise
// host config, and SSO grants all apply without extra token plumbing.

import { spawnSync } from 'node:child_process'
import { fail } from './log.js'

/** Run `gh` with the given args. Never throws — inspect `.status`. */
export function gh(args, { cwd = process.cwd() } = {}) {
  const result = spawnSync('gh', args, { cwd, encoding: 'utf8' })
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      fail('GitHub CLI not found. Install it: https://cli.github.com')
    }
    throw result.error
  }
  return {
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
    status: result.status,
  }
}

/**
 * Run `gh` and JSON-parse stdout. Returns `fallback` on non-zero exit or on
 * unparseable output — callers treat that as "unknown, keep polling".
 */
export function ghJson(args, fallback = null, opts = {}) {
  const res = gh(args, opts)
  if (res.status !== 0) return fallback
  try {
    const parsed = JSON.parse(res.stdout || 'null')
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

export function requireAuth(opts = {}) {
  if (gh(['auth', 'status'], opts).status !== 0) {
    fail('Not authenticated with GitHub CLI — run: gh auth login')
  }
}
