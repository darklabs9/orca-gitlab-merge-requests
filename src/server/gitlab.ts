import { run, CommandError } from './exec.ts'
import type { LinkedItem, Actor, Reaction } from '../protocol.ts'
export type Raw = Record<string, any>
let selected: Promise<string> | undefined
export function host() {
  return (selected ??= (
    process.env.GITLAB_HOST ? Promise.resolve(process.env.GITLAB_HOST) : run('glab', ['config', 'get', 'host'])
  ).then((value) => {
    const name = value
      .trim()
      .replace(/^https:\/\//, '')
      .replace(/\/$/, '')
      .toLowerCase()
    if (!/^[a-z0-9][a-z0-9.-]*(?::\d+)?$/.test(name)) throw Error('Set the glab host to your GitLab hostname.')
    return name
  }))
}
export function slugOf(remote: string, server: string) {
  try {
    const url = new URL(remote.trim().replace(/^git@([^:]+):/, 'ssh://git@$1/'))
    if (!['https:', 'ssh:', 'http:'].includes(url.protocol) || url.host !== server) return null
    const slug = url.pathname
      .slice(1)
      .replace(/\/$/, '')
      .replace(/\.git$/, '')
    project(slug)
    return slug.toLowerCase()
  } catch {
    return null
  }
}
export function project(repo: string) {
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(repo) || repo.split('/').some((p) => p === '.' || p === '..'))
    throw Error('Invalid GitLab project')
  return 'projects/' + encodeURIComponent(repo)
}
export function id(n: unknown) {
  if (!/^[1-9]\d*$/.test(String(n))) throw Error('Invalid GitLab ID')
  return String(n)
}
export const pathOf = (repo: string, n: number, kind: LinkedItem['kind'] = 'pr') =>
  project(repo) + (kind === 'pr' ? '/merge_requests/' : '/issues/') + id(n)
let retry = 0
export async function request(path: string, method = 'GET', body?: Raw, headers = false) {
  if (Date.now() < retry) throw Error('GitLab rate limit reached. Retry in one minute.')
  try {
    return await run(
      'glab',
      [
        'api',
        '--hostname',
        await host(),
        '-X',
        method,
        ...(headers ? ['--include'] : []),
        ...(body ? ['--input', '-'] : []),
        path
      ],
      body ? { input: JSON.stringify(body) } : {}
    )
  } catch (e) {
    if (e instanceof CommandError && e.missing) throw Error('Install glab and run glab auth login --hostname HOST.')
    if (/429|rate limit/i.test(String(e))) retry = Date.now() + 60000
    if (/401|unauthorized/i.test(String(e))) throw Error('Run glab auth login --hostname ' + (await host()))
    throw e
  }
}
export async function api(path: string, method = 'GET', body?: Raw): Promise<Raw> {
  const out = await request(path, method, body)
  return out.trim() ? JSON.parse(out) : {}
}
export async function listPage(path: string, size = 100, page = 1) {
  const out = await request(
    path + (path.includes('?') ? '&' : '?') + 'per_page=' + size + '&page=' + page,
    'GET',
    undefined,
    true
  )
  const split = /\r?\n\r?\n/.exec(out)
  if (!split) throw Error('Missing GitLab response headers')
  const rows: Raw[] = JSON.parse(out.slice(split.index + split[0].length))
  const headers = out.slice(0, split.index)
  return {
    rows,
    total: Number(/^x-total:\s*(\d+)/im.exec(headers)?.[1] ?? rows.length),
    more: /^x-next-page:\s*\d+/im.test(headers) || /rel="next"/.test(headers)
  }
}
export async function pages(path: string, limit = 300) {
  const all: Raw[] = []
  for (let page = 1; ; page++) {
    const { rows, more } = await listPage(path, 100, page)
    all.push(...rows)
    if (!more || all.length >= limit) return all.slice(0, limit)
  }
}
export const actor = (u?: Raw): Actor => ({ login: u?.username ?? 'ghost', avatarUrl: u?.avatar_url ?? null })
export function linked(r: Raw, kind: LinkedItem['kind']): LinkedItem {
  return {
    kind,
    repo: r.web_url.split('/-/')[0].split('/').slice(3).join('/'),
    number: r.iid,
    title: r.title,
    state: r.state === 'merged' ? 'MERGED' : r.state === 'closed' ? 'CLOSED' : 'OPEN',
    isDraft: !!r.draft,
    stateReason: null
  }
}
export const emoji: Record<string, string> = {
  THUMBS_UP: 'thumbsup',
  THUMBS_DOWN: 'thumbsdown',
  LAUGH: 'laughing',
  HOORAY: 'tada',
  CONFUSED: 'confused',
  HEART: 'heart',
  ROCKET: 'rocket',
  EYES: 'eyes'
}
export async function awards(path: string): Promise<Reaction[]> {
  const [rows, user] = await Promise.all([pages(path + '/award_emoji'), viewer()])
  return Object.entries(emoji).flatMap(([content, name]) => {
    const matches = rows.filter((x) => x.name === name)
    return matches.length ? [{ content, count: matches.length, mine: matches.some((x) => x.user.id === user.id) }] : []
  })
}
let me: Promise<Raw> | undefined
export const viewer = () =>
  (me ??= api('user').catch((e) => {
    me = undefined
    throw e
  }))
export async function graphql(query: string, variables: Raw) {
  const r = await api('graphql', 'POST', { query, variables })
  if (r.errors?.length) throw Error(r.errors[0].message)
  return r.data
}
