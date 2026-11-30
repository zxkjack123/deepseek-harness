# Agent Note: 被委派 agent 走父级的 human-interaction 通道

Status: implemented

[English](2026-11-30-subagent-human-interaction-passthrough.md) | 中文

## 问题

需要人类决策的 subagent 没有提问通道。`UserQuestionService.ask()` 对存活的子级直接抛 `DELEGATED_CALLER`；`captureDelegatedPolicyOverrides()` 又把每个子级 Session 都种上 `approval/policy: never`，于是审批 seam 在问题 seam 之前就已经 fail-closed。子级只能把未决事项写进最终文本，等父级转述——父级本身无人值守时这个决策直接丢失，父级在线时则多一轮有损往返。

这两处拒绝都是运行时归属规则，不是安全规则。子级在同一进程里、同一权限下、同一文件策略下运行；它想问的问题，父级本来就有权问。拒绝子级阻止的是人类回答一个父级被允许提出的问题——它限制的是「谁可以开口」，不是「什么可以被决定」。

本决定反转 [Reject human interaction from runtime-owned subagents](../../archived/bug-fix/2026-08-01-ask-user-delegated-caller-guard.md)；那篇针对的是当时看到的一次性阻塞场景。

## 决定

两个 seam 都把被委派调用方当作普通调用方。子级的提问与审批请求送达父级所用的同一批 answerer，回答回到子级。

`UserQuestionService.assertLiveRoot()` 不再检查 origin。它只在传入的 `Agent` 不是注册表中确切存活实例时抛 `CALLER_NOT_LIVE`，别的一概不抛；于是唯一保留的拒绝是那条防止替已死或被替换的 Agent 提问的存活规则。waterfall 请求仍带调用中的子级作为 `agent`，所以带作用域的 answerer 依旧会把回答绑定到提问的那个 Session。

`ApprovalService.policyOf()` 变为公开：返回 Session 的投影 override，否则返回配置默认值。`captureDelegatedPolicyOverrides()` 改用它来给子级播种，不再硬编码 `'never'`：父级运行在 `'ask'` 下就委派 `'ask'`，父级没有 approval 能力就委派 `undefined`——不写事件，子级沿用配置默认值。`DelegatedPolicyOverrides.approvalPolicy` 相应放宽为 `ApprovalPolicy | undefined`。

这条决定背后的 2026-11-30 用户裁决是明确的：询问与审批一起放开。

客户端的可达性来自既有的 agent 作用域路由，不需要删任何过滤。`packages/client/ui-user-questions/src/client/index.ts:215` 与 `packages/client/ui-approval/src/client/index.ts:45` 都会解析请求 Agent 的 `ctx.sessions.scopeOf(owner)` 并按需实例化子级作用域，所以子级的待答问题与待批审批与父级投影到同一批卡片。

## 考虑过的替代方案

**保留问题守卫、只放开审批。** 审批带持久化的 `approval/policy` 事件和已记录的裁决，问题则是瞬时的。按裁决否决：子级能申请执行命令却不能问该执行哪条命令，常见的那类决策仍然要靠父级转述。

**让 delegation-scope 那句话随策略变化。** `SUBAGENT_DELEGATION_CONTEXT`（`packages/subagent/subagent/src/child-agent.ts:171`）仍告诉每个子级「operations that require approval are rejected automatically」，这对 `'ask'` 子级已经不成立。让它随策略变化要重写约 19 个已提交的 `snapshots/sdk/**` fixture，以及 session 语料里已录制的 delegation context。留作后续：那句话是陈旧散文，不是行为；它描述的 fail-closed 兜底在没有 answerer 认领请求时依然成立。

**改由父级转述，不派发到子级。** 父级替子级重新提问。否决：answerer 需要提问的 Session 才能绑定回答，转述又多一轮，失败即整条决策丢失。

## 后果

被委派的提问现在会等人，而过去是毫秒级失败。无人值守的 headless 运行中，子级提问会让该 ask 等到期限而不是带错误继续——这是有意的取舍，因为子级提问的前提就是它无法安全继续。

子级的提问以子级自身为 `agent` 派发。把提示限定到单个会话的 answerer 只服务父级自己的会话，因此带作用域的 answerer 必须跟随 `scopeOf`，不能写死根 id。Web 客户端本来就如此；写死根 id 的第三方 answerer 会让子级的请求无人认领、等到期限。

`packages/client/ui-workspace/src/client/tree.ts:235` 对 `session.origin === 'subagent'` 返回 `false`，所以子级 Session 既不进 workspace 树，也不拥有自己的 Conversation 面板。子级的未决提问因此没有座位可落：派发侧能抵达 answerer，但没有东西画出卡片。子级的请求经它所属委派会话的 composer 座位抵达人。

`ComposerChainProps` 携带 `pendingInteraction`，并在本次改动后携带 `delegatedSessionId`——该 Session 名下第一个持有未决交互的子孙，由 `delegatedPendingSessionId()` 沿行的 `parentId` 边算出。自身没有未决提问的座位选上被委派 Session 发布的卡片，`seatQuestion()` 保证被委派卡片不会压过座位自己的提问。`seatAttribution()` 在被选中的卡片属于另一个 Session 时点名提问的子代理，使被委派的请求不会被读成委派会话自己的提问。选举发生在这个父级渲染期间，所以子级开始等待时，是行的状态订阅让选举重跑。

回答被委派的卡片走的是普通作答路径：卡片持有子级自己的请求通道，因此子级仍在等待时提交的回答会经 waterfall 抵达子级的 `ask()`。子级的等待窗口过了、请求投影为 `continued` 之后，卡片仍会渲染，但作答需要针对子级 Agent 调 `UserQuestionService.answer()`，只有 live-root 调用方能抵达。座位不在这里伪造作答路径；它点名提问的子代理，让委派关系可见。

## 验证

`packages/interaction/user-questions/tests/user-questions.spec.ts` 覆盖存活子级抵达 answerer，以及非存活调用方仍以 `CALLER_NOT_LIVE` 失败。`packages/subagent/subagent/tests/activation-policy.spec.ts` 覆盖 `'ask'` 继承，以及父级没有 approval 能力时的 `undefined` 情形。`packages/subagent/subagent/tests/continuation-inheritance.spec.ts` 覆盖父级 preset 下子级的 `approval/policy`。`packages/experimental/cua/tests/application-access.spec.ts` 覆盖被委派的审批抵达 answerer，而不是以已删除的原因失败。

`packages/client/ui-conversation/tests/delegated-seat.client.spec.ts` 覆盖委派行从哪个子孙选举：直接子级、孙级、无关行、行自身的未决状态、未持有未决交互的子孙、没有 Session id 的行。`packages/client/ui-user-questions/tests/delegated-question.client.spec.ts` 覆盖座位优先级与归属：被委派卡片会被提供、座位自己的提问压过它、非提问类交互被拒选、点名提问的子代理、座位自己的提问不被归属给子代理。两个面各自的 `.tsx` 一半——composer 渲染卡片、plan 面板渲染归属——在本仓没有客户端用例覆盖：`.tsx` 客户端用例在此环境下会在跑到任何用例之前以 `No such built-in module: node:` 失败，故这两处渲染靠审阅而非绿灯用例。

录制场景 `snapshots/session/subagent-child-question-rejection` 钉住的正是被撤掉的拒绝行为，故连同 `child-question-tripwire` fixture 与它的 V3 语料条目一并退役。语料门里的父子对计数相应从 25 降到 24。
