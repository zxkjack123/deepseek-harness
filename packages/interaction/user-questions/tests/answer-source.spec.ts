import { describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createToolResultMessage,
  type MessageSourceMap,
  type ToolCallId,
  type ToolSchema,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import type { Session as SessionInterface } from '@deepseek-ai/dsh-session'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestionService, { TIMED_WAIT_PARAMETER } from '@deepseek-ai/dsh-user-questions'

async function memoryFixtureContext(): Promise<Context> {
  const fixtureCtx = new Context()
  onTestFinished(() => fixtureCtx.fiber.dispose())
  await fixtureCtx.plugin(MemorySessionDataService)
  return fixtureCtx
}

async function timedContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  return ctx
}

async function stubAgent(id: string): Promise<Agent> {
  const agentId = brandString<SessionId>(id)
  return {
    id: agentId,
    session: await createUnpublishedSession(await memoryFixtureContext(), {
      id: agentId,
      header: {
        version: SESSION_FORMAT_VERSION, id: agentId, createdAt: 0, isSeeded: false,
      },
    }) as SessionInterface,
  } as Agent
}

interface LiveAgent extends Agent {
  steer: ReturnType<typeof vi.fn<(message: UserMessage) => void>>
  queuedMessages: UserMessage[]
}

async function liveAgent(id: string): Promise<LiveAgent> {
  const queuedMessages: UserMessage[] = []
  const steer = vi.fn<(message: UserMessage) => void>((message) => { queuedMessages.push(message) })
  return Object.assign(await stubAgent(id), {
    inbox: { nextTurn: [], nextStep: queuedMessages },
    steer,
    inject: vi.fn(),
    queuedMessages,
  })
}

const callId = brandString<ToolCallId>('ask-answer-source')
const timedQuestions = [{ id: 'scope', question: 'Which scope?', options: [{ label: 'Tool only' }] }]
const timedToolSchema: ToolSchema = {
  name: 'ask_user_question',
  description: 'Ask brief questions.',
  parameters: { type: 'object', properties: { questions: { type: 'array' }, [TIMED_WAIT_PARAMETER]: { type: 'integer' } } },
}

function seedContinuedQuestion(agent: Agent): void {
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('step/start', { turn: 1, step: 1 })
  agent.session.append('request/header', {
    header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, tools: [timedToolSchema] },
    reason: 'initial',
  })
  agent.session.append('tool/call', {
    turn: 1, step: 1, callId, name: 'ask_user_question',
    arguments: JSON.stringify({ questions: timedQuestions }),
  })
  agent.session.append('tool/result', {
    turn: 1, step: 1,
    message: createToolResultMessage({
      callId, content: [{ type: 'text', text: JSON.stringify({ pending: true, callId }) }], isError: false,
    }),
  }, { surfaceOp: 'append' })
}

function remoteInvocation(ctx: Context): RemoteInvocation {
  return {
    request: { namespace: 'userQuestions', method: 'answer', args: {} },
    service: 'userQuestions',
    peer: {
      id: brandString<PeerId>('answer-source-peer'),
      ctx,
      principal: { kind: 'owner' },
      signal: new AbortController().signal,
      interactions: 'answer',
      dispose: async () => {},
    },
    signal: new AbortController().signal,
    uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
}

describe('user-question-reply answerSource', () => {
  it('allows optional answerSource on the persisted reply source type', () => {
    const reply: MessageSourceMap['user-question-reply'] = {
      kind: 'user-question-reply', callId, outcome: 'answered', answerSource: 'remote',
    }
    expect(reply.answerSource).toBe('remote')
    expectTypeOf<MessageSourceMap['user-question-reply']['answerSource']>()
      .toEqualTypeOf<'host' | 'remote' | undefined>()
    expectTypeOf<MessageSourceMap['user-question-reply']>().toMatchTypeOf<{
      kind: 'user-question-reply'
      callId: ToolCallId
      outcome: 'answered'
    }>()
  })

  it('records a direct Host caller as the answer source', async () => {
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = await liveAgent('answer-source-host')
    ctx.agents.enter(agent)
    seedContinuedQuestion(agent)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    expect(ctx.userQuestions.answer(agent, callId, batch)).toBe(true)

    expect(agent.steer).toHaveBeenCalledOnce()
    expect(agent.steer.mock.calls[0]![0].source).toEqual({
      kind: 'user-question-reply', callId, outcome: 'answered', answerSource: 'host',
    })
  })

  it('records a Remote caller as the answer source', async () => {
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = await liveAgent('answer-source-remote')
    ctx.agents.enter(agent)
    seedContinuedQuestion(agent)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    const remoteCtx = ctx.extend({ invocation: remoteInvocation(ctx) })
    expect(remoteCtx.userQuestions.answer(agent, callId, batch)).toBe(true)

    expect(agent.steer).toHaveBeenCalledOnce()
    expect(agent.steer.mock.calls[0]![0].source).toEqual({
      kind: 'user-question-reply', callId, outcome: 'answered', answerSource: 'remote',
    })
  })
})
