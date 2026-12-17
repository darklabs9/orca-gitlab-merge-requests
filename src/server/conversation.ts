import { actor, awards, emoji, graphql, viewer, type Raw } from './gitlab.ts'
import type { Thread, TimelineEntry } from '../protocol.ts'
export function html(body: string, base: string) {
  return (body ?? '').replace(/\b(src|href)="(?!https?:|#)([^"]+)"/gi, (all, key, path) => {
    try {
      const url = new URL(path, base + '/')
      if (url.origin === new URL(base).origin) return key + '="' + url.href + '"'
    } catch {}
    return all
  })
}
export async function conversation(repo: string, n: number, r: Raw, path: string, issue = false) {
  const field = issue ? 'issue' : 'mergeRequest'
  const query = `query($repo:ID!,$iid:String!,$before:String){project(fullPath:$repo){item:${field}(iid:$iid){
 ${issue ? '' : 'userPermissions{canApprove updateMergeRequest}'}
 labels(first:100){nodes{title color}}
 discussions(last:50,before:$before){pageInfo{hasPreviousPage startCursor} nodes{id notes(first:100){nodes{
 id bodyHtml body createdAt system resolvable resolved url author{username avatarUrl}
 ${issue ? '' : 'position{newPath oldPath newLine oldLine diffRefs{headSha}}'}
 awardEmoji(first:100){nodes{name user{username}}}
 }}}}}}}`
  const [me, reactions] = await Promise.all([viewer(), awards(path)])
  const base = r.web_url.split('/-/')[0]
  const threads: Thread[] = [],
    timeline: TimelineEntry[] = []
  let before = null,
    item: Raw
  do {
    item = (await graphql(query, { repo, iid: String(n), before })).project.item
    if (!item) throw Error('GitLab item unavailable')
    for (const d of item.discussions.nodes) {
      const first = d.notes.nodes[0]
      if (!first) continue
      const comments = d.notes.nodes.map((note: Raw) => {
        const awards: Raw[] = note.awardEmoji.nodes
        return {
          id: note.id.split('/').pop(),
          author: actor({ ...note.author, avatar_url: note.author?.avatarUrl }),
          body: html(note.bodyHtml, base),
          createdAt: note.createdAt,
          url: note.url,
          reactions: Object.entries(emoji).flatMap(([content, name]) => {
            const group = awards.filter((a) => a.name === name)
            return group.length
              ? [{ content, count: group.length, mine: group.some((a) => a.user?.username === me.username) }]
              : []
          })
        }
      })
      const c = comments[0]
      if (first.system)
        timeline.push({
          kind: 'event',
          id: c.id,
          tone: 'muted',
          actor: c.author.login,
          text: first.body,
          createdAt: c.createdAt,
          label: null,
          link: null
        })
      else if (!issue && first.resolvable) {
        const p = first.position
        const thread: Thread = {
          id: d.id.split('/').pop(),
          path: p?.newPath ?? p?.oldPath ?? 'Discussion',
          oldSide: p?.newLine == null,
          line: p?.newLine ?? p?.oldLine ?? null,
          isResolved: first.resolved,
          isOutdated: !!p?.diffRefs?.headSha && p.diffRefs.headSha !== r.sha,
          diffHunk: '',
          comments
        }
        threads.push(thread)
        timeline.push({ ...c, kind: 'review', body: '', reactions: [], state: 'COMMENTED', threads: [thread] })
      } else for (const comment of comments) timeline.push({ ...comment, kind: 'comment' })
    }
    const info = item.discussions.pageInfo
    before = info.hasPreviousPage ? info.startCursor : null
  } while (before)
  timeline.sort((a, b) => ('createdAt' in a ? a.createdAt : '').localeCompare('createdAt' in b ? b.createdAt : ''))
  threads.sort((a, b) => Number(a.isResolved) - Number(b.isResolved))
  return {
    id: 'root:' + r.id,
    number: n,
    repo,
    title: r.title,
    url: r.web_url,
    createdAt: r.created_at,
    author: actor(r.author),
    body: html(r.description_html, base),
    assignees: r.assignees.map(actor),
    labels: item.labels.nodes.map((l: Raw) => ({ name: l.title, color: l.color.replace('#', '') })),
    reactions,
    timeline,
    threads,
    permissions: item.userPermissions
  }
}
