// Git helpers. Every command runs against the repository root discovered from
// the current working directory, so forkflow works from any subdirectory.

import { execFileSync, execSync } from 'node:child_process'

/** Run a git command and return trimmed stdout. Throws on non-zero exit. */
export function git(args, { cwd = process.cwd(), inheritStderr = true } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', inheritStderr ? 'inherit' : 'pipe'],
  }).trim()
}

/** Run a git command, returning null instead of throwing on failure. */
export function gitSafe(args, opts = {}) {
  try {
    return git(args, { ...opts, inheritStderr: false })
  } catch {
    return null
  }
}

/**
 * Run an arbitrary shell command in the repo, streaming stderr through.
 * Used for `npm version`, which needs the real shell for lifecycle scripts.
 */
export function shell(cmd, { cwd = process.cwd() } = {}) {
  return execSync(cmd, {
    cwd,
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'inherit'],
  }).trim()
}

/** Absolute path to the repository root, or null when not inside a repo. */
export function repoRoot(cwd = process.cwd()) {
  return gitSafe(['rev-parse', '--show-toplevel'], { cwd })
}

export function currentBranch(cwd) {
  return git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })
}

/** Porcelain status output — empty string means a clean tree. */
export function workingTreeStatus(cwd) {
  return git(['status', '--porcelain'], { cwd })
}

export function remoteUrl(remote, cwd) {
  return gitSafe(['remote', 'get-url', remote], { cwd })
}

export function listRemotes(cwd) {
  const out = gitSafe(['remote'], { cwd })
  return out ? out.split('\n').map((s) => s.trim()).filter(Boolean) : []
}

/**
 * Extract `owner/repo` from any of the URL shapes git remotes come in:
 *   git@github.com:owner/repo.git
 *   ssh://git@github.com/owner/repo.git
 *   https://github.com/owner/repo.git
 *   https://user:token@github.com/owner/repo
 * Returns { owner, repo, slug } or null if the URL doesn't look like one.
 */
export function parseRepoUrl(url) {
  if (!url) return null

  // Strip protocol/user@host prefix, leaving the path portion.
  let path = url
    .replace(/^[a-z+]+:\/\//i, '') // scheme://
    .replace(/^[^@/]+@/, '') // user@ (scp-style or embedded creds)
    .replace(/^[^:/]+[:/]/, '') // host: or host/
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')

  const parts = path.split('/').filter(Boolean)
  if (parts.length < 2) return null

  const [owner, repo] = parts.slice(-2)
  return { owner, repo, slug: `${owner}/${repo}` }
}

/** True if a tag with this exact name exists on the given remote. */
export function remoteHasTag(remote, tag, cwd) {
  const out = gitSafe(['ls-remote', '--tags', remote, `refs/tags/${tag}`], { cwd })
  return Boolean(out && out.length > 0)
}
