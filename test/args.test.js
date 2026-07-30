import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs, toBoolean, toList, toNumber } from '../src/lib/args.js'

test('parses long flags with values', () => {
  const { flags } = parseArgs(['--release-base', 'staging'])
  assert.equal(flags.releaseBase, 'staging')
})

test('parses --key=value', () => {
  const { flags } = parseArgs(['--upstream-repo=acme/app'])
  assert.equal(flags.upstreamRepo, 'acme/app')
})

test('--no-x sets false', () => {
  const { flags } = parseArgs(['--no-tag'])
  assert.equal(flags.tag, false)
})

test('declared booleans do not swallow the next arg', () => {
  const { flags, positionals } = parseArgs(['--compare', 'patch'], { booleans: ['compare'] })
  assert.equal(flags.compare, true)
  assert.deepEqual(positionals, ['patch'])
})

test('undeclared flag before a flag stays boolean', () => {
  const { flags } = parseArgs(['--resume', '--verbose'])
  assert.equal(flags.resume, true)
  assert.equal(flags.verbose, true)
})

test('collects positionals', () => {
  const { positionals } = parseArgs(['release', 'patch'])
  assert.deepEqual(positionals, ['release', 'patch'])
})

test('coercion helpers fall back on empty input', () => {
  assert.equal(toNumber(undefined, 5), 5)
  assert.equal(toNumber('12', 5), 12)
  assert.equal(toNumber('nope', 5), 5)
  assert.equal(toBoolean('false', true), false)
  assert.equal(toBoolean('', true), true)
  assert.deepEqual(toList('a, b ,c', []), ['a', 'b', 'c'])
  assert.deepEqual(toList(undefined, ['x']), ['x'])
})
