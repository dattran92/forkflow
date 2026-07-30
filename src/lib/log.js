// Terminal colouring + the four log levels every command shares.
//
// Colour is disabled when NO_COLOR is set, when FORCE_COLOR=0, or when stdout
// is not a TTY (so piping into a file or CI log produces clean text).

const enabled =
  process.env.FORCE_COLOR !== '0' &&
  !process.env.NO_COLOR &&
  (process.env.FORCE_COLOR != null || process.stdout.isTTY === true)

const wrap = (code) => (s) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : String(s))

export const c = {
  bold: wrap(1),
  dim: wrap(2),
  red: wrap(31),
  green: wrap(32),
  yellow: wrap(33),
  cyan: wrap(36),
}

export const info = (msg) => console.log(`${c.cyan('▸')} ${msg}`)
export const success = (msg) => console.log(`${c.green('✓')} ${msg}`)
export const warn = (msg) => console.log(`${c.yellow('⚠')} ${msg}`)
export const error = (msg) => console.error(`${c.red('✗')} ${msg}`)
export const blank = () => console.log('')

/** Print a message and exit non-zero. Used for all unrecoverable errors. */
export function fail(msg, code = 1) {
  error(msg)
  process.exit(code)
}
