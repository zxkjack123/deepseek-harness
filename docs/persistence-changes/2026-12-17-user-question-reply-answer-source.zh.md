---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-user-question-reply-answer-source

[English](2026-12-17-user-question-reply-answer-source.md) | 中文

## 概述

为持久化的 `user-question-reply` 消息来源新增可选的 `answerSource` 字段，记录答案来自 Remote Client 调用还是进程内 Host 调用。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-user-question-reply-answer-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "2dfd7ee0bb3ef42fbbd5cadf9b63ea4e8e3448883ca40a1c4d27004373ec49c9"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "76f94e059ef8712f782ffbd3f4f22a3ef862e64fb167e02894f32957f3abe0ed"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "e016bad7b8e7c03a44a61d8252ad0326502593bb410f7f1f5a78bbf3cf100cd6"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "32970114f9c8b273d2e82230e0335eb60a81699c670143aa0626961b2d65e741"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

缺少 `answerSource` 的既有记录仍然有效，按来源未知的回复读取。不认识该字段的读取器会忽略它，`userQuestions` 投影只读取 `callId`，因此字段缺失不会改变投影、回放或授权行为。新回复按接收调用的路径记录 `'remote'` 或 `'host'`。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/interaction/user-questions/tests：5 个文件、90 个测试通过。pnpm run typecheck：5 项门禁通过。

<a id="dev-note"></a>
## 开发备注

无。
