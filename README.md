# forkflow

[![npm](https://img.shields.io/npm/v/forkflow.svg)](https://www.npmjs.com/package/forkflow)

Fork-based release automation and shared frontend scripts, runnable with `npx`.

```bash
npx forkflow release patch      # bump → PR → CI → merge → release PR → tag → GitHub release
npx forkflow check-deps         # fail if any dependency was published too recently
npx forkflow snapshot --compare # Storybook visual regression
```

No install, no config required. In a repo with `origin` and `upstream` remotes,
forkflow reads what it needs from git.

---

## Why

Releasing from a fork means a fixed sequence of chores: bump the version, push,
open a PR to upstream, watch CI, wait for a human to merge, open the release PR,
watch CI again, wait again, tag the merge commit, cut the release. It takes
thirty seconds of attention every ten minutes for an hour, which is the worst
possible shape for a task.

`forkflow release` runs the whole sequence and checkpoints after every step. If
it times out waiting for a merge — or you close the laptop — `--resume` picks up
exactly where it stopped. It will not re-bump the version.

---

## Install

Nothing to install:

```bash
npx forkflow <command>
```

Or pin it as a dev dependency so CI and everyone's machine agree on a version:

```bash
npm i -D forkflow
```

```jsonc
// package.json
"scripts": {
  "release:patch": "forkflow release patch",
  "release:minor": "forkflow release minor",
  "release:resume": "forkflow release --resume",
  "check:deps": "forkflow check-deps",
  "snapshot": "forkflow snapshot --compare",
  "snapshot:update": "forkflow snapshot"
}
```

Requires Node ≥ 18.17 and the [GitHub CLI](https://cli.github.com) (`gh auth login`).

Published on npm: [npmjs.com/package/forkflow](https://www.npmjs.com/package/forkflow)

---

## Configuration

Five sources, highest priority first:

| # | Source | Example |
|---|---|---|
| 1 | CLI flags | `--release-base main` |
| 2 | Environment | `UPSTREAM_REMOTE=fork` |
| 3 | Config file | `forkflow.config.js` |
| 4 | Git detection | repo slug + fork owner from your remotes |
| 5 | Built-in defaults | `upstream`, `origin`, `staging` |

Check what actually resolved before your first run:

```bash
npx forkflow config
npx forkflow config --json
```

Scaffold a config file with every option commented:

```bash
npx forkflow init
```

### Config file

Any of `forkflow.config.js`, `.mjs`, `.cjs`, `.json`, `.forkflowrc.json`, or a
`"forkflow"` key in `package.json`.

```js
// forkflow.config.js
export default {
  release: {
    upstreamRemote: 'upstream',
    originRemote: 'origin',
    releaseBase: 'staging',
    sourceBranches: ['dev', 'prestaging'],
  },
  checkDeps: {
    minAgeDays: 15,
  },
}
```

### Environment variables

Every variable is also read with a `FORKFLOW_` prefix, which wins when both are
set — useful when a bare name would collide with something else in CI.

| Variable | Default | Meaning |
|---|---|---|
| `UPSTREAM_REMOTE` | `upstream` | Remote for the canonical repo |
| `UPSTREAM_ORIGIN` | `origin` | Remote you push your branch to (alias: `ORIGIN_REMOTE`) |
| `UPSTREAM_REPO` | *detected* | `owner/repo`, overriding remote detection |
| `FORK_USER` | *detected* | GitHub owner used for the PR head |
| `RELEASE_BASE` | `staging` | Branch release PRs target |
| `SOURCE_BRANCHES` | `dev,prestaging` | Comma-separated; `*` allows any branch |
| `TAG_PREFIX` | `v` | Prefix for the release tag |
| `RELEASE_VERSION` | — | Label for the release PR title: `v1.5.6 (label)` |
| `CI_MAX_ATTEMPTS` | `20` | CI poll attempts (× 30s) |
| `MERGE_MAX_ATTEMPTS` | `120` | Merge poll attempts (× 30s) |
| `MIN_AGE_DAYS` | `15` | `check-deps` threshold |
| `SNAPSHOT_DIR` | `__snapshots__/storybook` | Baseline directory |
| `STORYBOOK_PORT` | `6006` | Storybook port |

---

## `forkflow release`

```bash
npx forkflow release patch
npx forkflow release minor
npx forkflow release 2.0.0-rc.1
npx forkflow release --resume
npx forkflow release --abort
```

### What it does

1. **Pre-flight** — checks the branch is allowed, the tree is clean, and `gh` is authenticated.
2. **Bump** — pulls `origin/<branch>`, runs `npm version <type>`, pushes.
3. **Bump PR** — opens `<fork>:<branch> → upstream/<branch>`, polls CI, waits for you to merge.
4. **Release PR** — opens `upstream/<branch> → upstream/<releaseBase>`, polls CI, waits for you to merge.
5. **Tag** — tags the release merge commit and pushes the tag to upstream.
6. **Release** — creates a GitHub release with generated notes.

Merges are deliberately manual. Everything else is not.

The release PR is titled with the tag (`v1.5.6`). Pass `--release-version` to
label it — `npx forkflow release patch --release-version "Sprint 42"` opens
`v1.5.6 (Sprint 42)`. The label is checkpointed, so `--resume` keeps it.

The CI poll watches the PR's state alongside its checks, so a merged (or closed)
PR ends the wait immediately. Repos with no CI at all rely on that: no check ever
appears, so merging the PR is what moves the release forward.

### The workflows

Which one you get depends on the branch you start from and where `releaseBase`
points:

| Branch | Bump PR | Release PR |
|---|---|---|
| `dev` (feature time) | `dev → upstream/dev` | `upstream/dev → upstream/staging` |
| `prestaging` (freeze) | `prestaging → upstream/prestaging` | `upstream/prestaging → upstream/staging` |
| `dev`, `--release-base dev` | `dev → upstream/dev` | *(none — tag in place)* |

Starting from the release base itself skips step 4: there is nothing to promote,
so steps 5–6 tag the **version-bump** merge commit instead. That is the shape to
use when a branch is released on its own line — bump and tag on `dev` during
development, bump and tag on `staging` during freeze, with no `dev → staging`
merge in between:

```bash
# forkflow.config.js → release.sourceBranches: ['dev', 'staging']
npx forkflow release patch --release-base dev      # on dev
npx forkflow release patch --release-base staging  # on staging
```

Whatever `releaseBase` is in the config file becomes the silent default, so
forgetting the flag opens a promotion PR you did not want. When the base is
always the branch you are on, derive it instead of remembering it:

```json
{
  "scripts": {
    "release": "forkflow release --release-base $(git branch --show-current)"
  }
}
```

`npm run release patch` is then correct on either branch.

To release from any branch, pass `--source-branches '*'`. A blank value
deliberately does *not* disable the check: a CI variable that happens to be
empty should never silently remove a guard.

### Resuming

Progress is checkpointed to `.release-state.json` after every step, recording
the last *completed* step. `--resume` skips everything at or before it.

Starting a fresh release over a pending checkpoint is refused. That is not
pedantry: silently abandoning a stalled release is exactly how you get an
accidental double-bump. Choose explicitly:

```bash
npx forkflow release --resume   # continue
npx forkflow release --abort    # discard and start over
```

PR-creation steps are idempotent on their own — if a matching PR is already
open, forkflow reuses it rather than failing. Same for existing tags and
releases.

### Not using a fork?

If `origin` and `upstream` resolve to the same repository, forkflow detects it
and uses bare branch names for PR heads instead of `owner:branch`. Nothing to
configure. If there is no `upstream` remote at all, it falls back to `origin`.

### Options

```
--resume                  Continue an interrupted release
--abort                   Discard the saved checkpoint
--upstream-remote <name>  Canonical repo remote          (default: upstream)
--origin-remote <name>    Your push remote               (default: origin)
--upstream-repo <o/r>     Override the detected slug
--fork-user <name>        Override the detected PR head owner
--release-base <branch>   Branch release PRs target      (default: staging)
--source-branches <list>  Comma-separated allowed branches ('*' = any)
--tag-prefix <prefix>     Tag prefix                     (default: v)
--no-tag                  Skip tagging after the release merge
--no-github-release       Skip creating the GitHub release
--ci-max-attempts <n>     CI poll attempts               (default: 20)
--merge-max-attempts <n>  Merge poll attempts            (default: 120)
```

---

## `forkflow check-deps`

Fails if any direct dependency was published within the last `minAgeDays`.

A freshly published version is the highest-risk window for a supply-chain
compromise — a hijacked maintainer account is usually caught and yanked within
days. Waiting out a cooling-off period removes most of that exposure for free.

```bash
npx forkflow check-deps
npx forkflow check-deps --min-age-days 30
```

Installed versions are read from `node_modules`, so npm, pnpm, and yarn all work
without a lockfile-format adapter.

### Exceptions

Some packages have no vulnerability-free version older than the threshold. Carve
them out by exact version:

```js
// forkflow.config.js
export default {
  checkDeps: {
    minAgeDays: 15,
    exceptions: {
      // Permanent: the CVE fix only landed in 1.16.x
      axios: '1.16.1',

      // Temporary and self-expiring — after `until`, this package is checked
      // normally again, so the carve-out cleans itself up.
      tailwindcss: {
        version: '4.3.0',
        until: '2026-09-01',
        reason: 'published 2026-05-08, crosses the threshold soon',
      },
    },
  },
}
```

An exception applies to that exact version only. Bumping the package past it
re-arms the check rather than silently extending the exemption.

---

## `forkflow snapshot`

Screenshots every Storybook story, stitches all stories from one file into a
single PNG, and diffs against a committed baseline.

```bash
npx forkflow snapshot                    # update baselines
npx forkflow snapshot --compare          # diff; exit 1 on change
npx forkflow snapshot --story ui-button  # filter by title substring
npx forkflow snapshot --verbose          # stream Storybook output
```

Needs three optional peer dependencies, imported lazily so the other commands
never pay for them:

```bash
npm i -D playwright pngjs pixelmatch
```

### Determinism

Snapshot flakes are the whole problem, so the defaults are aggressive: CSS
animations and transitions frozen, SVG SMIL timelines pinned to `t=0`, fonts
awaited, images awaited, layout polled until two consecutive measurements agree,
and Chromium launched with font hinting, LCD text, subpixel positioning, and
HiDPI scaling all disabled.

Two knobs cover the remaining project-specific cases:

```js
snapshot: {
  // Storybook dev injects CSS via JS *after* networkidle fires. Naming a custom
  // property your theme defines makes each page wait until the stylesheet is
  // genuinely live, instead of screenshotting unstyled HTML.
  readyCssVar: '--color-black',

  // Remote assets are fetched once, cached, and replayed for every page — so a
  // CDN having a bad second can't flip an icon to its fallback in one story.
  cacheRoutes: ['**/images/ccy/**'],
}
```

In `--compare` mode, diff images are written next to the baselines as
`*.diff.png`, and the freshly generated set is left in
`__snapshots__/current-storybook/` so CI can upload it as an artifact — download
it to update the baselines wholesale.

---

## Migrating from local scripts

Replace the script bodies with `forkflow` calls and move the hardcoded constants
into `forkflow.config.js`:

| Was | Now |
|---|---|
| `UPSTREAM_REPO = 'acme/app'` | detected from `git remote get-url upstream` |
| `FORK_USER = 'you'` | detected from `git remote get-url origin` |
| `RELEASE_BASE = 'staging'` | `release.releaseBase` |
| `MIN_AGE_DAYS = 15` | `checkDeps.minAgeDays` |
| `EXCEPTIONS = {…}` | `checkDeps.exceptions` |
| `IGNORE_TITLES = […]` | `snapshot.ignoreTitles` |
| `COIN_ICON_GLOB` | `snapshot.cacheRoutes` |
| `'--color-black'` wait | `snapshot.readyCssVar` |

Then delete `scripts/bump-version.js`, `scripts/check-deps.js`, and
`scripts/storybook-snapshot.mjs`.

---

## License

MIT
