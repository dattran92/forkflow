import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyChecks, releasePrTitle } from '../src/commands/release.js'

// `gh pr checks --json` exits 0 whatever the checks say — pass, fail, or
// pending. Its one non-zero case is a head commit with no checks at all.

test('checks present are classified as ok', () => {
  const res = {
    status: 0,
    stdout: '[{"name":"build","state":"SUCCESS","bucket":"pass"}]',
    stderr: '',
  }
  const result = classifyChecks(res)
  assert.equal(result.status, 'ok')
  assert.equal(result.checks.length, 1)
})

test('failing checks still classify as ok (gh exits 0 with --json)', () => {
  const res = {
    status: 0,
    stdout: '[{"name":"build","state":"FAILURE","bucket":"fail"}]',
    stderr: '',
  }
  assert.equal(classifyChecks(res).status, 'ok')
})

test("gh's 'no checks reported' is not an error", () => {
  const res = { status: 1, stdout: "no checks reported on the 'dev' branch", stderr: '' }
  assert.equal(classifyChecks(res).status, 'none')

  const onStderr = { status: 1, stdout: '', stderr: "no checks reported on the 'dev' branch" }
  assert.equal(classifyChecks(onStderr).status, 'none')
})

test('an empty checks array counts as no checks', () => {
  assert.equal(classifyChecks({ status: 0, stdout: '[]', stderr: '' }).status, 'none')
})

test('other gh failures are errors, not missing checks', () => {
  const res = { status: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }
  const result = classifyChecks(res)
  assert.equal(result.status, 'error')
  assert.match(result.message, /Bad credentials/)
})

test('unparseable stdout on a zero exit is an error', () => {
  assert.equal(classifyChecks({ status: 0, stdout: 'not json', stderr: '' }).status, 'error')
})

test('release PR title is the bare tag without a release version', () => {
  assert.equal(releasePrTitle('v1.5.6', null), 'v1.5.6')
  assert.equal(releasePrTitle('v1.5.6', '  '), 'v1.5.6')
})

test('release PR title appends the release version in parentheses', () => {
  assert.equal(releasePrTitle('v1.5.6', 'Sprint 42'), 'v1.5.6 (Sprint 42)')
})
