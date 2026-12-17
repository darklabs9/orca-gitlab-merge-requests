// The merge requests and issues an agent's conversation names, read from what its terminal shows when
// a turn ends: the rendered screen, so a number typed key by key never reads as #1, #10, #107.
// A chat has no screen: its conversation is read instead, as a bot's is.
import type { LinkedItem, Mention } from '../protocol.ts'
import { git, run } from './exec.ts'
import { api, host, slugOf, pathOf, linked } from './gitlab.ts'
import type { OrcaWorkspaces } from './workspace.ts'

export type Ref = Pick<LinkedItem, 'kind' | 'repo' | 'number'>
const keyOf = (r: Ref) => r.repo.toLowerCase() + (r.kind === 'issue' ? '#' : '!') + r.number
export function extractMentions(
  text: string,
  repo: string | null,
  oneDigit = false,
  server = 'gitlab.example.com'
): Ref[] {
  const seen = new Map<string, Ref>()
  const pattern =
    /https?:\/\/([^\s/]+)\/([\w.-]+(?:\/[\w.-]+)*)\/-\/(merge_requests|issues)\/(\d+)|(?<![\w&/#!.-])(?:([\w.-]+(?:\/[\w.-]+)*))?([#!])(\d{1,9})\b(?![-\w])/g
  for (const m of text.matchAll(pattern)) {
    if (m[5] && !m[5].includes('/')) continue
    if (m[1] && m[1].toLowerCase() !== server) continue
    const name = m[2] ?? m[5] ?? repo
    const number = Number(m[4] ?? m[7])
    if (!name || !number || (!oneDigit && !m[5] && m[6] === '#' && number < 10)) continue
    const ref: Ref = { repo: name, number, kind: m[3] === 'merge_requests' || m[6] === '!' ? 'pr' : 'issue' }
    seen.set(keyOf(ref), ref)
  }
  return [...seen.values()]
}
async function resolveAll(refs: Ref[]) {
  const result: (LinkedItem | null)[] = refs.map(() => null)
  let index = 0
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (index < refs.length) {
        const i = index++,
          ref = refs[i]!
        try {
          result[i] = linked(await api(pathOf(ref.repo, ref.number, ref.kind)), ref.kind)
        } catch {}
      }
    })
  )
  return result
}
/** A reference that resolved to nothing is asked again after this long: it may be opened since. */
const MISSING_MS = 10 * 60_000

/** What GitLab says each reference is, asked once and shared by what agents name and what they ask. */
export function referenceBook() {
  const items = new Map<string, { item: LinkedItem | null; at: number }>()
  const repos = new Map<string, string | null>()

  async function repoOf(dir: string): Promise<string | null> {
    if (!repos.has(dir)) {
      const remote = await git(dir, 'remote', 'get-url', 'origin')
      const slug = remote ? slugOf(remote, await host()) : null
      repos.set(dir, slug)
    }
    return repos.get(dir) ?? null
  }

  /** Asks GitLab only for the references not seen before. */
  async function learn(refs: Ref[]): Promise<void> {
    const now = Date.now()
    const unknown = refs.filter((ref) => {
      const known = items.get(keyOf(ref))
      return !known || (!known.item && now - known.at > MISSING_MS)
    })
    if (unknown.length === 0) return
    const resolved = await resolveAll(unknown)
    unknown.forEach((ref, i) => items.set(keyOf(ref), { item: resolved[i] ?? null, at: now }))
  }

  const itemAt = (key: string): LinkedItem | null => items.get(key)?.item ?? null

  /** The references that exist on GitLab, in the order given. */
  async function resolve(refs: Ref[]): Promise<LinkedItem[]> {
    await learn(refs)
    return refs.flatMap((ref) => itemAt(keyOf(ref)) ?? [])
  }

  return { repoOf, learn, itemAt, resolve, host }
}

export type ReferenceBook = ReturnType<typeof referenceBook>

const KEEP = 40

/** Where a workspace's agents talk: the terminals of its folder, and its chats by session. */
/** Where agents speak: `ownRepo` says whether a bare #N names the folder's repository, never in a bot's home. */
export type Place = { key: string; dir: string | null; chats: string[]; ownRepo: boolean }

type ChatEntry = { kind?: string; text?: string }

/** What a chat said, oldest first: its messages and questions, never the tools' own output. */
export function conversationText(entries: ChatEntry[]): string {
  return entries
    .flatMap((entry) => ((entry.kind === 'message' || entry.kind === 'question') && entry.text ? [entry.text] : []))
    .join('\n')
}

/** `orca agent read` gives at most this many of a chat's newest entries. */
const CHAT_ENTRIES = 100

export function mentionStore(book: ReferenceBook, orca: OrcaWorkspaces) {
  /** Per workspace, each reference with when it first showed: the newest lead. */
  const byWorktree = new Map<string, Map<string, number>>()

  /** No host method reads a chat, so `orca agent read` does. */
  async function chatOf(session: string): Promise<string> {
    const out = JSON.parse(
      await run('orca', ['agent', 'read', session, '--limit', String(CHAT_ENTRIES), '--json'], { timeoutMs: 10_000 })
    ) as { result?: { entries?: ChatEntry[] } }
    return conversationText(out.result?.entries ?? [])
  }

  /** Reads what the workspace's terminals show and its chats say now, and returns what they named so far. */
  async function scan({ key, dir, chats, ownRepo }: Place): Promise<Mention[]> {
    // a bot's home or a folder outside Git has no repository: only URLs and owner/repo#N name something there
    const repo = dir && ownRepo ? await book.repoOf(dir) : null
    const rows = dir ? await orca.terminalsIn(dir) : []
    const texts = await Promise.all([
      ...rows.map((row) => orca.screenOf(row.handle).catch(() => '')),
      ...chats.map((session) => chatOf(session).catch(() => ''))
    ])
    const server = await host()
    const refs = texts.flatMap((text) => extractMentions(text, repo, false, server)).slice(-60)
    await book.learn(refs)

    const now = Date.now()
    const seen = byWorktree.get(key) ?? new Map<string, number>()
    // later on screen reads as more recent, so the order holds within one scan
    refs.forEach((ref, i) => {
      if (!seen.has(keyOf(ref))) seen.set(keyOf(ref), now + i)
    })
    const kept = [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, KEEP)
    byWorktree.set(key, new Map(kept))
    return kept.flatMap(([key, seenAt]) => {
      const item = book.itemAt(key)
      return item ? [{ ...item, seenAt }] : []
    })
  }

  return { scan }
}
