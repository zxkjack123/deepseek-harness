# Agent Note: Delegated agents use the parent's human-interaction path

Status: implemented

English | [中文](2026-11-30-subagent-human-interaction-passthrough.zh.md)

## Problem

A subagent that needed a human decision had no way to ask. `UserQuestionService.ask()` rejected a live child with `DELEGATED_CALLER`, and `captureDelegatedPolicyOverrides()` seeded every child's Session with `approval/policy: never`, so the approval seam failed closed before the question seam was reached. The child could only state the unresolved decision in its final text and wait for the parent to relay it, which loses the decision when the parent is itself unattended and produces a second, lossy round trip when it is not.

Both refusals were runtime-ownership rules rather than security rules. The child ran in the same process, under the same authority and the same file policy; the question it wanted to ask was already permitted to the parent. Rejecting the child prevented the human from answering a question the parent was allowed to put to them — a limitation on who may *speak*, not on what may be *decided*.

This reverses [Reject human interaction from runtime-owned subagents](../../archived/bug-fix/2026-08-01-ask-user-delegated-caller-guard.md), which introduced `DELEGATED_CALLER` for the one-shot blocking case it saw at the time.

## Decision

Both seams treat a delegated caller as an ordinary caller. A child's question and a child's approval request reach the same answerers the parent uses, and the answer returns to the child.

`UserQuestionService.assertLiveRoot()` no longer inspects origin. It throws `CALLER_NOT_LIVE` when the supplied `Agent` is not the registry's exact live instance and nothing else, so the only refusal left is the liveness rule that protects against asking on behalf of a dead or replaced Agent. The waterfall request carries the calling child as `agent`, so a scoped answerer still binds the answer to the asking Session.

`ApprovalService.policyOf()` is public: it returns the Session's projected override, else the configured default. `captureDelegatedPolicyOverrides()` seeds the child from that method instead of a hardcoded `'never'`, so a parent running under `'ask'` delegates `'ask'` and a parent without the approval capability delegates `undefined` — no event, and the child keeps the configured default. `DelegatedPolicyOverrides.approvalPolicy` widens to `ApprovalPolicy | undefined` accordingly.

The 2026-11-30 user ruling behind this decision is explicit: questions and approvals are both opened to delegated callers, together.

Client-side reachability follows from existing agent-scoped routing and needed no filter removed. `packages/client/ui-user-questions/src/client/index.ts:215` and `packages/client/ui-approval/src/client/index.ts:45` resolve `ctx.sessions.scopeOf(owner)` for the requesting Agent and materialize a child scope on demand, so a pending child question or approval projects into the same cards as a parent's.

## Alternatives considered

**Keep the question guard and open only approvals.** Approvals arrive with a durable `approval/policy` event and a recorded decision; questions are transient. Rejected by the ruling: a child that can ask to run a command but cannot ask which of two commands to run still needs a parent relay for the commoner decision.

**Policy-aware delegation-scope sentence.** `SUBAGENT_DELEGATION_CONTEXT` (`packages/subagent/subagent/src/child-agent.ts:171`) still tells every child that "operations that require approval are rejected automatically", which is now false for an `'ask'` child. Making the sentence policy-aware would rewrite ~19 committed `snapshots/sdk/**` fixtures plus the recorded delegation context in the session corpus. Left as a follow-up: the sentence is stale prose, not a behavior, and the fail-closed fallback it describes still holds when no answerer claims the request.

**Relay through the parent instead of dispatching to the child.** The parent would re-ask on the child's behalf. Rejected: the answerer needs the asking Session to bind the answer, and a relay adds a round trip whose failure drops the decision entirely.

## Consequences

A delegated question now waits for a human where it previously failed in milliseconds. An unattended headless run whose child asks a question blocks until the ask's deadline instead of proceeding with an error, which is the intended trade — the child asked because it could not safely proceed.

The child's question is dispatched with the child as `agent`. An answerer that scopes prompts to one session serves only the parent's own session, so a scoped answerer must follow `scopeOf`, not a fixed root id. The Web client already does; a third-party answerer that hardcodes the root would leave the child's request unclaimed until its deadline.

`packages/client/ui-workspace/src/client/tree.ts:235` returns `false` for `session.origin === 'subagent'`, so child Sessions stay out of the workspace tree, and a child owns no Conversation panel of its own. A pending child question therefore has no seat to appear in: the dispatch side reaches an answerer, but nothing paints a card. The child's request reaches a human through the composer seat of its delegating Session.

`ComposerChainProps` carries `pendingInteraction` and, from this change, `delegatedSessionId` — the first descendant of that Session holding a pending interaction, computed by `delegatedPendingSessionId()` over the row's own `parentId` edges. A seat with no pending question of its own elects the card the delegated Session published, and `seatQuestion()` never lets a delegated card win over the seat's own. `seatAttribution()` names the asking subagent whenever the elected card belongs to another Session, so a delegated request cannot be read as the delegating Session's own. The chain election runs during the parent's render, so the row's status subscription is what re-runs it when a child starts waiting.

Answering a delegated card is the ordinary answer path: the card holds the child's own request channel, so an answer submitted while the child still waits reaches the child's `ask()` through the waterfall. Once the child's wait window has elapsed and the request projects as `continued`, the card renders but its answer needs `UserQuestionService.answer()` for the child's Agent, which only a live-root caller can reach. The seat does not fabricate an answer path there; it names the asking subagent so the delegation is visible.

## Verification

`packages/interaction/user-questions/tests/user-questions.spec.ts` covers a live child reaching an answerer and a caller that is not live still failing with `CALLER_NOT_LIVE`. `packages/subagent/subagent/tests/activation-policy.spec.ts` covers `'ask'` inheritance and the `undefined` case for a parent without the approval capability. `packages/subagent/subagent/tests/continuation-inheritance.spec.ts` covers a child's `approval/policy` under a parent preset. `packages/experimental/cua/tests/application-access.spec.ts` covers a delegated approval reaching an answerer instead of failing with the removed reason.

`packages/client/ui-conversation/tests/delegated-seat.client.spec.ts` covers which descendant a delegating row elects from: direct child, grandchild, an unrelated row, the row's own pending state, a non-pending descendant, and a row without a Session id. `packages/client/ui-user-questions/tests/delegated-question.client.spec.ts` covers the seat's precedence and the attribution: the delegated card is offered, the seat's own question wins over it, a non-question interaction is declined, the asking subagent is named, and the seat's own question is not attributed to a subagent. The `.tsx` halves of both surfaces — the composer rendering the card and the plan panel rendering the attribution — are not covered by a client spec in this repository: a `.tsx` client spec fails here with `No such built-in module: node:` before reaching any test, so those two renders rest on review, not on a green test.

The recorded scenario `snapshots/session/subagent-child-question-rejection` pinned the retired rejection, so it is retired with its `child-question-tripwire` fixture and its V3 corpus entry. The corpus gate's parent/child pair count drops from 25 to 24 accordingly.
