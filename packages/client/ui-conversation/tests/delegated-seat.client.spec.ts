/**
 * A delegated subagent owns no Conversation panel, so its pending interaction
 * reaches the user through the Session that delegated it. These cases pin which
 * descendant may take the owning Session's composer seat.
 */
import { describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  delegatedPendingSessionId, type DelegationRows, type PendingNotices,
} from '../src/client/skeleton/delegated-seat.ts'

const PARENT = 'parent' as SessionId
const CHILD = 'child' as SessionId
const GRANDCHILD = 'grandchild' as SessionId
const OTHER = 'other' as SessionId

/** A Session notice holding an opaque pending interaction; the seat only reads its presence. */
function pending(): { pendingInteraction: object } {
  return { pendingInteraction: { key: 'k', kind: 'question', sessionId: CHILD } }
}

function rows(...edges: readonly (readonly [SessionId, SessionId | undefined])[]): DelegationRows {
  return Object.fromEntries(edges.map(([id, parentId]) => [id, parentId === undefined ? {} : { parentId }]))
}

describe('delegatedPendingSessionId', () => {
  it('names the direct child whose interaction is pending', () => {
    const statuses: PendingNotices = new Map([[CHILD, pending()]])
    expect(delegatedPendingSessionId(PARENT, rows([CHILD, PARENT]), statuses)).toBe(CHILD)
  })

  it('reaches a grandchild through the delegated subtree', () => {
    const statuses: PendingNotices = new Map([[GRANDCHILD, pending()]])
    expect(delegatedPendingSessionId(
      PARENT, rows([CHILD, PARENT], [GRANDCHILD, CHILD]), statuses,
    )).toBe(GRANDCHILD)
  })

  it('reports nothing for a parent that never delegated', () => {
    const statuses: PendingNotices = new Map([[CHILD, pending()]])
    expect(delegatedPendingSessionId(PARENT, rows([CHILD, OTHER]), statuses)).toBeUndefined()
  })

  it('ignores the Session owning the seat, which renders its own interaction', () => {
    const statuses: PendingNotices = new Map([[PARENT, pending()]])
    expect(delegatedPendingSessionId(
      PARENT, rows([PARENT, undefined], [CHILD, PARENT]), statuses,
    )).toBeUndefined()
  })

  it('ignores a descendant that is not pending', () => {
    const statuses: PendingNotices = new Map([[CHILD, { pendingInteraction: undefined }]])
    expect(delegatedPendingSessionId(PARENT, rows([CHILD, PARENT]), statuses)).toBeUndefined()
  })

  it('reports nothing without a selected Session', () => {
    const statuses: PendingNotices = new Map([[CHILD, pending()]])
    expect(delegatedPendingSessionId(undefined, rows([CHILD, PARENT]), statuses)).toBeUndefined()
  })
})
