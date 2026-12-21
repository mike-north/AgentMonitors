## 2026-12-21 — Suspend sessions on host loss on verified surfaces (002 §3.2, §6.2–§6.4, §10.7; 005 §10.3; 007 §4.4) — Refs #396

Steps 2 and 3 of host-process liveness.

- **Unverifiable sessions are unchanged.** Without `identified` evidence from a verified surface, a
  session still goes dormant after 30 minutes without activity, and its ephemeral monitors are
  reaped. The verified list is empty, so this is every session in a released build, and the
  suspension behavior below is inert.
- **Verified surfaces are exempt from the inactivity reap**, so a live host that waits without a hook
  or claim keeps its watches.
- **Suspension.** A verified session whose recorded process is gone (pid absent, or the same pid with
  a different start identity) is suspended. Its ephemeral monitors pause; source state, cursors,
  delivery rows and accepted notify work are kept (barrier `owner-suspended`). Verify artifacts stay
  owned, and a suspended owner can register them. `AGENTMONITORS_INTERNAL_VERIFIED_HOST_SURFACES`
  only lets a hook record evidence and never authorizes suspension.
- **Resume.** `SessionStart` for the same `(adapter, hostSessionId)` clears the suspension. Activity
  alone does not; `doctor` warns when a suspended session shows activity after its suspension.
- **Expiry.** A suspension expires after 7 days (owner's choice of a fixed time over a count cap),
  shown by `session list` and `doctor`. The session is then retired like an explicit end.
- **Schema.** Migration 7 adds `host_process_surface`, `suspended_at` and `suspension_expires_at` to
  `agent_sessions`. Sessions gain the status `suspended`; `daemon status` adds `suspendedSessions`.

Still target: a per-watch `suspended` status in `watch list` and `monitor explain`.

Validated by `libs/core/src/runtime/host-liveness.test.ts` (injected process table and clock),
`ephemeral-monitors.test.ts`, `verify-artifact-ownership.test.ts`, `held-notify-report.test.ts` and
the migration cases in `libs/core/src/storage/db.migration.test.ts` and
`db.released-shapes.test.ts`.
