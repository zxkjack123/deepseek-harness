---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-user-question-reply-answer-source

English | [中文](2026-12-17-user-question-reply-answer-source.zh.md)

## Summary

Adds the optional `answerSource` field to the persisted `user-question-reply` message source, recording whether the answer arrived through a Remote Client call or an in-process Host caller.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records without `answerSource` remain valid and read as replies of unknown origin. Readers that do not know the field ignore it, and the `userQuestions` projection reads only `callId`, so absence changes no projection, replay, or authorization behavior. New replies record `'remote'` or `'host'` according to the receiving call route.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/interaction/user-questions/tests: 5 files, 90 tests passed. pnpm run typecheck: 5 gates passed.

<a id="dev-note"></a>
## Dev Note

None.
