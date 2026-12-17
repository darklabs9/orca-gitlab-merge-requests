import { api, pages, project, pathOf, linked, actor, type Raw } from './gitlab.ts'
import { conversation } from './conversation.ts'
import type { PullRequest, ChangedFile, Check, MergeMethod, Commit } from '../protocol.ts'
import { parsePatch } from '../ui/patch.ts'
export function excerpt(patch: string, line: number, oldSide = false) {
  const rows = parsePatch(patch)
  const end = rows.findIndex((row) => row.kind !== 'hunk' && (oldSide ? row.oldLine : row.newLine) === line)
  if (end < 0) return ''
  let start = end
  while (start > 0 && rows[start]?.kind !== 'hunk') start--
  return patch
    .split('\n')
    .slice(Math.max(0, start), end + 1)
    .join('\n')
}
export async function diffs(path: string) {
  const rows = await pages(path + '/diffs', 301)
  return rows.map((f) => {
    const patch: string = f.diff ?? ''
    return {
      filename: f.new_path,
      previousFilename: f.renamed_file ? f.old_path : null,
      status: f.new_file ? 'added' : f.deleted_file ? 'removed' : f.renamed_file ? 'renamed' : 'modified',
      additions: (patch.match(/^\+/gm) ?? []).length,
      deletions: (patch.match(/^-/gm) ?? []).length,
      hasPatch: !!patch,
      patch: patch || null
    }
  })
}
export function fileStore() {
  const cache = new Map<string, ReturnType<typeof diffs>>()
  return {
    async list(repo: string, n: number) {
      const path = pathOf(repo, n)
      const data = diffs(path)
      cache.set(path, data)
      if (cache.size > 12) cache.delete(cache.keys().next().value!)
      const rows = await data
      return { files: rows.slice(0, 300).map(({ patch, ...file }): ChangedFile => file), truncated: rows.length > 300 }
    },
    async patch(repo: string, n: number, filename: string) {
      const path = pathOf(repo, n)
      const rows = await (cache.get(path) ?? diffs(path))
      return { patch: rows.find((r) => r.filename === filename)?.patch ?? null }
    }
  }
}
const statuses: Record<string, Check['status']> = {
  success: 'success',
  failed: 'failure',
  canceled: 'cancelled',
  skipped: 'skipped',
  manual: 'neutral',
  created: 'queued'
}
export async function checksOf(r: Raw): Promise<Check[]> {
  const p = r.head_pipeline
  if (!p) return []
  const jobs = await pages('projects/' + p.project_id + '/pipelines/' + p.id + '/jobs').catch(() => [])
  const checks: Check[] = jobs.map((j) => ({
    name: j.name,
    workflow: j.stage,
    status: j.allow_failure && j.status === 'failed' ? 'neutral' : (statuses[j.status] ?? 'pending'),
    url: j.web_url,
    description: j.failure_reason ?? null
  }))
  if (!jobs.length || (p.status === 'failed' && !checks.some((c) => c.status === 'failure')))
    checks.unshift({
      name: 'Pipeline #' + p.id,
      workflow: null,
      status: statuses[p.status] ?? 'pending',
      url: p.web_url,
      description: null
    })
  return checks
}
export function mergeState(r: Raw) {
  const status = r.detailed_merge_status
  return {
    mergeable: r.has_conflicts
      ? 'CONFLICTING'
      : ['checking', 'unchecked', 'preparing'].includes(status)
        ? 'UNKNOWN'
        : 'MERGEABLE',
    mergeStateStatus:
      status === 'mergeable' && r.user?.can_merge
        ? 'CLEAN'
        : status === 'need_rebase'
          ? 'BEHIND'
          : status === 'checking'
            ? 'UNKNOWN'
            : 'BLOCKED'
  }
}
export async function fetchPullRequest(repo: string, number: number) {
  const path = pathOf(repo, number)
  const r = await api(path + '?render_html=true')
  const [common, settings, approval, checks, files, commits, issues] = await Promise.all([
    conversation(repo, number, r, path),
    api(project(repo)),
    api(path + '/approvals'),
    checksOf(r),
    diffs(path),
    pages(path + '/commits'),
    pages(path + '/closes_issues')
  ])
  const { permissions, ...base } = common
  for (const thread of base.threads) {
    if (!thread.line || thread.isOutdated) continue
    const patch = files.find((f) => f.filename === thread.path)?.patch
    if (patch) thread.diffHunk = excerpt(patch, thread.line, thread.oldSide)
  }
  const approved: string[] = approval.approved_by.map((a: Raw) => a.user.username)
  const reviewers: string[] = [...new Set<string>([...r.reviewers.map((u: Raw) => u.username), ...approved])]
  const methods: MergeMethod[] =
    settings.squash_option === 'always'
      ? ['SQUASH']
      : settings.squash_option === 'never'
        ? ['MERGE']
        : ['MERGE', 'SQUASH']
  const method = r.squash && methods.includes('SQUASH') ? 'SQUASH' : methods[0]!
  const history: Commit[] = commits.reverse().map((c) => ({
    oid: c.id,
    short: c.short_id,
    message: c.message,
    date: c.committed_date,
    url: c.web_url,
    author: actor({ username: c.author_name })
  }))
  if (history.length) base.timeline.unshift({ kind: 'commits', id: 'commits', commits: history })
  const page: PullRequest = {
    ...base,
    ...mergeState(r),
    state: linked(r, 'pr').state,
    isDraft: r.draft,
    baseRefName: r.target_branch,
    headRefName: r.source_branch,
    headOid: r.sha,
    additions: files.reduce((s, f) => s + f.additions, 0),
    deletions: files.reduce((s, f) => s + f.deletions, 0),
    changedFiles: Number(r.changes_count) || files.length,
    commitCount: commits.length,
    reviewDecision:
      r.detailed_merge_status === 'requested_changes'
        ? 'CHANGES_REQUESTED'
        : approval.approvals_left > 0
          ? 'REVIEW_REQUIRED'
          : approved.length
            ? 'APPROVED'
            : null,
    viewerCanUpdate: permissions.updateMergeRequest,
    viewerCanMergeAsAdmin: false,
    autoMerge: r.merge_when_pipeline_succeeds ? { method, by: null } : null,
    mergedAt: r.merged_at,
    mergedBy: r.merge_user?.username ?? null,
    reviewers: reviewers.map((name) => ({ name, state: approved.includes(name) ? 'APPROVED' : 'REQUESTED' })),
    checks,
    mergeMethods: methods,
    defaultMergeMethod: method,
    autoMergeAllowed: !!r.user?.can_merge,
    closingIssues: issues.map((i) => linked(i, 'issue')),
    partial: false
  }
  return { page, raw: r }
}
