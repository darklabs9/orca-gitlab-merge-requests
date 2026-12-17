import type { Action } from '../protocol.ts'
import { api, graphql, pathOf, emoji, pages, viewer, id } from './gitlab.ts'
export async function react(path: string, a: Extract<Action, { kind: 'react' }>) {
  const endpoint = path + (a.subjectId.startsWith('root:') ? '' : '/notes/' + id(a.subjectId)) + '/award_emoji'
  const name = emoji[a.content]
  if (!name) throw Error('Unknown reaction')
  if (a.add) await api(endpoint, 'POST', { name })
  else {
    const user = await viewer()
    const award = (await pages(endpoint)).find((x) => x.user.id === user.id && x.name === name)
    if (award) await api(endpoint + '/' + id(award.id), 'DELETE')
  }
  return 'Reaction updated'
}
export function mergeBody(a: Extract<Action, { kind: 'merge' | 'enableAutoMerge' }>) {
  if (!a.headOid) throw Error('Refresh the merge request before merging.')
  if (a.method === 'REBASE' || ('admin' in a && a.admin)) throw Error('Use the GitLab project merge policy.')
  return {
    sha: a.headOid,
    squash: a.method === 'SQUASH',
    ...(a.kind === 'enableAutoMerge' ? { auto_merge: true } : {})
  }
}
export async function runAction(repo: string, n: number, a: Action): Promise<string> {
  const path = pathOf(repo, n)
  switch (a.kind) {
    case 'merge':
    case 'enableAutoMerge':
      await api(path + '/merge', 'PUT', mergeBody(a))
      return a.kind === 'merge' ? 'Merge submitted' : 'Auto-merge submitted'
    case 'disableAutoMerge':
      await api(path + '/cancel_merge_when_pipeline_succeeds', 'POST')
      return 'Auto-merge cancelled'
    case 'ready':
    case 'draft': {
      const { title, draft } = await api(path)
      if (draft !== (a.kind === 'draft'))
        await api(path, 'PUT', {
          title:
            a.kind === 'draft'
              ? 'Draft: ' + title
              : title.replace(/^(?:draft:|\[draft\]|\(draft\)|wip:|\[wip\]|\(wip\))\s*/i, '')
        })
      return 'Draft status updated'
    }
    case 'close':
    case 'reopen':
      await api(path, 'PUT', { state_event: a.kind })
      return a.kind === 'close' ? 'Merge request closed' : 'Merge request reopened'
    case 'updateBranch':
      if (!a.rebase) throw Error('GitLab supports rebasing only.')
      await api(path + '/rebase', 'PUT')
      return 'Rebase queued'
    case 'review':
    case 'comment': {
      if (a.kind === 'review' && a.event === 'approve') {
        if (!a.headOid) throw Error('Refresh before approving.')
        await api(path + '/approve', 'POST', { sha: a.headOid })
      }
      if (a.kind === 'review' && a.event === 'request-changes') {
        const data = await graphql(
          'mutation($repo:ID!,$iid:String!){mergeRequestRequestChanges(input:{projectPath:$repo,iid:$iid}){errors mergeRequest{iid}}}',
          { repo, iid: String(n) }
        )
        const result = data.mergeRequestRequestChanges
        if (!result?.mergeRequest || result.errors?.length)
          throw Error(result?.errors?.join(', ') || 'GitLab declined the review')
      }
      const review = a.kind === 'review' && a.event !== 'comment'
      if (a.body.trim())
        try {
          await api(path + '/notes', 'POST', { body: a.body })
        } catch (e) {
          if (review) throw Error('Review submitted but comment failed: ' + String(e))
          throw e
        }
      return review ? 'Review submitted' : 'Comment added'
    }
    case 'reply':
    case 'resolve': {
      if (!/^[a-f0-9]{40,64}$/i.test(a.threadId)) throw Error('Invalid discussion')
      const discussion = path + '/discussions/' + a.threadId
      if (a.kind === 'reply') await api(discussion + '/notes', 'POST', { body: a.body })
      else await api(discussion, 'PUT', { resolved: a.resolved })
      return a.kind === 'reply' ? 'Reply added' : 'Discussion updated'
    }
    case 'react':
      return react(path, a)
  }
}
