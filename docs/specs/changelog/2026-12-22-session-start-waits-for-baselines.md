## 2026-12-22 — `session start` waits for first baselines (002 §2.10, §10.2, §10.5, 005 §10.4) — Closes #904

- **What changed:** for Claude Code, `session start` returns only after the daemon has recorded a
  first baseline for each monitor, bounded at 5 seconds. Stderr names monitors still pending at the
  bound, or whose first observation failed, or says why they could not be checked. A read-only `baselines.pending` socket method answers it.
- **Why:** a change made right after registration could become the baseline and was never delivered.
- **Affected:** 002, 005, the file-change walkthrough, `@agentmonitors/core`
  (`AgentMonitorRuntime.pendingBaselines`) and the CLI.
- **Compatibility:** stdout and exit status are unchanged. Session start can take longer when a
  monitor has never been observed. A daemon without the method is not waited for. Cron cadences,
  push watchers and Codex registration are outside the guarantee.
- **Validation:** `libs/core/src/runtime/pending-baselines.test.ts` and
  `apps/cli/src/commands/session-start-baseline.integration.test.ts`.
