/** Picking the question a composer seat offers for the Session that delegated it. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import { PendingQuestion } from './contract/slots.ts'

/** Resolve the card one Session published, absent when it holds none. */
export type QuestionLookup = (sessionId: SessionId) => PendingQuestion | undefined

/**
 * Elect the question for one composer seat. A Session always answers with its
 * own pending question; only a seat with no question of its own offers the one
 * waiting on the descendant named by `delegatedSessionId`. That descendant owns
 * no Conversation, so its parent is the only surface that can present it.
 * @param own - pending interaction of the Session owning the seat.
 * @param delegatedSessionId - descendant holding a pending interaction, when known.
 * @param lookup - card resolver for one Session.
 * @returns the card the seat must present, or null to decline.
 */
export function seatQuestion(
  own: SessionPendingInteraction | undefined,
  delegatedSessionId: SessionId | undefined,
  lookup: QuestionLookup,
): PendingQuestion | null {
  if (own instanceof PendingQuestion) return own
  if (delegatedSessionId === undefined) return null
  return lookup(delegatedSessionId) ?? null
}

/**
 * Attribution shown with a seated request. A request the seat's own Session
 * owns needs none; only a request owned by another Session came from a
 * subagent, and naming it keeps the card from being read as this Session's own.
 * @param question - pending question the composer seat presents.
 * @param seat - Session owning the seat.
 * @param delegatedTitle - name of the Session that delegated the work, when known.
 * @returns the name to show, or undefined when the seat shows no attribution.
 */
export function seatAttribution(
  question: PendingQuestion,
  seat: SessionId,
  delegatedTitle: string | undefined,
): string | undefined {
  return question.sessionId === seat ? undefined : delegatedTitle
}
