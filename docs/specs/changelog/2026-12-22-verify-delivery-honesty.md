## 2026-12-22 — `verify` does not pass where real delivery would not happen, and cleans up (005 §16, 002 §8) — Closes #852

`verify` passed in a project that was never enabled, showed the `post-compact` recap for a `normal`
monitor as if an ordinary turn delivered it, and left its session's hook-state directory and any
scratch directories behind.

It now fails a workspace that is not enabled with an `enabled` stage naming
`agentmonitors init --enable-only`. A pass names the lifecycle proved, shows what an ordinary turn
delivers for `normal`/`low`, and labels the delivered text as a sample whose commands are not to be
run. JSON gains `provenLifecycle`, `ordinaryTurnContext` and `sampleNotice`. The run removes what it
created, and the runtime no longer recreates a dormant session's removed hook-state file.

`verify` keeps the session directory unless the close succeeded. A removed hook-state directory of a
session that is not dormant is recreated, one session's refresh failure no longer stops the others,
and `init <name>` names `init --enable-only` first in a workspace that is not enabled.

Validated by `libs/core/src/security/local-permissions.test.ts`, `apps/cli/src/commands/verify.integration.test.ts`,
`apps/cli/src/verify-report.test.ts` and `libs/core/src/runtime/service.test.ts`.
