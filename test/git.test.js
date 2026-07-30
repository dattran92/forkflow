import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseRepoUrl } from '../src/lib/git.js'

const cases = [
  ['git@github.com:estableio/est-ipp-ui.git', 'estableio/est-ipp-ui'],
  ['git@github.com:estableio/est-ipp-ui', 'estableio/est-ipp-ui'],
  ['https://github.com/estableio/est-ipp-ui.git', 'estableio/est-ipp-ui'],
  ['https://github.com/estableio/est-ipp-ui', 'estableio/est-ipp-ui'],
  ['ssh://git@github.com/acme/app.git', 'acme/app'],
  ['https://user:token@github.com/acme/app.git', 'acme/app'],
  ['https://github.com/acme/app/', 'acme/app'],
  ['git@ssh.dev.azure.com:v3/org/project/repo', 'project/repo'],
]

for (const [url, slug] of cases) {
  test(`parseRepoUrl: ${url}`, () => {
    assert.equal(parseRepoUrl(url)?.slug, slug)
  })
}

test('parseRepoUrl returns null for junk', () => {
  assert.equal(parseRepoUrl(null), null)
  assert.equal(parseRepoUrl(''), null)
  assert.equal(parseRepoUrl('not-a-url'), null)
})

test('parseRepoUrl splits owner and repo', () => {
  const parsed = parseRepoUrl('git@github.com:dattran92/est-ipp-ui.git')
  assert.equal(parsed.owner, 'dattran92')
  assert.equal(parsed.repo, 'est-ipp-ui')
})
