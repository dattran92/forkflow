/**
 * forkflow configuration.
 *
 * Everything here is optional — delete what you don't need. Values are
 * overridden by environment variables, which are in turn overridden by CLI
 * flags. Run `npx forkflow config` to see what actually resolved.
 */
export default {
  release: {
    // Remote names. `upstreamRemote` is the canonical repo PRs target;
    // `originRemote` is where your branch is pushed. When both point at the
    // same repo, forkflow drops the `owner:` prefix from PR heads.
    upstreamRemote: 'upstream',
    originRemote: 'origin',

    // Both are auto-detected from the remotes above. Set them only to override.
    // upstreamRepo: 'my-org/my-app',
    // forkUser: 'my-github-handle',

    // Branch release PRs target, and the branches a release may start from.
    // An empty `sourceBranches` array allows any branch.
    releaseBase: 'staging',
    sourceBranches: ['dev', 'prestaging'],

    tagPrefix: 'v',
    bumpMessage: 'chore: bump version to v%s',

    // How long to wait for CI (20 × 30s = 10m) and for the manual merge
    // (120 × 30s = 60m) before giving up. A timeout is not a failure —
    // rerun with `--resume` to pick up where it stopped.
    ciPollIntervalMs: 30_000,
    ciMaxAttempts: 20,
    mergePollIntervalMs: 30_000,
    mergeMaxAttempts: 120,

    // Post-merge steps. Turn off if your CI already tags or drafts releases.
    tag: true,
    githubRelease: true,
  },

  checkDeps: {
    minAgeDays: 15,

    // Carve-outs for packages whose only vulnerability-free version is newer
    // than minAgeDays. An exception matches that exact version only.
    // Add `until` to make it self-expiring: past that date the package is
    // checked normally again, so temporary carve-outs clean themselves up.
    exceptions: {
      // 'axios': '1.16.1',
      // 'tailwindcss': {
      //   version: '4.3.0',
      //   until: '2026-09-01',
      //   reason: 'published 2026-05-08, crosses the threshold soon',
      // },
    },

    // Packages skipped entirely.
    ignore: [],
  },

  snapshot: {
    snapshotDir: '__snapshots__/storybook',
    port: 6006,
    viewport: { width: 1280, height: 800 },
    concurrency: 3,

    // Canvas background behind stitched stories. Match your Storybook theme.
    bgColor: { r: 17, g: 17, b: 17, a: 255 },

    // Stories to skip — e.g. an icon gallery that churns on every icon added.
    ignoreTitles: [],

    // Storybook dev mode injects CSS via JS after `networkidle` fires. Naming
    // a custom property your theme defines makes each page wait until the
    // stylesheet is genuinely live, instead of screenshotting unstyled HTML.
    // readyCssVar: '--color-black',

    // Playwright route globs whose responses are fetched once, cached, and
    // replayed for every page. Use for remote assets that would otherwise
    // flake a snapshot when the CDN has a bad second.
    cacheRoutes: [],
  },
}
