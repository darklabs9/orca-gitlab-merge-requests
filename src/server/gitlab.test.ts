import { assert, test } from 'orca/testing'
import { project, slugOf, pathOf, linked } from './gitlab.ts'
import { mergeBody } from './actions.ts'
import { mergeState, excerpt } from './pull-request.ts'
import { extractMentions } from './mentions.ts'
import { isGitLabImageUrl } from './images.ts'
import { lightFrom } from './probe.ts'
import { html } from './conversation.ts'

const server = 'gitlab.example.com'
test('SSH and HTTPS remotes include nested groups on the selected instance', () => {
  for (const remote of ['git@gitlab.example.com:a/b/c.git', 'https://gitlab.example.com/a/b/c'])
    assert.equal(slugOf(remote, server), 'a/b/c')
  assert.equal(slugOf('https://gitlab.example.com.other.com/a/b', server), null)
  assert.equal(project('a/b/c'), 'projects/a%2Fb%2Fc')
  assert.throws(() => project('a/../b'))
})
test('issue and MR with the same local number have independent links', () => {
  const refs = extractMentions('!12 #12 a/b/c!12 https://gitlab.example.com/a/b/c/-/issues/12', 'a/b/c')
  assert.deepEqual(
    refs.map((r) => pathOf(r.repo, r.number, r.kind)),
    ['projects/a%2Fb%2Fc/merge_requests/12', 'projects/a%2Fb%2Fc/issues/12']
  )
  assert.equal(
    linked({ web_url: 'https://gitlab.example.com/a/b/c/-/merge_requests/12', state: 'merged' }, 'pr').state,
    'MERGED'
  )
})
test('merge and auto-merge bind to the reviewed SHA and respect project rules', () => {
  assert.deepEqual(mergeBody({ kind: 'enableAutoMerge', method: 'SQUASH', headOid: 'abc' }), {
    sha: 'abc',
    squash: true,
    auto_merge: true
  })
  assert.throws(() => mergeBody({ kind: 'merge', method: 'MERGE', headOid: null, admin: false }))
  assert.throws(() => mergeBody({ kind: 'merge', method: 'MERGE', headOid: 'abc', admin: true }))
  assert.equal(
    mergeState({ detailed_merge_status: 'mergeable', user: { can_merge: false } }).mergeStateStatus,
    'BLOCKED'
  )
})
test('CI changes invalidate a cached page even on the same commit', () => {
  const r = { state: 'opened', sha: 'abc' }
  assert.notEqual(
    lightFrom({ ...r, head_pipeline: { status: 'running' } }).fingerprint,
    lightFrom({ ...r, head_pipeline: { status: 'success' } }).fingerprint
  )
})
test('inline context follows the correct side of the diff', () => {
  const patch = '@@ -1 +1 @@\n-a\n+b\n@@ -5 +5 @@\n z'
  assert.equal(excerpt(patch, 1, true), '@@ -1 +1 @@\n-a')
  assert.equal(excerpt(patch, 5), '@@ -5 +5 @@\n z')
})
test('images are scoped to the configured HTTPS origin', () => {
  assert.ok(isGitLabImageUrl('https://gitlab.example.com/a.png', server))
  assert.ok(!isGitLabImageUrl('https://gitlab.example.com.evil.test/a.png', server))
  assert.ok(!isGitLabImageUrl('http://gitlab.example.com/a.png', server))
  assert.equal(
    html('<img src="/uploads/image.png">', 'https://gitlab.example.com/a/b'),
    '<img src="https://gitlab.example.com/uploads/image.png">'
  )
})
