// snapshot — Storybook visual regression snapshots.
//
// Starts Storybook (or reuses a running instance), screenshots every story,
// stitches all stories from the same file into a single PNG, and saves one
// image per stories file to the snapshot directory.
//
// playwright / pngjs / pixelmatch are optional peer dependencies, imported
// lazily so `npx forkflow release` never pays for a browser download.

import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { blank, c, fail, info, warn } from '../lib/log.js'

export const snapshotHelp = `
${c.bold('forkflow snapshot')} — Storybook visual regression snapshots

${c.bold('Usage')}
  npx forkflow snapshot              Update baseline snapshots
  npx forkflow snapshot --compare    Compare against baseline, write .diff.png
  npx forkflow snapshot --story ui-button   Filter by title substring
  npx forkflow snapshot --verbose    Relay Storybook stdout

${c.bold('Options')}
  --compare              Diff against the committed baseline; exit 1 on change
  --story <substring>    Only snapshot stories whose title contains this
  --snapshot-dir <path>  Baseline directory  (default: __snapshots__/storybook)
  --port <n>             Storybook port      (default: 6006)
  --viewport <WxH>       Viewport size       (default: 1280x800)
  --concurrency <n>      Parallel pages      (default: 3)
  --verbose              Stream Storybook output

${c.bold('Requires')}  npm i -D playwright pngjs pixelmatch
`

// Disable CSS animations/transitions for deterministic screenshots.
const CSS_FREEZE = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
  }
`

const READY_POLL_MS = 500
const READY_TIMEOUT_MS = 120_000
const ASSET_FETCH_ATTEMPTS = 3
const ASSET_FETCH_TIMEOUT_MS = 15_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Import the optional peer deps from the *project's* node_modules, with one
 * actionable error if any are absent.
 *
 * A bare `import('playwright')` resolves relative to this file, which under
 * `npx` is a throwaway directory that will never contain the user's
 * dependencies. Resolving from the project's package.json is what makes the
 * npx path work at all; the bare import stays as a fallback for when forkflow
 * is installed into the same node_modules tree.
 */
async function loadDeps(root) {
  const missing = []
  const require = createRequire(resolve(root, 'package.json'))

  const load = async (name) => {
    try {
      return await import(pathToFileURL(require.resolve(name)).href)
    } catch {
      try {
        return await import(name)
      } catch {
        missing.push(name)
        return null
      }
    }
  }

  const [pw, png, pm] = await Promise.all([
    load('playwright'),
    load('pngjs'),
    load('pixelmatch'),
  ])

  if (missing.length) {
    fail(
      `snapshot needs ${missing.join(', ')}. Install into your project:\n` +
        `  npm i -D ${missing.join(' ')}`
    )
  }

  // Importing a CJS entry point yields { default: module.exports, ...maybe
  // named }, and cjs-module-lexer does not always surface the named bindings —
  // so check the namespace and `.default` for each one.
  const binding = (mod, name) => mod?.[name] ?? mod?.default?.[name]

  const deps = {
    chromium: binding(pw, 'chromium'),
    PNG: binding(png, 'PNG'),
    // pixelmatch's export IS the function, under `.default` in both formats.
    pixelmatch: typeof pm?.default === 'function' ? pm.default : pm,
  }

  for (const [name, value] of Object.entries(deps)) {
    if (!value) fail(`Could not load '${name}' from the installed peer dependencies.`)
  }

  return deps
}

export async function snapshot(config, flags) {
  const cfg = config.snapshot
  const root = config.root
  const { chromium, PNG, pixelmatch } = await loadDeps(root)

  const SNAPSHOT_DIR = resolve(root, cfg.snapshotDir)
  const TEMP_DIR = resolve(root, `${cfg.snapshotDir}/../.tmp-forkflow-snapshot`)
  const CURRENT_DIR = resolve(root, `${cfg.snapshotDir}/../current-storybook`)
  const SB_URL = `http://localhost:${cfg.port}`

  const compare = Boolean(flags.compare)
  const verbose = Boolean(flags.verbose)
  const storyFilter = typeof flags.story === 'string' ? flags.story : null

  let sbProcess = null

  const cleanupTemp = () => {
    if (existsSync(TEMP_DIR)) rmSync(TEMP_DIR, { recursive: true, force: true })
  }
  const stopStorybook = () => {
    if (!sbProcess) return
    sbProcess.kill('SIGTERM')
    sbProcess = null
  }

  const onSignal = (code) => () => {
    cleanupTemp()
    stopStorybook()
    process.exit(code)
  }
  process.on('SIGINT', onSignal(130))
  process.on('SIGTERM', onSignal(143))

  try {
    cleanupTemp()
    mkdirSync(TEMP_DIR, { recursive: true })

    // ── Boot or reuse Storybook ──────────────────────────────────────────────
    const alreadyRunning = await isUp(SB_URL)
    if (alreadyRunning) {
      info(`Storybook already running on port ${cfg.port}, reusing it.`)
    } else {
      info('Starting Storybook…')
      sbProcess = startStorybook(root, cfg, verbose)
      await waitForStorybook(SB_URL)
      info('Storybook is ready.')
    }

    // ── Collect stories ──────────────────────────────────────────────────────
    let stories = await fetchStories(SB_URL)

    if (storyFilter) {
      stories = stories.filter((s) => s.title.toLowerCase().includes(storyFilter.toLowerCase()))
      info(`Filtered to ${stories.length} stories matching "${storyFilter}".`)
    }

    if (cfg.ignoreTitles.length > 0) {
      const before = stories.length
      stories = stories.filter((s) => !cfg.ignoreTitles.includes(s.title))
      const dropped = before - stories.length
      if (dropped > 0) info(`Ignoring ${dropped} stories from ${cfg.ignoreTitles.length} ignored title(s).`)
    }

    const groups = groupByTitle(stories)
    console.log(`\nSnapshotting ${stories.length} stories across ${groups.size} components…\n`)

    // Normalise rendering across local and CI so snapshots match:
    // font-render-hinting=none + disable-lcd-text give consistent glyphs
    // regardless of OS; disable-font-subpixel-positioning removes per-run
    // sub-pixel offsets; force-device-scale-factor=1 stops HiDPI machines
    // from capturing at 2× density.
    const browser = await chromium.launch({
      headless: true,
      args: [
        '--font-render-hinting=none',
        '--disable-lcd-text',
        '--disable-font-subpixel-positioning',
        '--force-device-scale-factor=1',
        ...(process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
      ],
    })
    const context = await browser.newContext({
      viewport: cfg.viewport,
      deviceScaleFactor: 1,
    })
    for (const glob of cfg.cacheRoutes) await installAssetCache(context, glob)

    const saved = []
    const errors = []

    for (const [title, groupStories] of groups) {
      const filename = titleToFilename(title)

      const results = await mapWithConcurrency(groupStories, cfg.concurrency, async (story) => {
        try {
          return { story, buffer: await screenshotStory(context, story, SB_URL, cfg) }
        } catch (err) {
          return { story, error: err.message }
        }
      })

      for (const r of results.filter((r) => r.error)) {
        errors.push({ title, story: r.story.id, message: r.error })
        console.log(`  ERROR  ${r.story.id}  —  ${r.error}`)
      }

      const succeeded = results.filter((r) => r.buffer)
      if (succeeded.length > 0) {
        const merged = stitchVertical(PNG, succeeded.map((r) => r.buffer), cfg)
        writeFileSync(resolve(TEMP_DIR, `${filename}.png`), merged)
        saved.push(filename)
        console.log(
          `  SAVED  ${filename}.png  (${succeeded.length} ${succeeded.length === 1 ? 'story' : 'stories'})`
        )
      }
    }

    await browser.close()
    if (!alreadyRunning) stopStorybook()

    // ── Compare or promote ───────────────────────────────────────────────────
    if (compare) {
      const diffs = []
      const newOnes = []
      const ok = []

      for (const [title] of groups) {
        const filename = titleToFilename(title)
        const currentPath = resolve(TEMP_DIR, `${filename}.png`)
        const basePath = resolve(SNAPSHOT_DIR, `${filename}.png`)

        if (!existsSync(currentPath)) continue // every story in the group errored

        if (!existsSync(basePath)) {
          newOnes.push(filename)
          console.log(`  NEW    ${filename}.png  (no baseline)`)
          continue
        }

        const result = compareImages(
          PNG,
          pixelmatch,
          readFileSync(basePath),
          readFileSync(currentPath),
          cfg
        )

        if (result.numDiffPixels > 0) {
          writeFileSync(resolve(SNAPSHOT_DIR, `${filename}.diff.png`), result.diffBuf)
          const sizeNote = result.sizeChanged
            ? `  [${result.baselineSize.width}×${result.baselineSize.height} → ${result.currentSize.width}×${result.currentSize.height}]`
            : ''
          console.log(`  DIFF   ${filename}.png  — ${result.numDiffPixels} px (${result.pct}%)${sizeNote}`)
          diffs.push(filename)
        } else {
          console.log(`  OK     ${filename}.png`)
          ok.push(filename)
        }
      }

      // Keep the freshly-generated snapshots so CI can upload them as an
      // artifact — download them to update the committed baselines.
      if (existsSync(CURRENT_DIR)) rmSync(CURRENT_DIR, { recursive: true, force: true })
      renameSync(TEMP_DIR, CURRENT_DIR)

      console.log(`\n${'─'.repeat(60)}\n`)
      console.log(`Comparison: ${ok.length} unchanged, ${diffs.length} changed, ${newOnes.length} new`)
      if (diffs.length > 0) {
        console.log(`Diff images written to: ${SNAPSHOT_DIR}/*.diff.png`)
        console.log(`Current snapshots saved to: ${CURRENT_DIR}`)
      }
      blank()
      return diffs.length > 0 ? 1 : 0
    }

    if (existsSync(SNAPSHOT_DIR)) rmSync(SNAPSHOT_DIR, { recursive: true, force: true })
    renameSync(TEMP_DIR, SNAPSHOT_DIR)

    console.log(`\n${'─'.repeat(60)}\n`)
    console.log(`Results: ${saved.length} files saved, ${errors.length} errors`)
    console.log(`Snapshots written to: ${SNAPSHOT_DIR}\n`)
    return errors.length > 0 ? 1 : 0
  } finally {
    cleanupTemp()
    stopStorybook()
  }
}

// ── Storybook process ────────────────────────────────────────────────────────

function startStorybook(root, cfg, verbose) {
  const [cmd, ...args] = cfg.startCommand
    ? cfg.startCommand.split(' ')
    : ['node', 'node_modules/.bin/storybook', 'dev', '--port', String(cfg.port), '--ci', '--no-open']

  const proc = spawn(cmd, args, {
    cwd: root,
    stdio: ['ignore', verbose ? 'inherit' : 'pipe', verbose ? 'inherit' : 'pipe'],
    env: { ...process.env, BROWSER: 'none', FORCE_COLOR: '0' },
  })
  proc.on('error', (err) => warn(`Storybook process error: ${err.message}`))
  return proc
}

async function isUp(url) {
  try {
    const res = await fetch(`${url}/iframe.html`, { signal: AbortSignal.timeout(2000) })
    return res.ok
  } catch {
    return false
  }
}

async function waitForStorybook(url) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await isUp(url)) return
    await sleep(READY_POLL_MS)
  }
  throw new Error(`Storybook did not become ready within ${READY_TIMEOUT_MS / 1000}s`)
}

async function fetchStories(url) {
  const res = await fetch(`${url}/index.json`)
  if (!res.ok) throw new Error(`Failed to fetch /index.json: ${res.status}`)
  const { entries } = await res.json()
  return Object.values(entries).filter((e) => e.type === 'story')
}

// ── Asset caching ────────────────────────────────────────────────────────────

/**
 * Remote assets (icons, fonts) are fetched live per story page. One bad second
 * from that host flips a component to its fallback and produces a spurious
 * diff — the classic "icon rendered as a placeholder only in CI" flake.
 *
 * Fetch each unique URL once with retry, cache the bytes, and fulfil every
 * later request from cache: identical bytes on every run, no half-loads.
 */
async function installAssetCache(context, glob) {
  const cache = new Map() // url -> Promise<{status,headers,body} | null>

  await context.route(glob, async (route) => {
    const url = route.request().url()
    if (!cache.has(url)) {
      cache.set(
        url,
        fetchWithRetry(context.request, url).catch((err) => {
          console.log(
            `  WARN  asset fetch failed after ${ASSET_FETCH_ATTEMPTS} attempts: ${url} — ${err.message}`
          )
          return null
        })
      )
    }
    const cached = await cache.get(url)
    if (cached) await route.fulfill(cached)
    else await route.abort()
  })
}

async function fetchWithRetry(request, url) {
  let lastErr
  for (let attempt = 1; attempt <= ASSET_FETCH_ATTEMPTS; attempt++) {
    try {
      const res = await request.get(url, { timeout: ASSET_FETCH_TIMEOUT_MS })
      if (res.ok()) {
        return { status: res.status(), headers: res.headers(), body: await res.body() }
      }
      lastErr = new Error(`HTTP ${res.status()}`)
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

// ── Screenshotting ───────────────────────────────────────────────────────────

/**
 * Poll the bounding box across rAF ticks until two consecutive measurements
 * agree on y and height — i.e. layout has stopped moving. Guards against
 * font/icon loads that trigger a second reflow after the fonts.ready fence.
 */
async function waitForStableBox(page, root, maxAttempts = 10) {
  let prev = await root.boundingBox()
  for (let i = 0; i < maxAttempts; i++) {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
    const next = await root.boundingBox()
    if (next && prev && next.height === prev.height && next.y === prev.y) return next
    prev = next
  }
  return prev
}

async function screenshotStory(context, story, sbUrl, cfg) {
  const page = await context.newPage()
  try {
    await page.goto(`${sbUrl}/iframe.html?id=${story.id}&viewMode=story`, {
      waitUntil: 'networkidle',
      timeout: 30_000,
    })
    // Inject after navigation — pre-navigation styles are discarded on load.
    await page.addStyleTag({ content: CSS_FREEZE })

    // Storybook dev mode injects CSS through Vite's JS runtime, so networkidle
    // fires before those <style> tags exist. Poll until a known custom
    // property resolves, proving the stylesheet is actually in the cascade.
    if (cfg.readyCssVar) {
      await page.waitForFunction(
        (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() !== '',
        cfg.readyCssVar,
        { timeout: 10_000 }
      )
    }

    // networkidle can fire as the last JS chunk arrives, before React's
    // microtask queue has mounted the component — leaving the root empty.
    // Stories that intentionally render nothing time out here; swallow it and
    // let the fixed-height fallback below handle them.
    await page.waitForSelector('#storybook-root > *', { timeout: 10_000 }).catch(() => {})

    // Fonts, then two rAF ticks so the paint triggered by CSS resolution lands.
    await page.evaluate(() =>
      document.fonts.ready.then(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      )
    )
    await sleep(cfg.settleMs)

    // Every <img> must have settled — loaded or errored — before we measure,
    // so a slow decode can't be captured mid-load.
    await page.evaluate(() =>
      Promise.all(
        Array.from(document.images).map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise((r) => {
                img.addEventListener('load', r, { once: true })
                img.addEventListener('error', r, { once: true })
              })
        )
      )
    )

    // Skeleton loaders animate their shimmer with SVG SMIL <animate>, which
    // CSS_FREEZE cannot stop. Pin every SVG timeline to t=0 so the gradient
    // highlight is captured at the same phase on every run.
    await page.evaluate(() => {
      document.querySelectorAll('svg').forEach((svg) => {
        if (typeof svg.pauseAnimations === 'function') {
          svg.setCurrentTime(0)
          svg.pauseAnimations()
        }
      })
    })

    const root = await page.$('#storybook-root > *')
    let box = root ? await waitForStableBox(page, root) : null

    if (box && box.height > 0) {
      const vp = page.viewportSize()
      // Grow the viewport to fit content taller than the default, so tall
      // stories are captured in full instead of clipped at the viewport
      // bottom. Width is unchanged, so layout stays stable; re-measure after
      // the resize to be safe.
      const needed = Math.ceil(box.y + box.height + cfg.padding)
      if (needed > vp.height) {
        await page.setViewportSize({ width: vp.width, height: needed })
        box = await waitForStableBox(page, root)
      }
      return await page.screenshot({
        type: 'png',
        clip: {
          x: 0,
          y: Math.max(0, box.y - cfg.padding),
          width: vp.width,
          height: box.height + cfg.padding * 2,
        },
      })
    }

    // Story renders nothing — a small fixed crop keeps it visible in the sheet.
    const vp = page.viewportSize()
    return await page.screenshot({
      type: 'png',
      clip: { x: 0, y: 0, width: vp.width, height: 80 },
    })
  } finally {
    await page.close()
  }
}

// ── Image composition + diffing ──────────────────────────────────────────────

function fillBackground(png, bg) {
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = bg.r
    png.data[i + 1] = bg.g
    png.data[i + 2] = bg.b
    png.data[i + 3] = bg.a
  }
}

/** Stitch PNG buffers vertically into one PNG buffer. */
function stitchVertical(PNG, buffers, cfg) {
  const pngs = buffers.map((buf) => PNG.sync.read(buf))
  const width = Math.max(...pngs.map((p) => p.width))
  const height = pngs.reduce((h, p) => h + p.height, 0) + cfg.storyGap * (pngs.length - 1)

  const out = new PNG({ width, height, filterType: -1 })
  fillBackground(out, cfg.bgColor)

  let offsetY = 0
  for (const png of pngs) {
    for (let row = 0; row < png.height; row++) {
      const src = row * png.width * 4
      const dst = ((offsetY + row) * width) * 4
      out.data.set(png.data.subarray(src, src + png.width * 4), dst)
    }
    offsetY += png.height + cfg.storyGap
  }

  return PNG.sync.write(out)
}

/** Expand a PNG to (width, height) by padding with the background colour. */
function padPng(PNG, png, width, height, bg) {
  if (png.width === width && png.height === height) return png
  const out = new PNG({ width, height })
  fillBackground(out, bg)
  for (let row = 0; row < png.height; row++) {
    const src = row * png.width * 4
    const dst = row * width * 4
    out.data.set(png.data.subarray(src, src + png.width * 4), dst)
  }
  return out
}

function compareImages(PNG, pixelmatch, baselineBuf, currentBuf, cfg) {
  const baseline = PNG.sync.read(baselineBuf)
  const current = PNG.sync.read(currentBuf)

  const width = Math.max(baseline.width, current.width)
  const height = Math.max(baseline.height, current.height)
  const sizeChanged = baseline.width !== current.width || baseline.height !== current.height

  const a = padPng(PNG, baseline, width, height, cfg.bgColor)
  const b = padPng(PNG, current, width, height, cfg.bgColor)
  const diff = new PNG({ width, height })

  const numDiffPixels = pixelmatch(a.data, b.data, diff.data, width, height, {
    threshold: cfg.threshold,
    includeAA: false,
  })

  return {
    numDiffPixels,
    pct: ((numDiffPixels / (width * height)) * 100).toFixed(2),
    sizeChanged,
    baselineSize: { width: baseline.width, height: baseline.height },
    currentSize: { width: current.width, height: current.height },
    diffBuf: numDiffPixels > 0 ? PNG.sync.write(diff) : null,
  }
}

// ── Misc ─────────────────────────────────────────────────────────────────────

/** Group stories by title (= one stories file). */
function groupByTitle(stories) {
  const map = new Map()
  for (const story of stories) {
    if (!map.has(story.title)) map.set(story.title, [])
    map.get(story.title).push(story)
  }
  return map
}

/** "UI/Form/TextInputField" → "ui-form-textinputfield" */
function titleToFilename(title) {
  return title.toLowerCase().replace(/\//g, '-').replace(/\s+/g, '-')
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
