/**
 * The composer seat of a Session that delegated work: a child Session owns no
 * Conversation panel, so the only surface that can offer its pending question
 * is the parent that delegated it.
 */
import { describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import { PendingQuestion } from '../src/client/contract/slots.ts'
import { seatAttribution, seatQuestion } from '../src/client/delegated.ts'

const PARENT = 'parent' as SessionId
const CHILD = 'child' as SessionId
const OTHER = 'other' as SessionId

function question(sessionId: SessionId): PendingQuestion {
  return new PendingQuestion(sessionId, [{ id: 'mode', question: 'Choose a mode' }])
}

/** Card lookup over the cards a Session published, as the registry holds them. */
function published(...cards: readonly PendingQuestion[]): (sessionId: SessionId) => PendingQuestion | undefined {
  return sessionId => cards.find(card => card.sessionId === sessionId)
}

describe('delegated question seat', () => {
  it('offers the pending question of the delegated child', () => {
    const child = question(CHILD)

    expect(seatQuestion(undefined, CHILD, published(child))).toBe(child)
  })

  it('keeps the own question of the Session owning the seat', () => {
    const own = question(PARENT)
    const child = question(CHILD)

    expect(seatQuestion(own as SessionPendingInteraction, CHILD, published(own, child))).toBe(own)
  })

  it('declines when the Session delegated nothing', () => {
    expect(seatQuestion(undefined, undefined, published(question(OTHER)))).toBeNull()
  })

  it('declines when the delegated Session holds no card yet', () => {
    expect(seatQuestion(undefined, CHILD, published())).toBeNull()
  })

  it('declines a pending interaction that is not a question', () => {
    const foreign: SessionPendingInteraction = {
      key: 'approval:1', kind: 'approval', sessionId: PARENT,
    } as SessionPendingInteraction

    expect(seatQuestion(foreign, undefined, published(question(PARENT)))).toBeNull()
  })
})

describe('delegated question attribution', () => {
  it('names the subagent whose question takes the seat', () => {
    expect(seatAttribution(question(CHILD), PARENT, 'dev')).toBe('dev')
  })

  it('does not attribute a question the Session owns', () => {
    expect(seatAttribution(question(PARENT), PARENT, 'dev')).toBeUndefined()
  })

  it('attributes nothing when the delegated Session has no name', () => {
    expect(seatAttribution(question(CHILD), PARENT, undefined)).toBeUndefined()
  })
})
