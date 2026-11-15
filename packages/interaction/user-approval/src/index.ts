/**
 * Service Definition for the approval capability seam, covering requests, cancellation, audit, and per-session policy. Missing
 * answerers fail closed; grants apply only to the requested action.
 * @module @deepseek-ai/dsh-user-approval
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'user-approval': { kind: 'user-approval' } & ContextFormed
  }
}

import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/cordis' {
  interface Context {
    approval: ApprovalService
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The session's approval policy was switched — log-only, durable,
     * replayable, never in the model transcript (the model learns the policy
     * from the runtime-context snapshot and live switch notices). The LAST
     * such event is the session's override.
     * `source: 'delegation'` marks an override seeded into a child; an absent
     * source is a runtime switch.
     */
    'approval/policy': {
      policy: ApprovalPolicy
      /** Marks an override seeded into a child at delegation. */
      source?: 'delegation'
    }
  }
}

import { ApprovalRequestId } from './types.ts'
import type { ApprovalDecision, ApprovalOutcome, ApprovalRequestEvent, PendingApprovalView } from './types.ts'

export { ApprovalRequestId } from './types.ts'
export type { ApprovalDecision, ApprovalOutcome, PendingApprovalView } from './types.ts'

/** Every {@link ApprovalOutcome}, for runtime normalization of answerer returns. */
const OUTCOMES: readonly ApprovalOutcome[] = ['allowed-once', 'rejected', 'cancelled', 'unavailable']
/** Every {@link ApprovalDecision}, for runtime normalization of a late answer's wire value. */
const DECISIONS: readonly ApprovalDecision[] = ['allowed-once', 'rejected']

/**
 * A session's approval policy — what happens to an {@link ApprovalService}
 * ask BEFORE any interactive answerer sees it:
 *
 * - `'ask'` (the default) — delegate to the composed answerers; with none
 *   composed the chain falls through to the fail-closed `'unavailable'`.
 * - `'never'` — never prompt anyone: every ask resolves `'rejected'`
 *   deterministically. The strict headless stance (CI, unattended runs) and
 *   the policy whose outcome is knowable without asking.
 */
export type ApprovalPolicy = 'ask' | 'never'

/** Every {@link ApprovalPolicy}, for option advertisement and runtime validation of untrusted policy strings. */
export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never']

/** Model-facing statement for the deterministic `'never'` policy. */
const NEVER_SENTENCE = 'Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set `sandbox_permissions`).'
/** Model-facing statement for an interactive policy that may still fail closed. */
const ASK_SENTENCE = 'Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.'
/** Model-facing policy names in switch notices; a bare `never` reads as "approval is never granted". */
const POLICY_NOTICE_NAMES: Readonly<Record<ApprovalPolicy, string>> = {
  ask: 'ask the user for approval',
  never: 'never ask the user for approval',
}

interface ApprovalState {
  policy: ApprovalPolicy | null
  // Mirrors AgentRegistry's turn enclosure without requiring an agent registry.
  turnOpen: boolean
  /**
   * Requests whose `approval/decided` has not been folded yet, in ask order.
   * A pending ask outlives a turn boundary: only its own decision clears it.
   */
  active: PendingApprovalView[]
}

/** Persisted/wire form of one active approval request. */
const pendingApprovalSchema: zod.ZodType<PendingApprovalView> = zod.object({
  id: zod.string().min(1).transform(value => ApprovalRequestId(value)),
  toolName: zod.string(),
  callId: zod.string().min(1).transform(ToolCallId).optional(),
  reason: zod.string().optional(),
}).strict().transform((request): PendingApprovalView => ({
  id: request.id,
  toolName: request.toolName,
  ...request.callId === undefined ? {} : { callId: request.callId },
  ...request.reason === undefined ? {} : { reason: request.reason },
}))

const approvalStateDefinition = {
  key: 'approvalState',
  stateVersion: 2,
  stateSchema: zod.object({
    policy: zod.enum(['ask', 'never']).nullable(),
    turnOpen: zod.boolean(),
    active: zod.array(pendingApprovalSchema),
  }),
  init: (): ApprovalState => ({ policy: null, turnOpen: false, active: [] }),
  apply(state: ApprovalState, event: SessionEvent): ApprovalState {
    switch (event.type) {
      case 'approval/policy':
        return state.policy === event.data.policy ? state : { ...state, policy: event.data.policy }
      case 'approval/asked': {
        const active = pendingViewOf(event.data.id, event.data)
        if (state.active.some(request => request.id === active.id)) return state
        return { ...state, active: [...state.active, active] }
      }
      case 'approval/decided': {
        if (!state.active.some(request => request.id === event.data.id)) return state
        return { ...state, active: state.active.filter(request => request.id !== event.data.id) }
      }
      case 'turn/start':
        return state.turnOpen ? state : { ...state, turnOpen: true }
      case 'turn/end':
        return state.turnOpen ? { ...state, turnOpen: false } : state
      default:
        return state
    }
  },
  wire: {
    viewSchema: zod.array(pendingApprovalSchema),
    view: (state: ApprovalState) => state.active,
    // A list row renders no approval prompt and `reason` is unbounded asker text.
    summary: false,
  },
} satisfies ProjectionDefinition<'approvalState', ApprovalState>

/**
 * Build the published form of one ask, omitting absent optional fields so a
 * replay of the same event yields an equal value.
 * @param id - the ask's audit identity.
 * @param asked - the optional fields the asker supplied.
 * @returns the request as every Client reads it.
 */
function pendingViewOf(
  id: ApprovalRequestId,
  asked: { readonly toolName: string; readonly callId?: ApprovalRequestEvent['callId']; readonly reason?: string },
): PendingApprovalView {
  return {
    id,
    toolName: asked.toolName,
    ...asked.callId === undefined ? {} : { callId: asked.callId },
    ...asked.reason === undefined ? {} : { reason: asked.reason },
  }
}

/**
 * One in-flight decision: the request identity, its owning Session, and the
 * one settlement that both the live waterfall and a late answer race for.
 */
interface PendingDecision {
  readonly id: ApprovalRequestId
  readonly session: Session
  /** Request-scoped lifetime handed to answerers; aborted when the decision settles. */
  readonly lifetime: AbortController
  readonly outcome: Promise<ApprovalOutcome>
  readonly resolve: (outcome: ApprovalOutcome) => void
  /** Set by the first settlement; later answers are refused. */
  answered: boolean
}

/**
 * Append the sole durable representation of a session policy override. Invalid
 * values throw before the log changes; projected state follows the committed record.
 * @param session - the session the override belongs to.
 * @param policy - the policy in effect until the next switch.
 */
export function setApprovalPolicy(session: Session, policy: ApprovalPolicy): void {
  if (!APPROVAL_POLICIES.includes(policy)) {
    throw new TypeError('approval policy must be one of "ask" or "never"')
  }
  session.append('approval/policy', { policy })
}

/**
 * Readonly same-process permission question. `callId` links to an already
 * presented tool call, so arguments are not duplicated here.
 */
export interface ApprovalRequest extends ApprovalRequestEvent {
  /**
   * The agent on whose behalf the question is asked. Routes the question (a
   * UI answerer only answers for agents it owns) and receives the audit
   * events on its session log.
   */
  readonly agent: Agent
  /** The tool the question is about (presentation and audit). */
  readonly toolName: string
  /**
   * The exact tool call being decided, when the asker has one — lets a UI
   * attach the prompt to the tool call it already streamed.
   */
  readonly callId?: ToolCallId
  /** The asker's human-readable explanation of WHY it is asking. */
  readonly reason?: string
  /**
   * Aborting withdraws the question: the request settles `'cancelled'`
   * immediately and a late answer from a still-pending answerer is discarded.
   */
  readonly signal?: AbortSignal
}

/** Plugin config. All optional — `static Config` supplies the defaults. */
export interface Config {
  /**
   * The deployment's default {@link ApprovalPolicy} for sessions without an
   * `approval/policy` override — `'ask'` delegates to the composed answerers
   * (fail-closed with none); `'never'` auto-rejects every ask without
   * prompting (the deterministic CI/unattended stance).
   */
  readonly policy?: ApprovalPolicy
}

/**
 * Approval service that applies session policy before answerers and logs every
 * ask/outcome pair to the requesting session. It exposes deterministic policy
 * changes to the model through the runtime-context snapshot and switch notices.
 */
export class ApprovalService extends TypertRemoteService {
  static inject = ['sessionProjections', 'sessions']

  static Config: z<Config> = z.object({
    policy: z.union(['ask', 'never'] as const).default('ask'),
  })

  private approvalProjectionHandle!: ProjectionHandle<ApprovalState>
  /**
   * In-flight decisions by audit identity. A Client that rebuilt the request
   * from the projection answers through this map; the live waterfall races it
   * and the first settlement wins. Entries never outnumber concurrent asks.
   */
  private readonly pendings = new Map<ApprovalRequestId, PendingDecision>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'approval')
  }

  protected async [Service.init](): Promise<void> {
    this.approvalProjectionHandle = await this.ctx.sessionProjections.register(approvalStateDefinition)
    // Registration can finish after an unload has started. Do not add effects then.
    if (this.ctx.fiber.uid === null) return

    // A restart keeps only the projection, so every ask without a live request is terminal.
    for (const session of this.ctx.sessions.list()) this.cancelOrphanedAsks(session)
    this.ctx.on('session/created', (session) => {
      // Creation dispatch holds the log read-only; settle a restored ask once it returns.
      if (this.approvalStateOf(session).active.length === 0) return
      void Promise.resolve().then(() => { this.cancelOrphanedAsks(session) }).catch((error: unknown) => {
        this.ctx.logger.warn(`approval: session "${session.id}" orphaned-ask sweep failed: ${String(error)}`)
      })
    })

    const effective = (agent: Agent): ApprovalPolicy => this.policyOf(agent.session)

    // The complete current value travels after retained history, so switching
    // policy does not rewrite the stable system-prompt cache prefix.
    await this.ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'approval:policy',
        order: scope.systemPrompt.getContextOrder('APPROVAL_POLICY'),
        text: (context) => {
          const agent = context.agent
          // A bare assemble() (tests, diagnostics) has no session to state.
          if (agent === undefined) return ''
          const policy = effective(agent)
          return policy === 'never' ? NEVER_SENTENCE : ASK_SENTENCE
        },
      })
    })
  }

  /**
   * Switch one live agent's policy and queue the transition for its next model
   * step. Session initialization uses {@link setApprovalPolicy} directly
   * because there is no previously visible policy to change.
   * @param agent - the live agent whose policy is changing.
   * @param policy - the new effective policy.
   */
  setPolicy(agent: Agent, policy: ApprovalPolicy): void {
    const previous = this.policyOf(agent.session)
    if (previous === policy) return
    setApprovalPolicy(agent.session, policy)
    agent.inject(createUserMessage({
      content: [{
        type: 'text',
        text: `The user changed the approval policy from "${POLICY_NOTICE_NAMES[previous]}" to "${POLICY_NOTICE_NAMES[policy]}".`,
      }],
      source: { kind: 'user-approval' },
    }))
  }

  /**
   * Ask the composed answerers to decide one readonly same-process request.
   * The service reads the request fields, agent, session, and caller signal
   * directly; answerers receive those fields with a request-scoped signal
   * composed with the caller's signal.
   * The request requires an open turn because the audit pair must be enclosed
   * by the durable log's commit/replay boundary; an idle ask rejects before
   * appending anything. The answerer phase always produces an outcome: an
   * aborted signal yields `'cancelled'`, a missing or throwing answerer yields
   * `'unavailable'` (fail closed), and a rogue non-vocabulary return value is
   * normalized to `'unavailable'`. A failure that prevents either audit append
   * from committing still rejects because returning an unlogged decision would
   * violate the pair. Session contains post-commit observer failures, so an
   * authoritative append cannot reject the request or suppress its matching
   * audit event.
   * @param req - the pending decision (agent, tool identity, reason, signal).
   * @returns the closed outcome; `'allowed-once'` is the only grant.
   * @throws when no turn is open or either audit event fails before the session
   *   append commit point.
   */
  async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    const session = req.agent.session
    if (!this.approvalStateOf(session).turnOpen) {
      throw new Error(
        'approval.request() outside an open turn: the approval/asked + approval/decided audit pair '
        + 'must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). '
        + 'Ask from inside the turn that needs the decision.',
      )
    }
    const id = ApprovalRequestId(randomUUID())
    session.append('approval/asked', {
      id,
      toolName: req.toolName,
      ...req.callId !== undefined ? { callId: req.callId } : {},
      ...req.reason !== undefined ? { reason: req.reason } : {},
    })
    const pending = this.openDecision(id, session)
    try {
      const outcome = await this.decide(req, pending)
      session.append('approval/decided', { id, outcome })
      return outcome
    } finally {
      // The id stops being answerable at the same commit that records its outcome.
      this.pendings.delete(id)
    }
  }

  /**
   * Register one in-flight decision before any surface can answer it.
   * @param id - the audit identity just appended.
   * @param session - the Session whose log records the pair.
   * @returns the pending record both answer paths settle.
   */
  private openDecision(id: ApprovalRequestId, session: Session): PendingDecision {
    const completion = Promise.withResolvers<ApprovalOutcome>()
    const pending: PendingDecision = {
      id,
      session,
      lifetime: new AbortController(),
      outcome: completion.promise,
      resolve: completion.resolve,
      answered: false,
    }
    this.pendings.set(id, pending)
    return pending
  }

  /**
   * The session's effective policy: its projected override, else the
   * configured default (the schema already defaulted an omitted policy to
   * `'ask'`; the `??` only narrows the optional-input TYPE).
   * Consumers that must mirror a session's current policy — delegation
   * inheritance among them — read this rather than {@link overrideOf}, which
   * omits the configured default.
   * @param session - the exact accepted session whose policy applies.
   * @returns the policy every ask for this session resolves under right now.
   */
  policyOf(session: Session): ApprovalPolicy {
    return this.overrideOf(session) ?? this.config.policy ?? 'ask'
  }

  /**
   * Read the session override without applying the configured default.
   * @param session - session whose log supplies the override.
   * @returns the last logged policy, or `undefined` without one.
   */
  overrideOf(session: Session): ApprovalPolicy | undefined {
    return this.approvalStateOf(session).policy ?? undefined
  }

  private approvalStateOf(session: Session): ApprovalState {
    return this.approvalProjectionHandle.stateOf(session)
  }

  /**
   * Settle every ask the projection still shows as active while no live request
   * awaits it. A settled ask leaves the projection, so repeating the sweep
   * appends nothing.
   * @param session - Session whose asks may be orphaned.
   */
  private cancelOrphanedAsks(session: Session): void {
    const orphaned = this.approvalStateOf(session).active.filter(request => !this.pendings.has(request.id))
    for (const request of orphaned) this.cancelOrphanedAsk(session, request.id)
  }

  /**
   * Append the terminal decision for one ask that only the projection knows.
   * @param session - Session whose log carries the ask.
   * @param id - the ask's audit identity.
   */
  private cancelOrphanedAsk(session: Session, id: ApprovalRequestId): void {
    if (!this.approvalStateOf(session).active.some(request => request.id === id)) return
    session.append('approval/decided', { id, outcome: 'cancelled' })
  }

  /**
   * Deliver a decision for a request this Client knows from the projection
   * instead of from a live `approval/request` dispatch. The first answer wins:
   * whichever surface settles the request first appends its single
   * `approval/decided`; a later answer is refused with a structured failure
   * instead of a second audit event. An ask the projection still shows but no
   * live dispatch owns is settled `'cancelled'` before the refusal, so it never
   * stays undecided.
   * @param agent - live agent owning the Session the card was restored for.
   * @param id - the `approval/asked` identity shown by the projection.
   * @param decision - the interactive decision the user made.
   * @throws {RemoteError} `approval/bad-outcome` for an outcome a Client may not
   *   send, `approval/not-pending` when no request by that id awaits a decision,
   *   `approval/wrong-session` when the id belongs to another Session, and
   *   `approval/already-answered` when another surface already settled it.
   */
  @Remote
  answerLate(agent: Agent, id: ApprovalRequestId, decision: ApprovalDecision): void {
    if (!DECISIONS.includes(decision)) {
      throw new RemoteError(
        'approval/bad-outcome',
        `approval decision must be "allowed-once" or "rejected", got ${JSON.stringify(decision)}`,
        { outcome: decision },
      )
    }
    const pending = this.pendings.get(id)
    if (pending === undefined) {
      this.cancelOrphanedAsk(agent.session, id)
      throw new RemoteError(
        'approval/not-pending',
        `approval request ${id} is not awaiting a decision`,
        { id },
      )
    }
    if (pending.session !== agent.session) {
      throw new RemoteError(
        'approval/wrong-session',
        `approval request ${id} belongs to another Session`,
        { id },
      )
    }
    if (!this.settle(pending, decision)) {
      throw new RemoteError(
        'approval/already-answered',
        `approval request ${id} was already answered`,
        { id },
      )
    }
  }

  /**
   * Dispatch the waterfall into one pending decision, contained and raced
   * against the request signal and against `answerLate`.
   * Every answerer receives a request-scoped signal composed with the caller's;
   * the service aborts it once this request settles so a prompt that observes
   * only that signal releases when another answerer decides.
   * @param req - the borrowed public request.
   * @param pending - the registered decision this dispatch settles.
   * @returns the normalized closed outcome.
   */
  private async decide(req: ApprovalRequest, pending: PendingDecision): Promise<ApprovalOutcome> {
    const session = pending.session
    const signal = req.signal
    if (signal?.aborted) {
      this.settle(pending, 'cancelled')
      return pending.outcome
    }
    // The 'never' policy is decided HERE, before any dispatch: a listener
    // registered with `prepend: true` after this service mounts would sit
    // ahead of any gate LISTENER, so a listener-shaped gate cannot keep the
    // documented promise that 'never' rejects deterministically regardless
    // of registration order — only the service's own request path can.
    if (this.policyOf(session) === 'never') {
      this.settle(pending, 'rejected')
      return pending.outcome
    }
    // One lifetime per request: an answerer that learns withdrawal only through
    // the dispatched signal releases its prompt once any surface decides.
    const dispatched = {
      ...req,
      requestId: pending.id,
      signal: signal === undefined ? pending.lifetime.signal : AbortSignal.any([signal, pending.lifetime.signal]),
    }
    // Enter the promise chain BEFORE dispatching: a listener that throws
    // SYNCHRONOUSLY (before its first await) must land in the same rejection
    // path as an async one — `Promise.resolve(call())` would let it escape
    // the containment into the caller.
    const answer: Promise<ApprovalOutcome> = Promise.resolve().then(
      () => this.ctx.waterfall(
        scopeTarget(req.agent, req.agent), 'approval/request', dispatched,
        () => Promise.resolve<ApprovalOutcome>('unavailable'),
      ),
    ).then(
      // Normalize a rogue (non-vocabulary) answerer return to the fail-closed
      // outcome instead of leaking it into callers' closed-union switches.
      outcome => OUTCOMES.includes(outcome) ? outcome : 'unavailable',
      // A throwing answerer must fail the QUESTION closed, not the caller's
      // tool call open — the seam contains its callbacks.
      () => 'unavailable',
    )
    void answer.then((outcome) => { this.settle(pending, outcome) })
    if (signal !== undefined) {
      const onAbort = (): void => { this.settle(pending, 'cancelled') }
      signal.addEventListener('abort', onAbort, { once: true })
      void pending.outcome.then(() => { signal.removeEventListener('abort', onAbort) })
    }
    return await pending.outcome
  }

  /**
   * Settle one pending decision exactly once and release its answerers.
   * @param pending - the in-flight decision being settled.
   * @param outcome - the decision the winning surface produced.
   * @returns whether this call settled it; `false` means another answer won.
   */
  private settle(pending: PendingDecision, outcome: ApprovalOutcome): boolean {
    if (pending.answered) return false
    pending.answered = true
    pending.resolve(outcome)
    // The structured reason keeps a late withdrawal distinct from caller cancellation.
    pending.lifetime.abort(new Error('approval request settled'))
    return true
  }
}

export default ApprovalService
