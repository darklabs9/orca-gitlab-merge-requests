import type { Inbox, InboxItem, InboxSection, ListKind, PullState, RepoPulls } from '../protocol.ts'
import { git, run } from './exec.ts'
import { graphql, host, slugOf, linked, listPage, viewer, project, api, pathOf, type Raw } from './gitlab.ts'
import type { OrcaWorkspaces, Project, WorktreeRow } from './workspace.ts'

// REST list results omit CI. One GraphQL request per project supplies all visible rows.
async function statusRows(rows: Raw[], kind: ListKind, byRepo: Map<string, Repo>) {
  const items = rows.map((r) => itemOf(r, kind, byRepo))
  if (kind === 'issue') return items
  const projects = [...new Set(items.map((i) => i.repo))]
  let index = 0
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (index < projects.length) {
        const repo = projects[index++]
        const group = items.filter((i) => i.repo === repo)
        const query =
          'query($repo:ID!,$iids:[String!]){project(fullPath:$repo){mergeRequests(iids:$iids){nodes{iid headPipeline{status} approved}}}}'
        const data = await graphql(query, { repo, iids: group.map((i) => String(i.number)) }).catch(() => null)
        for (const mr of data?.project?.mergeRequests.nodes ?? []) {
          const item = group.find((i) => i.number === Number(mr.iid))
          if (!item) continue
          const status = mr.headPipeline?.status
          item.checks =
            status === 'SUCCESS'
              ? 'success'
              : status === 'FAILED'
                ? 'failure'
                : ['RUNNING', 'PENDING', 'PREPARING', 'CREATED', 'WAITING_FOR_RESOURCE'].includes(status)
                  ? 'pending'
                  : 'none'
          if (mr.approved && !item.reviewDecision) item.reviewDecision = 'APPROVED'
        }
      }
    })
  )
  return items
}
function itemOf(r: Raw, kind: ListKind, byRepo: Map<string, Repo>): InboxItem {
  const base = linked(r, kind)

  return {
    ...base,
    url: r.web_url,
    author: r.author.username,
    updatedAt: r.updated_at,
    comments: r.user_notes_count,
    isDraft: !!r.draft,
    headRefName: r.source_branch ?? null,
    sameRepo: kind === 'pr' && r.source_project_id === r.target_project_id,
    checks: 'none',
    reviewDecision: r.detailed_merge_status === 'requested_changes' ? 'CHANGES_REQUESTED' : null,
    inOrca: byRepo.has(base.repo.toLowerCase())
  }
}
type Repo = Project

/** Orca repos by the GitLab repository their origin points at; remotes rarely change, so this is cached. */
function repoIndex(orca: OrcaWorkspaces) {
  let cached: { at: number; byRepo: Map<string, Repo> } | null = null
  return async function byRepo(): Promise<Map<string, Repo>> {
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.byRepo
    const map = new Map<string, Repo>()
    await Promise.all(
      (await orca.projects())
        .filter((repo) => repo.kind === 'git')
        .map(async (repo) => {
          const remote = await git(repo.path, 'remote', 'get-url', 'origin')
          const slug = remote ? slugOf(remote, await host()) : null
          if (slug && !map.has(slug)) map.set(slug, repo)
        })
    )
    cached = { at: Date.now(), byRepo: map }
    return map
  }
}

/** No host method creates a worktree on a given branch tied to a merge request, so the CLI does. */
async function orcaCli(args: string[]): Promise<void> {
  await run('orca', [...args, '--json'], { timeoutMs: 120_000 })
}

export function inbox(orca: OrcaWorkspaces) {
  const repos = repoIndex(orca)

  /** GitLab search takes seconds: the last answer is served at once and refreshed behind it. */
  const FRESH_MS = 30_000
  let last: { at: number; inbox: Inbox } | null = null
  let inflight: Promise<Inbox> | null = null
  const refresh = () => {
    inflight ??= fetchInbox()
      .then((inbox) => {
        last = { at: Date.now(), inbox }
        return inbox
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  async function read(force: boolean): Promise<Inbox> {
    if (!last || force) return refresh()
    if (Date.now() - last.at > FRESH_MS) void refresh().catch(() => undefined)
    return last.inbox
  }

  async function fetchInbox(): Promise<Inbox> {
    const [user, server, byRepo] = await Promise.all([viewer(), host(), repos().catch(() => new Map<string, Repo>())])
    async function section(kind: ListKind, filter: string): Promise<InboxSection> {
      const query =
        (kind === 'pr' ? 'merge_requests' : 'issues') + '?state=opened&order_by=updated_at&scope=all&' + filter
      const { rows, total } = await listPage(query, 50)
      return { total, items: await statusRows(rows, kind, byRepo), viewAllUrl: `https://${server}/dashboard/${query}` }
    }
    const [review, mine, issues] = await Promise.all([
      section('pr', 'reviewer_id=' + user.id),
      section('pr', 'author_id=' + user.id),
      section('issue', 'assignee_id=' + user.id)
    ])
    return { login: user.username, review, mine, issues }
  }
  async function list(repo: string, state: PullState, kind: ListKind): Promise<RepoPulls> {
    const resource = kind === 'pr' ? 'merge_requests' : 'issues'
    const get = (filter: string) =>
      listPage(
        project(repo) + '/' + resource + '?scope=all&order_by=updated_at&state=' + filter,
        (filter === 'opened') === (state === 'open') ? 50 : 1
      )
    const [open, closed, merged, server, byRepo] = await Promise.all([
      get('opened'),
      get('closed'),
      kind === 'pr' ? get('merged') : { rows: [], total: 0 },
      host(),
      repos().catch(() => new Map<string, Repo>())
    ])
    const rows =
      state === 'open'
        ? open.rows
        : [...closed.rows, ...merged.rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 50)
    return {
      open: open.total,
      closed: closed.total + merged.total,
      items: await statusRows(rows, kind, byRepo),
      viewAllUrl: `https://${server}/${repo}/-/${resource}?state=${state === 'open' ? 'opened' : kind === 'pr' ? 'all' : 'closed'}`
    }
  }
  /** The worktree on a MR's head branch, among those of a repository Orca knows. */
  async function worktreeOn(repo: Repo, headRefName: string): Promise<WorktreeRow | null> {
    for (const tree of (await orca.worktrees()).filter((t) => t.repoId === repo.id)) {
      const branch = tree.branch.replace(/^refs\/heads\//, '')
      // a local name that differs still tracks the MR's head through its upstream
      const tracked = branch
        ? (await git(tree.path, 'config', '--get', `branch.${branch}.merge`))?.replace(/^refs\/heads\//, '')
        : null
      if (branch === headRefName || tracked === headRefName) return tree
    }
    return null
  }

  /** The folder of the worktree on a MR's branch, when Orca has one. */
  async function worktreeOf(repoSlug: string, headRefName: string): Promise<string | null> {
    const repo = (await repos()).get(repoSlug.toLowerCase())
    return repo ? ((await worktreeOn(repo, headRefName))?.path ?? null) : null
  }

  /** The branch to check out, as GitLab names it: the panel's word is not enough to run git with. */
  async function headOf(repoSlug: string, number: number): Promise<string> {
    const pr = await api(pathOf(repoSlug, number))
    // a fork's branch is not on origin: a branch of the same name there would be other code
    if (pr.source_project_id !== pr.target_project_id) {
      throw new Error(`!${number} comes from a fork. Check it out with glab mr checkout ${number} -R ${repoSlug}.`)
    }
    if (pr.source_branch.startsWith('-')) throw new Error(`!${number} has a branch name git would read as an option.`)
    return pr.source_branch
  }

  /** The worktree already on the MR's branch, else a new worktree that checks the head branch out. */
  async function open(repoSlug: string, number: number): Promise<{ message: string }> {
    const repo = (await repos()).get(repoSlug.toLowerCase())
    if (!repo) throw new Error(`${repoSlug} is not a repository in Orca on this machine.`)

    // a fork's branch can share a name with a local one, so even finding a worktree waits for GitLab
    const head = await headOf(repoSlug, number)
    const tree = await worktreeOn(repo, head)
    if (tree) {
      await orca.revealWorktree(tree, `MR !${number}`)
      return { message: `Opened ${tree.displayName}` }
    }

    // forced like origin's own refspec: a rebased merge request moves its branch backwards
    await run('git', ['-C', repo.path, 'fetch', 'origin', `+refs/heads/${head}:refs/remotes/origin/${head}`], {
      timeoutMs: 60_000
    })
    await orcaCli([
      'worktree',
      'create',
      '--repo',
      `path:${repo.path}`,
      '--name',
      `review-${number}`,
      '--branch',
      head,
      '--base-branch',
      `origin/${head}`,
      '--activate'
    ])
    return { message: `Checked out !${number} in a new worktree` }
  }

  return { read, open, list, worktreeOf }
}
