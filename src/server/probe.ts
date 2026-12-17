import type { Probe } from '../protocol.ts'
import { git } from './exec.ts'
import { api, host, slugOf, pathOf, project, type Raw } from './gitlab.ts'
import { mergeState } from './pull-request.ts'
type Light = {
  updatedAt: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  headRefOid: string
  mergeable: string
  mergeStateStatus: string
  rollup: string | null
  fingerprint: string
}

/** How often the panel asks; GitLab is asked only when the last answer has gone stale. */
const PANEL_TICK_MS = 5_000

/** Branches that rarely carry a MR of their own and often share their name with forks' MRs. */
export const DEFAULT_BRANCHES = new Set(['main', 'master', 'develop', 'trunk'])
const NO_PR_MS = 60_000
const IDLE_MS = 60_000
const CHECKS_RUNNING_MS = 15_000
/** GitLab computes mergeability asynchronously, usually within seconds of a push. */
const MERGEABILITY_PENDING_MS = 2_500
const CLOSED_MS = 15 * 60_000

/** How long the last answer stays good, by the state it described. */
function intervalFor(light: Light | null): number {
  if (!light) return NO_PR_MS
  const checksRunning = light.rollup === 'PENDING' || light.rollup === 'EXPECTED'
  if (light.state === 'MERGED') return checksRunning ? IDLE_MS : CLOSED_MS
  if (light.state === 'CLOSED') return CLOSED_MS
  if (light.mergeable === 'UNKNOWN' && !['CLEAN', 'BEHIND', 'BLOCKED'].includes(light.mergeStateStatus)) {
    return MERGEABILITY_PENDING_MS
  }
  return checksRunning ? CHECKS_RUNNING_MS : IDLE_MS
}

type Located = { repo: string; number: number } | { repo: null; reason: string; branch: string | null }

export function lightFrom(r: Raw): Light {
  const rollup = ['running', 'pending', 'created', 'preparing', 'waiting_for_resource'].includes(
    r.head_pipeline?.status
  )
    ? 'PENDING'
    : (r.head_pipeline?.status ?? null)
  const state: Light['state'] = r.state === 'merged' ? 'MERGED' : r.state === 'closed' ? 'CLOSED' : 'OPEN'
  const fields = {
    updatedAt: r.updated_at,
    state,
    isDraft: r.draft,
    headRefOid: r.sha,
    ...mergeState(r),
    status: r.detailed_merge_status,
    rollup,
    pipeline: r.head_pipeline?.id,
    auto: r.merge_when_pipeline_succeeds
  }
  return { ...fields, fingerprint: JSON.stringify(fields) }
}
async function readLight(repo: string, n: number) {
  return lightFrom(await api(pathOf(repo, n)))
}
async function remoteRepo(dir: string) {
  const remote = await git(dir, 'remote', 'get-url', 'origin')
  return remote ? slugOf(remote, await host()) : null
}
async function locate(dir: string): Promise<Located> {
  const repo = await remoteRepo(dir)
  const branch = await git(dir, 'branch', '--show-current')
  if (!repo || !branch)
    return { repo: null, reason: repo ? 'No branch checked out.' : 'No remote on the configured GitLab host.', branch }
  const head = (await git(dir, 'config', '--get', `branch.${branch}.merge`))?.replace(/^refs\/heads\//, '') || branch
  const rows = await api(
    project(repo) + '/merge_requests?scope=all&order_by=updated_at&source_branch=' + encodeURIComponent(head)
  )
  const local = rows.filter((r: Raw) => r.source_project_id === r.target_project_id)
  const mr = local.find((r: Raw) => r.state === 'opened') ?? local[0]
  return mr ? { repo, number: mr.iid } : { repo: null, reason: 'No merge request for this branch.', branch }
}
type Entry = {
  branch: string | null
  /** The remote-tracking ref moves on push, which is when GitLab's view of the MR changes. */
  pushedOid: string | null
  located: Located
  light: Light | null
  checkedAt: number
}

const nextCheck = (light: Light | null, checkedAt: number, now: number) =>
  Math.max(MERGEABILITY_PENDING_MS, Math.min(PANEL_TICK_MS, intervalFor(light) - (now - checkedAt)))

export function prober() {
  const entries = new Map<string, Entry>()
  const picked = new Map<string, { light: Light; checkedAt: number }>()
  /** The last state GitLab gave for each MR, whichever probe read it: the full page is reused while it holds. */
  const lights = new Map<string, Light>()
  const repoOf = remoteRepo

  async function remember(repo: string, number: number): Promise<Light> {
    const value = await readLight(repo, number)
    lights.set(`${repo}#${number}`, value)
    return value
  }

  /** The MR of the branch checked out in `dir`. */
  async function workspace(dir: string, force: boolean, maxAgeMs = Number.POSITIVE_INFINITY): Promise<Probe> {
    const [branch, pushedOid] = await Promise.all([git(dir, 'branch', '--show-current'), git(dir, 'rev-parse', '@{u}')])
    const previous = entries.get(dir)
    const now = Date.now()
    const moved = !previous || previous.branch !== branch
    const pushed = previous !== undefined && previous.pushedOid !== pushedOid
    const due = !previous || now - previous.checkedAt >= Math.min(intervalFor(previous.light), maxAgeMs)

    let entry: Entry

    if (previous && !force && !moved && !pushed && !due) {
      entry = previous
    } else {
      try {
        // the branch's MR is looked up again only when the branch changed or none was found yet
        const located =
          !force && !moved && previous?.located.repo && previous.light?.state === 'OPEN'
            ? previous.located
            : await locate(dir)
        const light = located.repo ? await remember(located.repo, located.number) : null
        entry = { branch, pushedOid, located, light, checkedAt: now }
        entries.set(dir, entry)
      } catch (error) {
        // a failed check waits out the same interval instead of retrying on every tick
        if (previous) entries.set(dir, { ...previous, branch, pushedOid, checkedAt: now })
        throw error
      }
    }

    const nextCheckMs = nextCheck(entry.light, entry.checkedAt, now)
    const { located, light, checkedAt } = entry
    if (located.repo === null) {
      const repo = await repoOf(dir)
      return { status: 'none', reason: located.reason, branch: located.branch ?? branch, repo, nextCheckMs, checkedAt }
    }
    if (!light) {
      return { status: 'none', reason: 'Merge request not found.', branch, repo: located.repo, nextCheckMs, checkedAt }
    }
    return {
      status: 'found',
      repo: located.repo,
      number: located.number,
      fingerprint: light.fingerprint,
      nextCheckMs,
      checkedAt
    }
  }

  /** A MR picked from a list, polled at the same pace as the workspace's own. */
  async function pullRequest(
    repo: string,
    number: number,
    force: boolean,
    maxAgeMs = Number.POSITIVE_INFINITY
  ): Promise<Probe> {
    const key = `${repo}#${number}`
    const previous = picked.get(key)
    const now = Date.now()
    let entry = previous
    if (!entry || force || now - entry.checkedAt >= Math.min(intervalFor(entry.light), maxAgeMs)) {
      entry = { light: await remember(repo, number), checkedAt: now }
      picked.set(key, entry)
    }
    return {
      status: 'found',
      repo,
      number,
      fingerprint: entry.light.fingerprint,
      nextCheckMs: nextCheck(entry.light, entry.checkedAt, now),
      checkedAt: entry.checkedAt
    }
  }

  /** The MR last found for the branch still checked out in `dir`, without asking GitLab. */
  async function known(dir: string): Promise<{ repo: string; number: number } | null> {
    const entry = entries.get(dir)
    if (!entry?.located.repo) return null
    const branch = await git(dir, 'branch', '--show-current')
    return branch === entry.branch ? entry.located : null
  }

  return {
    workspace,
    pullRequest,
    known,
    fingerprintOf: (repo: string, number: number) => lights.get(`${repo}#${number}`)?.fingerprint ?? null,
    isOpen: (repo: string, number: number) => lights.get(`${repo}#${number}`)?.state === 'OPEN'
  }
}
