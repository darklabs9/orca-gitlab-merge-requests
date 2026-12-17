import type { Issue, IssueAction } from '../protocol.ts'
import { api, pages, pathOf, linked } from './gitlab.ts'
import { conversation } from './conversation.ts'
import { react } from './actions.ts'
export async function fetchIssue(repo: string, n: number): Promise<Issue> {
  const path = pathOf(repo, n, 'issue')
  const r = await api(path + '?render_html=true')
  const [common, mrs] = await Promise.all([conversation(repo, n, r, path, true), pages(path + '/closed_by')])
  const { threads, permissions, ...base } = common
  return {
    ...base,
    state: r.state === 'closed' ? 'CLOSED' : 'OPEN',
    stateReason: null,
    linkedPulls: mrs.map((m) => linked(m, 'pr'))
  }
}
export async function runIssueAction(repo: string, n: number, a: IssueAction) {
  const path = pathOf(repo, n, 'issue')
  if (a.kind === 'react') return react(path, a)
  if ('body' in a && a.body.trim()) await api(path + '/notes', 'POST', { body: a.body })
  if (a.kind === 'comment') return 'Comment added'
  await api(path, 'PUT', { state_event: a.kind })
  return a.kind === 'close' ? 'Issue closed' : 'Issue reopened'
}
