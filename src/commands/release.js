// release — bump the version, push, open a version-bump PR to upstream, poll
// CI, wait for a manual merge, then open a release PR into the release base,
// wait for that merge, tag it, and cut a GitHub release.
//
// Shapes of workflow, driven by which branch you start from and what
// `releaseBase` is:
//   • Feature time:   bump on `dev`        → merge to upstream/dev,
//                     then release PR upstream/dev → upstream/staging.
//   • Feature freeze: bump on `prestaging` → merge to upstream/prestaging,
//                     then release PR upstream/prestaging → upstream/staging.
//   • Tag in place:   `releaseBase` == the branch you bump on (e.g. release on
//                     `dev` with --release-base dev). There is nothing to
//                     promote, so the version-bump merge is tagged directly.
//
// Resumable: progress is checkpointed after each step. If the run exits
// mid-flight (a merge-wait timeout, a dropped laptop lid), rerun with
// `--resume` to continue from the last completed step. The checkpoint file is
// deleted once the release finishes.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gh, ghJson, requireAuth } from '../lib/gh.js'
import {
  currentBranch,
  git,
  remoteHasTag,
  shell,
  workingTreeStatus,
} from '../lib/git.js'
import { blank, c, error, fail, info, success, warn } from '../lib/log.js'
import { createStore } from '../lib/state.js'

// Ordered pipeline steps. `state.step` records the last COMPLETED step, so
// resuming skips every step at or before it.
const STEPS = [
  'start',
  'pushed', // version bumped + pushed to origin
  'bump-pr', // version-bump PR created
  'bump-ci', // version-bump PR CI passed
  'bump-merged', // version-bump PR merged
  'release-pr', // release PR created
  'release-ci', // release PR CI passed
  'release-merged', // release PR merged (state.mergeCommit set)
  'tagged', // release tag pushed to upstream
  'released', // GitHub release created
  'done',
]

const BUMP_TYPES = [
  'patch',
  'minor',
  'major',
  'prepatch',
  'preminor',
  'premajor',
  'prerelease',
]

export const releaseHelp = `
${c.bold('forkflow release')} — fork → upstream release pipeline

${c.bold('Usage')}
  npx forkflow release <patch|minor|major|prerelease|x.y.z>
  npx forkflow release --resume
  npx forkflow release --abort

${c.bold('Options')}
  --resume                  Continue an interrupted release
  --abort                   Discard the saved checkpoint and start over next time
  --upstream-remote <name>  Canonical repo remote          (default: upstream)
  --origin-remote <name>    Your push remote               (default: origin)
  --upstream-repo <o/r>     Override the detected slug
  --fork-user <name>        Override the detected PR head owner
  --release-base <branch>   Branch release PRs target      (default: staging)
  --source-branches <list>  Comma-separated allowed branches ('*' = any)
  --tag-prefix <prefix>     Tag prefix                     (default: v)
  --release-version <name>  Label for the release PR title: 'v1.5.6 (name)'
  --no-tag                  Skip tagging after the release merge
  --no-github-release       Skip creating the GitHub release
  --ci-max-attempts <n>     CI poll attempts               (default: 20)
  --merge-max-attempts <n>  Merge poll attempts            (default: 120)

${c.bold('Environment')}
  UPSTREAM_REMOTE, UPSTREAM_ORIGIN, UPSTREAM_REPO, FORK_USER, RELEASE_BASE,
  SOURCE_BRANCHES, TAG_PREFIX, RELEASE_VERSION, CI_MAX_ATTEMPTS, MERGE_MAX_ATTEMPTS
  (each also accepted with a FORKFLOW_ prefix, which takes precedence)
`

const sleep = (ms) => new Promise((res) => setTimeout(res, ms))

/** Release PR title: the tag, plus the release-version label when one is set. */
export function releasePrTitle(fullTag, releaseVersion) {
  const label = releaseVersion?.trim()
  return label ? `${fullTag} (${label})` : fullTag
}

export async function release(config, flags, positionals) {
  const cfg = config.release
  const root = config.root
  const store = createStore(resolve(root, cfg.stateFile))

  if (flags.abort) {
    const pending = store.load()
    store.clear()
    if (pending) success(`Discarded checkpoint for ${pending.fullTag ?? '(pending)'}.`)
    else info('No checkpoint to discard.')
    return 0
  }

  const isResume = Boolean(flags.resume) || positionals[0] === 'resume'

  if (!cfg.upstreamRepo) {
    fail(
      `Could not determine the upstream repo. Add a '${cfg.upstreamRemote}' git remote, ` +
        `or pass --upstream-repo owner/repo.`
    )
  }

  // ── Load or initialise state ───────────────────────────────────────────────
  let state
  if (isResume) {
    state = store.load()
    if (!state) fail(`No saved release state to resume from (${cfg.stateFile} not found).`)
    info(
      `Resuming release ${c.bold(state.fullTag ?? '(pending)')} ` +
        `from step '${c.bold(state.step)}' (branch ${state.branch ?? '?'})...`
    )
  } else {
    const bumpType = positionals[0]
    if (!bumpType || (!BUMP_TYPES.includes(bumpType) && !/^\d+\.\d+\.\d+/.test(bumpType))) {
      fail(`Usage: npx forkflow release <${BUMP_TYPES.join('|')}|x.y.z|--resume>`)
    }
    // Refuse to clobber an in-progress release. Starting fresh over a pending
    // checkpoint silently abandons it — that is what turns a stalled release
    // into an accidental double-bump. Force an explicit resume-or-discard.
    const pending = store.load()
    if (pending?.step && pending.step !== 'done') {
      error(
        `A release is already in progress: ${c.bold(pending.fullTag ?? '(pending)')} ` +
          `at step '${c.bold(pending.step)}'.`
      )
      info('Resume it:   npx forkflow release --resume')
      info('Or discard:  npx forkflow release --abort')
      process.exit(1)
    }
    store.clear() // drop stale state from a previous, unrelated run
    state = { step: 'start', bumpType }
  }

  // A label passed on resume wins; otherwise keep the one the run started with.
  if (cfg.releaseVersion) state.releaseVersion = cfg.releaseVersion

  const reached = (step) => STEPS.indexOf(state.step) >= STEPS.indexOf(step)
  const complete = (step) => {
    state.step = step
    store.save(state)
  }

  const ctx = { cfg, root, state }

  // ── Bump version + push to origin ──────────────────────────────────────────
  if (!reached('pushed')) {
    const branch = currentBranch(root)
    if (cfg.sourceBranches.length > 0 && !cfg.sourceBranches.includes(branch)) {
      fail(
        `Must be on ${cfg.sourceBranches.map((b) => `'${b}'`).join(' or ')} ` +
          `(current: ${c.bold(branch)})`
      )
    }

    const dirty = workingTreeStatus(root)
    if (dirty) {
      error('Uncommitted changes — commit or stash first')
      console.log(dirty)
      process.exit(1)
    }

    requireAuth({ cwd: root })

    info(`Pulling latest from ${cfg.originRemote}/${branch}...`)
    git(['pull', cfg.originRemote, branch, '--ff-only'], { cwd: root })

    info(`Bumping ${state.bumpType} version...`)
    shell(`npm version ${state.bumpType} --message ${JSON.stringify(cfg.bumpMessage)}`, {
      cwd: root,
    })
    const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
    state.branch = branch
    state.newVersion = version
    state.fullTag = `${cfg.tagPrefix}${version}`
    success(`Version bumped to ${c.bold(state.fullTag)}`)

    info(`Pushing branch to ${cfg.originRemote}...`)
    git(['push', cfg.originRemote, branch], { cwd: root })
    success(`Pushed ${cfg.originRemote}/${branch}`)
    complete('pushed')
  }

  const { branch, fullTag } = state
  // On a fork, the PR head must be namespaced by owner. When origin and
  // upstream are the same repo, a bare branch name is what gh expects.
  const bumpHead = cfg.isFork && cfg.forkUser ? `${cfg.forkUser}:${branch}` : branch

  // ── Version-bump PR (origin/branch → upstream/branch) ──────────────────────
  if (!reached('bump-pr')) {
    blank()
    info(`Creating version-bump PR on ${cfg.upstreamRepo} (${bumpHead} → ${branch})...`)

    const existing = findOpenPr(ctx, branch, branch)
    if (existing) {
      state.bumpPr = existing
      warn(`Version-bump PR already open — reusing: ${c.bold(existing.url)}`)
    } else {
      const body = ['## Version Bump', '', `- **Type:** ${state.bumpType}`, `- **New version:** ${fullTag}`].join('\n')
      state.bumpPr = createPr(ctx, {
        base: branch,
        head: bumpHead,
        title: `chore: bump version to ${fullTag}`,
        body,
      })
      success(`Version-bump PR created: ${c.bold(state.bumpPr.url)}`)
    }
    complete('bump-pr')
  }

  if (!reached('bump-ci')) {
    await pollCi(ctx, state.bumpPr.number, state.bumpPr.url)
    complete('bump-ci')
  }

  if (!reached('bump-merged')) {
    state.bumpMergeCommit = await waitForMerge(ctx, state.bumpPr.number, state.bumpPr.url)
    complete('bump-merged')
  }

  // ── Release PR (upstream/branch → upstream/releaseBase) ────────────────────
  // When the source branch already IS the release base, the version-bump merge
  // is the release: there is nothing to promote, so we tag that merge commit
  // instead of a release-PR merge commit.
  const promoting = branch !== cfg.releaseBase
  if (!promoting) {
    warn(
      `Current branch is '${cfg.releaseBase}' — no release PR needed; ` +
        `tagging the version-bump merge instead.`
    )
  } else {
    if (!reached('release-pr')) {
      blank()
      info(`Creating release PR on ${cfg.upstreamRepo} (${branch} → ${cfg.releaseBase})...`)

      const existing = findOpenPr(ctx, branch, cfg.releaseBase)
      if (existing) {
        state.releasePr = existing
        warn(`Release PR already open — reusing: ${c.bold(existing.url)}`)
      } else {
        const body = [
          '## Release',
          '',
          `- **Version:** ${fullTag}`,
          ...(state.releaseVersion ? [`- **Release version:** ${state.releaseVersion}`] : []),
          `- **Source:** ${branch}`,
        ].join('\n')
        state.releasePr = createPr(ctx, {
          base: cfg.releaseBase,
          head: branch,
          title: releasePrTitle(fullTag, state.releaseVersion),
          body,
        })
        success(`Release PR created: ${c.bold(state.releasePr.url)}`)
      }
      complete('release-pr')
    }

    if (!reached('release-ci')) {
      await pollCi(ctx, state.releasePr.number, state.releasePr.url)
      complete('release-ci')
    }

    if (!reached('release-merged')) {
      // Idempotent: an already-merged PR returns its merge commit immediately.
      state.mergeCommit = await waitForMerge(ctx, state.releasePr.number, state.releasePr.url)
      complete('release-merged')
    }
  }

  // ── Tag the release on the merge commit ────────────────────────────────────
  if (cfg.tag && !reached('tagged')) {
    const releaseCommit = promoting ? state.mergeCommit : state.bumpMergeCommit
    if (!releaseCommit) {
      fail(
        `Could not determine the merge commit to tag. Tag ${fullTag} by hand, ` +
          `or rerun with --no-tag.`
      )
    }

    blank()
    info(`Tagging release ${c.bold(fullTag)} on ${cfg.upstreamRemote}...`)
    git(['fetch', cfg.upstreamRemote], { cwd: root })

    if (remoteHasTag(cfg.upstreamRemote, fullTag, root)) {
      warn(`Tag '${fullTag}' already exists on ${cfg.upstreamRemote} — skipping.`)
    } else {
      // Force in case a stale local tag (from `npm version`) points at a
      // different commit than the merge commit we actually want to tag.
      git(['tag', '-f', fullTag, releaseCommit], { cwd: root })
      git(['push', cfg.upstreamRemote, fullTag], { cwd: root })
      success(`Tag '${fullTag}' pushed to ${cfg.upstreamRemote}.`)
    }
    complete('tagged')
  }

  // ── GitHub release ─────────────────────────────────────────────────────────
  if (cfg.githubRelease && !reached('released')) {
    const exists =
      gh(['release', 'view', fullTag, '--repo', cfg.upstreamRepo], { cwd: root }).status === 0
    if (exists) {
      warn(`GitHub release '${fullTag}' already exists — skipping.`)
    } else {
      const res = gh(
        ['release', 'create', fullTag, '--repo', cfg.upstreamRepo, '--generate-notes'],
        { cwd: root }
      )
      if (res.status !== 0) fail(`Failed to create release:\n${res.stderr}`)
      success(`Release created: ${c.bold(res.stdout)}`)
    }
    complete('released')
  }

  complete('done')
  store.clear()
  blank()
  success(`Done — ${fullTag} released.`)
  return 0
}

// ── PR helpers ───────────────────────────────────────────────────────────────

function createPr({ cfg, root }, { base, head, title, body }) {
  const res = gh(
    ['pr', 'create', '--repo', cfg.upstreamRepo, '--base', base, '--head', head, '--title', title, '--body', body],
    { cwd: root }
  )
  if (res.status !== 0) fail(`Failed to create PR:\n${res.stderr}`)

  const url = res.stdout.split('\n').find((l) => l.startsWith('https://'))
  if (!url) fail(`Could not parse the created PR URL from gh output:\n${res.stdout}`)
  return { url, number: url.split('/').at(-1) }
}

/**
 * Find an already-open PR by head/base so PR creation stays idempotent on
 * resume. `head` is a plain branch name — gh matches it regardless of the
 * owning fork, and `base` disambiguates the bump PR from the release PR.
 */
function findOpenPr({ cfg, root }, head, base) {
  const list = ghJson(
    ['pr', 'list', '--repo', cfg.upstreamRepo, '--head', head, '--base', base, '--state', 'open', '--json', 'number,url'],
    [],
    { cwd: root }
  )
  if (Array.isArray(list) && list.length > 0) {
    return { url: list[0].url, number: String(list[0].number) }
  }
  return null
}

/**
 * Poll a PR's CI checks until they all pass. Exits on failure or timeout.
 *
 * The PR's own state is polled alongside the checks: a merged (or closed) PR
 * ends the wait, since there is no longer a gate to wait for. That is what a
 * repo with no CI at all relies on — no check ever appears, so the merge is the
 * only signal that the step is done.
 */
async function pollCi(ctx, prNumber, prUrl) {
  const { cfg } = ctx
  blank()
  const timeoutMin = (cfg.ciMaxAttempts * cfg.ciPollIntervalMs) / 60_000
  info(`Polling CI checks every ${cfg.ciPollIntervalMs / 1000}s (timeout ${timeoutMin}m)...`)

  let sawChecks = false

  for (let attempt = 0; attempt < cfg.ciMaxAttempts; attempt++) {
    const elapsed = attempt * (cfg.ciPollIntervalMs / 1000)

    // The PR can settle out from under us: an admin merge, or a maintainer who
    // merged without waiting. Either way the CI gate is moot.
    const { state } = prStatus(ctx, prNumber)
    if (state === 'MERGED') {
      blank()
      success('PR is already merged — skipping the CI wait.')
      console.log(`  ${c.bold(prUrl)}`)
      return
    }
    if (state === 'CLOSED') {
      blank()
      error('PR was closed without merging. Aborting.')
      console.log(`  ${c.bold(prUrl)}`)
      process.exit(1)
    }

    const result = fetchChecks(ctx, prNumber)

    if (result.status === 'error') {
      // A transient gh/network failure — keep waiting rather than mistaking it
      // for a repo without CI.
      process.stdout.write(
        `  [${String(elapsed).padStart(3)}s] Could not read checks: ${result.message}\n`
      )
      await sleep(cfg.ciPollIntervalMs)
      continue
    }

    if (result.status === 'none') {
      // No checks on the head commit — either CI has not registered yet, or the
      // repo has none. Both just mean "keep watching the PR".
      process.stdout.write(`  [${String(elapsed).padStart(3)}s] Waiting for checks to appear...\n`)
      await sleep(cfg.ciPollIntervalMs)
      continue
    }

    sawChecks = true
    const list = result.checks
    const running = list.filter((ch) => ch.bucket === 'pending')
    const failed = list.filter((ch) => ch.bucket === 'fail')

    process.stdout.write(
      `  [${String(elapsed).padStart(3)}s] total: ${list.length} | running: ${running.length} | failed: ${failed.length}\n`
    )

    if (failed.length > 0) {
      blank()
      error('CI checks FAILED. Review the PR:')
      console.log(`  ${c.bold(prUrl)}`)
      blank()
      warn('Failing checks:')
      for (const ch of failed) console.log(`  - ${ch.name} (${ch.state})`)
      process.exit(1)
    }

    if (running.length === 0) {
      blank()
      success('All CI checks passed!')
      console.log(`  ${c.bold(c.green(`PR: ${prUrl}`))}`)
      return
    }

    await sleep(cfg.ciPollIntervalMs)
  }

  blank()
  if (!sawChecks) {
    // Nothing ever reported a check, so there is no CI gate to time out on.
    // Fall through to the merge wait instead of failing the release.
    warn(`No CI checks reported after ${timeoutMin}m — continuing without a CI gate.`)
    console.log(`  ${c.bold(`PR: ${prUrl}`)}`)
    return
  }

  warn(`Timed out waiting for CI checks (${timeoutMin}m).`)
  console.log(`  ${c.bold(`PR: ${prUrl}`)}`)
  process.exit(1)
}

/** A PR's current state and, once merged, its merge commit oid. */
function prStatus({ cfg, root }, prNumber) {
  const data = ghJson(
    ['pr', 'view', prNumber, '--repo', cfg.upstreamRepo, '--json', 'state,mergeCommit'],
    {},
    { cwd: root }
  )
  return { state: data?.state ?? 'UNKNOWN', mergeCommit: data?.mergeCommit?.oid ?? null }
}

/** Read a PR's checks. See `classifyChecks` for why this isn't just ghJson. */
function fetchChecks({ cfg, root }, prNumber) {
  return classifyChecks(
    gh(['pr', 'checks', prNumber, '--repo', cfg.upstreamRepo, '--json', 'name,state,bucket'], {
      cwd: root,
    })
  )
}

/**
 * Classify a `gh pr checks --json` result into 'ok' (checks exist), 'none' (the
 * PR has no checks at all) or 'error' (gh failed for some other reason).
 *
 * With `--json`, gh exits 0 even when checks are failing or pending — the one
 * non-zero case that matters here is a head commit with no checks, where gh
 * prints "no checks reported on the 'x' branch" instead of JSON. Reading that
 * through `ghJson`'s empty-array fallback makes a repo with no CI look
 * identical to a repo whose CI simply hasn't started yet.
 */
export function classifyChecks(res) {
  if (res.status === 0) {
    try {
      const parsed = JSON.parse(res.stdout || 'null')
      if (Array.isArray(parsed)) {
        return parsed.length > 0
          ? { status: 'ok', checks: parsed }
          : { status: 'none', checks: [] }
      }
    } catch {
      // fall through to the error case
    }
    return { status: 'error', checks: [], message: `unexpected gh output: ${res.stdout}` }
  }

  const message = [res.stderr, res.stdout].filter(Boolean).join('\n').trim()
  if (/no checks reported/i.test(message)) return { status: 'none', checks: [] }
  return { status: 'error', checks: [], message: message || `gh exited ${res.status}` }
}

/**
 * Poll a PR until it is merged manually; returns the merge commit oid.
 * Exits if the PR is closed without merging, or on timeout.
 */
async function waitForMerge(ctx, prNumber, prUrl) {
  const { cfg } = ctx
  blank()
  const timeoutMin = (cfg.mergeMaxAttempts * cfg.mergePollIntervalMs) / 60_000
  info(
    `Merge the PR manually. Polling for merge every ${cfg.mergePollIntervalMs / 1000}s (timeout ${timeoutMin}m)...`
  )
  console.log(`  ${c.bold(prUrl)}`)

  for (let attempt = 0; attempt < cfg.mergeMaxAttempts; attempt++) {
    const elapsed = attempt * (cfg.mergePollIntervalMs / 1000)
    const { state, mergeCommit } = prStatus(ctx, prNumber)

    process.stdout.write(`  [${String(elapsed).padStart(4)}s] PR state: ${state}\n`)

    if (state === 'MERGED') {
      blank()
      success('PR merged!')
      return mergeCommit
    }

    if (state === 'CLOSED') {
      blank()
      error('PR was closed without merging. Aborting.')
      console.log(`  ${c.bold(prUrl)}`)
      process.exit(1)
    }

    await sleep(cfg.mergePollIntervalMs)
  }

  blank()
  warn(`Timed out waiting for the PR to be merged (${timeoutMin}m).`)
  console.log(`  ${c.bold(`PR: ${prUrl}`)}`)
  process.exit(1)
}
