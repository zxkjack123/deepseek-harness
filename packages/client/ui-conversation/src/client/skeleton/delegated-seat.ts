/**
 * Elect a delegated descendant's pending interaction into the owning Session's
 * composer seat. A subagent Session has no Conversation panel of its own, so the
 * only surface that can offer its pending question is the Session that
 * delegated it.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Session rows keyed by identity; only the delegation edge is read here. */
export type DelegationRows = Readonly<Record<SessionId, { readonly parentId?: SessionId }>>

/**
 * Session notices narrowed to the fact this election reads. The carrier stays
 * structural here so the election does not depend on one UI domain's notices.
 */
export type PendingNotices = ReadonlyMap<
  SessionId,
  { readonly pendingInteraction: object | undefined }
>

/**
 * First delegated descendant of one Session with something pending.
 * @param sessionId - Session whose subtree is inspected.
 * @param rows - Session rows carrying the delegation edge.
 * @param notices - current Session notices of each Session.
 * @returns the descendant identity, or undefined when the subtree holds nothing pending.
 */
export function delegatedPendingSessionId(
  sessionId: SessionId | undefined,
  rows: DelegationRows,
  notices: PendingNotices,
): SessionId | undefined {
  if (sessionId === undefined) return undefined
  const children = new Map<SessionId, SessionId[]>()
  for (const [id, row] of Object.entries(rows)) {
    if (row.parentId === undefined) continue
    const list = children.get(row.parentId) ?? []
    list.push(id as SessionId)
    children.set(row.parentId, list)
  }
  const queue = [...children.get(sessionId) ?? []]
  while (queue.length > 0) {
    const id = queue.shift() as SessionId
    if (notices.get(id)?.pendingInteraction !== undefined) return id
    queue.push(...children.get(id) ?? [])
  }
  return undefined
}
