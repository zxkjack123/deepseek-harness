/** Host BFF entry and Loader shell for the Remote contribution assembly. */

import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  TypertRemoteEventDispatch,
  TypertRemoteEventInvocation,
  TypertRemoteEventOutcome,
  TypertRemoteEventSource,
} from '@deepseek-ai/dsh-api-gateway'
import { Deque } from '@deepseek-ai/dsh-deque'
import { carrierKeyOf } from '@deepseek-ai/dsh-scope'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { API_REMOTE_FORWARDED_EVENTS } from './remote-events.ts'

// The owner packages' client-safe `./types` exports carry the cordis `Events`
// declarations for every allowlisted event. Pulling them into this face is what
// makes the shape assertion below judge real signatures rather than an empty
// event vocabulary.
import type {} from '@deepseek-ai/dsh-commands/types'
import type {} from '@deepseek-ai/dsh-cordis-host-runner/types'
import type {} from '@deepseek-ai/dsh-credentials/types'
import type {} from '@deepseek-ai/dsh-goal/types'
import type {} from '@deepseek-ai/dsh-llm/types'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-permission-presets/types'
import type {} from '@deepseek-ai/dsh-settings/types'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-web/types'
export type {} from '@deepseek-ai/dsh-api-session-controller/types'

export { API_REMOTE_FORWARDED_EVENTS } from './remote-events.ts'
export type { ApiRemoteForwardedEvent } from './types.ts'

/** Required Host service: the Gateway owns the physical Remote stream mux. */
export const inject = ['typertGateway']

/** Host plugin body registering this application's selected Cordis event source. */
export function apply(ctx: Context): void {
  ctx.effect(
    () => ctx.typertGateway.registerRemoteEvents(remoteEventSource(ctx), { home: homedir() }),
    'api-remotes: forwarded Cordis event source',
  )
}

/** Create the sole queue and listener set consumed by the registered Gateway. */
function remoteEventSource(ctx: Context): TypertRemoteEventSource {
  return (signal) => {
    const queue = new RemoteEventQueue()
    const disposers = API_REMOTE_FORWARDED_EVENTS.map((entry) => {
      const { event, mode } = entry
      if (mode === 'emit') {
        const resources = 'resources' in entry ? entry.resources : undefined
        return ctx.on(event as never, ((...args: unknown[]) => {
          queue.push({ event, args: assertJsonArgs(event, args), ...resources === undefined ? {} : { resources } })
        }) as never)
      }
      return ctx.on(event as never, (function (
        this: unknown,
        request: object,
        next: () => unknown,
      ) {
        const carrierAgent = carrierKeyOf(this)
        if (carrierAgent === undefined) return next()
        const agent = (request as { readonly agent?: Agent }).agent
        if (agent === undefined || agent !== carrierAgent) {
          throw new TypeError(`forwarded scoped event ${JSON.stringify(event)} must carry its Agent directly`)
        }
        return forwardWaterfall(
          queue,
          event,
          request,
          { value: agent.ctx, subject: agent, agentId: agent.id },
          next,
          // `hostAbsentValue` is declared per event; a row that declares one also
          // declares its absent value, and a row without it has no absent value.
          'raceWithHost' in entry
            ? { hostAbsentValue: 'hostAbsentValue' in entry ? entry.hostAbsentValue : undefined }
            : undefined,
        )
      }) as never)
    })
    return queue.iterate(signal, () => {
      for (const dispose of disposers) dispose()
    })
  }
}

/** One pull-driven queue bridging synchronous Cordis listeners to an AsyncIterable. */
class RemoteEventQueue {
  private readonly buffer = new Deque<TypertRemoteEventDispatch>()
  private readonly handovers = new Map<TypertRemoteEventDispatch, (claimed: boolean) => void>()
  private waiter: (() => void) | undefined
  private done = false

  push(frame: TypertRemoteEventDispatch): boolean {
    if (this.done) return false
    this.buffer.pushBack(frame)
    this.waiter?.()
    return true
  }

  /**
   * Resolve once the Gateway has consumed this dispatch and asked for the next
   * frame; false when the queue ends first. A forwarded waterfall that races
   * its Host chain uses this to know the Gateway-installed `dismiss` is
   * available, so a Host decision can withdraw a Client card the Gateway
   * already delivered or was about to deliver.
   * @param dispatch - invocation accepted by {@link push}.
   * @returns whether the Gateway claimed the invocation.
   */
  handover(dispatch: TypertRemoteEventDispatch): Promise<boolean> {
    if (this.done) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => { this.handovers.set(dispatch, resolve) })
  }

  private end(reason: unknown): void {
    if (this.done) return
    this.done = true
    for (const resolve of this.handovers.values()) resolve(false)
    this.handovers.clear()
    while (this.buffer.size > 0) {
      const dispatch = this.buffer.popFront() as TypertRemoteEventDispatch
      if ('context' in dispatch) dispatch.reject(reason)
    }
    this.waiter?.()
  }

  async *iterate(signal: AbortSignal, cleanup: () => void): AsyncGenerator<TypertRemoteEventDispatch> {
    const abort = (): void => { this.end(remoteEventSourceEndReason(signal)) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (true) {
        if (this.done || signal.aborted) return
        while (this.buffer.size > 0) {
          const dispatch = this.buffer.popFront() as TypertRemoteEventDispatch
          yield dispatch
          this.handovers.get(dispatch)?.(true)
          this.handovers.delete(dispatch)
        }
        await new Promise<void>((resolve) => { this.waiter = resolve })
        this.waiter = undefined
      }
    } finally {
      signal.removeEventListener('abort', abort)
      this.end(remoteEventSourceEndReason(signal))
      cleanup()
    }
  }
}

/**
 * Normalize an event-source shutdown for pending Host waterfalls.
 * @param signal - source lifetime whose reason wins after cancellation.
 * @returns the cancellation reason or an unexpected-end failure.
 */
function remoteEventSourceEndReason(signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason
  return new Error('api-remotes: forwarded Remote event source ended')
}

/** Bridge one Cordis waterfall listener through the Gateway-owned pending event. */
function delegateForwardWaterfall(
  queue: RemoteEventQueue,
  event: string,
  request: object,
  context: TypertRemoteEventInvocation['context'],
  next: () => unknown,
): Promise<unknown> {
  const settled = Promise.withResolvers<unknown>()
  const dispatch: TypertRemoteEventInvocation = {
    event,
    request,
    context,
    resolve: (outcome: TypertRemoteEventOutcome) => {
      if (outcome.kind === 'result') {
        settled.resolve(outcome.value)
        return
      }
      void Promise.resolve().then(next).then(settled.resolve, settled.reject)
    },
    reject: settled.reject,
    dismiss: () => {
      // The delegation path settles only from a Client answer or Host delegation.
    },
  }
  if (!queue.push(dispatch)) void Promise.resolve().then(next).then(settled.resolve, settled.reject)
  return settled.promise
}

/** Host fallback value that means the Host chain composed no answerer. */
interface WaterfallRace {
  readonly hostAbsentValue: unknown
}

/**
 * Bridge one Cordis waterfall listener, racing the forwarded Client answer
 * against the Host chain.
 *
 * The first decision wins: a Client result, or a Host value other than the
 * declared no-answerer value. A Host rejection and the declared no-answerer
 * value are not decisions, so a later Client answer still wins. A Host
 * decision withdraws the Client card through the Gateway-installed `dismiss`;
 * with neither path deciding, the Host outcome is returned.
 * @param queue - source queue consumed by the Gateway.
 * @param event - forwarded Cordis event name.
 * @param request - Host waterfall request.
 * @param context - Agent Context carried by the invocation.
 * @param next - continuation of the Host listener chain.
 * @param race - declared no-answerer value for this event.
 * @returns the first decision, or the Host outcome when neither path decided.
 */
function raceForwardWaterfall(
  queue: RemoteEventQueue,
  event: string,
  request: object,
  context: TypertRemoteEventInvocation['context'],
  next: () => unknown,
  race: WaterfallRace,
): Promise<unknown> {
  const settled = Promise.withResolvers<unknown>()
  let decided = false
  let clientDone = false
  let claimed = false
  let hostDecided = false
  let hostOutcome:
    | { readonly kind: 'value'; readonly value: unknown }
    | { readonly kind: 'error'; readonly error: unknown }
    | undefined

  const settleValue = (value: unknown): void => {
    if (decided) return
    decided = true
    settled.resolve(value)
  }
  const settleError = (error: unknown): void => {
    if (decided) return
    decided = true
    settled.reject(error)
  }
  const settleHostOutcome = (): void => {
    if (hostOutcome === undefined) return
    if (hostOutcome.kind === 'value') settleValue(hostOutcome.value)
    else settleError(hostOutcome.error)
  }

  const invocation: TypertRemoteEventInvocation = {
    event,
    request,
    context,
    resolve: (outcome) => {
      if (outcome.kind === 'result') {
        settleValue(outcome.value)
        return
      }
      clientDone = true
      settleHostOutcome()
    },
    reject: settleError,
    dismiss: () => {
      // Replaced by the Gateway when it claims this invocation.
    },
  }

  const dismissAfterClaim = (): void => {
    if (claimed && hostDecided) invocation.dismiss()
  }

  const startHost = (): void => {
    // The Gateway can reject the invocation (validation, cancellation) before the
    // handoff: a settled race never asks the Host chain.
    if (decided) return
    void Promise.resolve().then(next).then(
      (value) => {
        if (race.hostAbsentValue !== undefined && value === race.hostAbsentValue) {
          hostOutcome = { kind: 'value', value }
          if (clientDone) settleHostOutcome()
          return
        }
        if (decided) return
        hostDecided = true
        settleValue(value)
        dismissAfterClaim()
      },
      (error: unknown) => {
        hostOutcome = { kind: 'error', error }
        if (clientDone) settleHostOutcome()
      },
    )
  }

  startHost()
  if (queue.push(invocation)) {
    void queue.handover(invocation).then((value) => {
      claimed = value
      dismissAfterClaim()
    })
  }
  return settled.promise
}

/** Bridge one Cordis waterfall listener through the Gateway-owned pending event. */
function forwardWaterfall(
  queue: RemoteEventQueue,
  event: string,
  request: object,
  context: TypertRemoteEventInvocation['context'],
  next: () => unknown,
  race: WaterfallRace | undefined,
): Promise<unknown> {
  return race === undefined
    ? delegateForwardWaterfall(queue, event, request, context, next)
    : raceForwardWaterfall(queue, event, request, context, next, race)
}

/** Reject an allowlisted event whose runtime arguments are not lossless JSON data. */
function assertJsonArgs(event: string, args: readonly unknown[]): JsonValue[] {
  for (const [index, arg] of args.entries()) {
    if (!isJsonValue(arg)) {
      throw new Error(`forwarded host event "${event}" argument ${String(index)} is not lossless JSON data`)
    }
  }
  return args as JsonValue[]
}
