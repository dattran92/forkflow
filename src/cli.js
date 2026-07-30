import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from './lib/args.js'
import { loadConfig } from './lib/config.js'
import { repoRoot } from './lib/git.js'
import { blank, c, error, fail, info, success } from './lib/log.js'
import { release, releaseHelp } from './commands/release.js'
import { checkDeps, checkDepsHelp } from './commands/check-deps.js'
import { snapshot, snapshotHelp } from './commands/snapshot.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// Flags that must never swallow the following argv entry.
const BOOLEAN_FLAGS = [
  'resume',
  'abort',
  'compare',
  'verbose',
  'help',
  'version',
  'tag',
  'githubRelease',
  'json',
  'force',
  'h',
  'v',
]

const COMMANDS = {
  release: { run: release, help: releaseHelp, summary: 'Bump, PR, poll CI, merge, tag, release' },
  'check-deps': {
    run: checkDeps,
    help: checkDepsHelp,
    summary: 'Fail on dependencies published too recently',
  },
  snapshot: { run: snapshot, help: snapshotHelp, summary: 'Storybook visual regression snapshots' },
  config: { run: showConfig, help: null, summary: 'Print the resolved configuration' },
  init: { run: init, help: null, summary: 'Write a starter forkflow.config.js' },
}

function version() {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8'))
  return pkg.version
}

function rootHelp() {
  const rows = Object.entries(COMMANDS)
    .map(([name, cmd]) => `  ${name.padEnd(13)} ${cmd.summary}`)
    .join('\n')

  return `
${c.bold('forkflow')} ${c.dim(`v${version()}`)} — fork-based release automation and shared frontend scripts

${c.bold('Usage')}
  npx forkflow <command> [options]

${c.bold('Commands')}
${rows}

${c.bold('Global options')}
  -h, --help       Show help (pass after a command for command help)
  -v, --version    Print the version

${c.bold('Getting started')}
  npx forkflow config          See what forkflow detected in this repo
  npx forkflow init            Write a starter config file
  npx forkflow release patch   Run a release

Docs: https://github.com/dattran92/forkflow#readme
`
}

export async function main(argv) {
  const { flags, positionals } = parseArgs(argv, { booleans: BOOLEAN_FLAGS })
  const [name, ...rest] = positionals

  if (flags.version || flags.v) {
    console.log(version())
    process.exit(0)
  }

  if (!name) {
    console.log(rootHelp())
    process.exit(flags.help || flags.h ? 0 : 1)
  }

  const command = COMMANDS[name]
  if (!command) {
    error(`Unknown command '${name}'.`)
    console.log(rootHelp())
    process.exit(1)
  }

  if (flags.help || flags.h) {
    console.log(command.help ?? rootHelp())
    process.exit(0)
  }

  const root = repoRoot() ?? process.cwd()
  const config = await loadConfig(root, flags)

  try {
    const code = await command.run(config, flags, rest)
    process.exit(typeof code === 'number' ? code : 0)
  } catch (err) {
    fail(err?.message ?? String(err))
  }
}

// ── Built-in commands ────────────────────────────────────────────────────────

async function showConfig(config, flags) {
  if (flags.json) {
    console.log(JSON.stringify(config, null, 2))
    return 0
  }

  const { release: r } = config
  info(`Repo root:      ${config.root}`)
  blank()
  console.log(c.bold('release'))
  console.log(`  upstream remote   ${r.upstreamRemote}`)
  console.log(`  origin remote     ${r.originRemote}`)
  console.log(`  upstream repo     ${r.upstreamRepo ?? c.red('(not detected)')}`)
  console.log(`  fork user         ${r.forkUser ?? c.dim('(none)')}`)
  console.log(`  fork workflow     ${r.isFork ? 'yes' : `no ${c.dim('(origin === upstream)')}`}`)
  console.log(`  release base      ${r.releaseBase}`)
  console.log(
    `  source branches   ${r.sourceBranches.length ? r.sourceBranches.join(', ') : c.dim('(any)')}`
  )
  console.log(`  tag prefix        ${r.tagPrefix}`)
  console.log(`  tag / gh release  ${r.tag ? 'yes' : 'no'} / ${r.githubRelease ? 'yes' : 'no'}`)
  blank()
  console.log(c.bold('checkDeps'))
  console.log(`  min age (days)    ${config.checkDeps.minAgeDays}`)
  console.log(`  exceptions        ${Object.keys(config.checkDeps.exceptions).length}`)
  blank()
  console.log(c.bold('snapshot'))
  console.log(`  snapshot dir      ${config.snapshot.snapshotDir}`)
  console.log(`  port              ${config.snapshot.port}`)
  console.log(
    `  viewport          ${config.snapshot.viewport.width}x${config.snapshot.viewport.height}`
  )
  blank()
  console.log(c.dim('Full JSON: npx forkflow config --json'))
  return 0
}

async function init(config, flags) {
  // The template is ESM. In a package without "type": "module", a .js file is
  // treated as CommonJS and Node prints a MODULE_TYPELESS_PACKAGE_JSON warning
  // on every run — so write .mjs there, which is unambiguous either way.
  const ext = isEsmProject(config.root) ? 'js' : 'mjs'
  const target = resolve(config.root, `forkflow.config.${ext}`)

  const existing = ['js', 'mjs', 'cjs', 'json'].find((e) =>
    existsSync(resolve(config.root, `forkflow.config.${e}`))
  )
  if (existing && !flags.force) {
    fail(`forkflow.config.${existing} already exists. Pass --force to overwrite.`)
  }

  writeFileSync(target, readFileSync(resolve(__dirname, '../forkflow.config.example.js'), 'utf8'))
  success(`Wrote ${target}`)
  info('Edit it, then check the result with: npx forkflow config')
  return 0
}

function isEsmProject(root) {
  const pkgPath = resolve(root, 'package.json')
  if (!existsSync(pkgPath)) return true
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8')).type === 'module'
  } catch {
    return false
  }
}
