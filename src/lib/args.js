// Minimal zero-dependency argv parser.
//
// Supports:
//   --flag              → true
//   --no-flag           → false
//   --key value         → 'value'
//   --key=value         → 'value'
//   -abc                → { a: true, b: true, c: true }  (short flag cluster)
//   --                  → everything after is a raw positional
//
// `booleans` lists keys that must never consume the next argv entry, so
// `--compare foo` parses as { compare: true } with `foo` as a positional.

export function parseArgs(argv, { booleans = [] } = {}) {
  const flags = {}
  const positionals = []
  const boolSet = new Set(booleans)
  let passthrough = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]

    if (passthrough) {
      positionals.push(arg)
      continue
    }

    if (arg === '--') {
      passthrough = true
      continue
    }

    if (arg.startsWith('--')) {
      const body = arg.slice(2)
      const eq = body.indexOf('=')

      if (eq !== -1) {
        flags[camel(body.slice(0, eq))] = body.slice(eq + 1)
        continue
      }

      if (body.startsWith('no-')) {
        flags[camel(body.slice(3))] = false
        continue
      }

      const key = camel(body)
      const next = argv[i + 1]
      if (boolSet.has(key) || next === undefined || next.startsWith('-')) {
        flags[key] = true
      } else {
        flags[key] = next
        i++
      }
      continue
    }

    if (arg.startsWith('-') && arg.length > 1) {
      for (const ch of arg.slice(1)) flags[ch] = true
      continue
    }

    positionals.push(arg)
  }

  return { flags, positionals }
}

/** "release-base" → "releaseBase" */
function camel(s) {
  return s.replace(/-([a-z0-9])/gi, (_, ch) => ch.toUpperCase())
}

/** Coerce a CLI/env string to a number, returning `fallback` when unparseable. */
export function toNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** Coerce a CLI/env string to a boolean. Accepts 1/0, true/false, yes/no. */
export function toBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  const s = String(value).toLowerCase()
  if (['1', 'true', 'yes', 'y', 'on'].includes(s)) return true
  if (['0', 'false', 'no', 'n', 'off'].includes(s)) return false
  return fallback
}

/** Split a comma-separated CLI/env string into a trimmed, non-empty array. */
export function toList(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (Array.isArray(value)) return value
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}
