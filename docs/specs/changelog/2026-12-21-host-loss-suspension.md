## 2026-12-21 — Suspend sessions on host loss; remove the inactivity reap (002 §3.2, §6.2–§6.4, §10.7; 005 §10.3; 007 §4.4) — Refs #396

Steps 2 and 3 of host-process liveness. The 30-minute dormancy-by-inactivity trigger is removed: a
live host that waits without a hook or claim keeps its watches, which was the original #396 bug.
No code path makes a session dormant for inactivity alone.

- **Suspension.** On each tick, a session whose recorded host process is gone (pid absent, or the
  same pid with a different start identity) is suspended. This applies only to sessions whose
  recorded `surface` is on the daemon's own code-level verified list. That list is empty, so a
  released build suspends nothing yet. `AGENTMONITORS_INTERNAL_VERIFIED_HOST_SURFACES` only lets a
  hook record evidence for a live trace and never authorizes suspension. Suspension pauses the
  session's ephemeral monitors; their source state, cursors, delivery rows and accepted notify work
  are kept (barrier `owner-suspended`).
- **Resume.** `SessionStart` for the same `(adapter, hostSessionId)` makes the session `active`
  again and clears the suspension. The paused watches observe from their durable state, across a
  daemon restart too.
- **Expiry.** Each suspension carries a fixed expiry, `suspendedAt + 7 days` by default, stored on
  the session and shown by `session list` and `doctor`. Past it, the session is retired like an
  explicit end: monitors reaped, accepted work recorded `discarded-on-retirement`. The owner chose a
  fixed time over a count cap. The runtime option `hostLiveness.suspensionRetentionMs` overrides the
  default; the daemon has no setting for it.
- **Unknown liveness is never retired.** A headless `session open`, a hook that recorded `unknown`,
  an unverified surface and an unreadable process table all keep the session until an explicit end.
- **Schema.** Migration 7 adds `host_process_surface`, `suspended_at` and `suspension_expires_at` to
  `agent_sessions`. Sessions gain the status `suspended`; `daemon status` adds `suspendedSessions`.

Still target: a per-watch `suspended` status in `watch list` and `monitor explain`.

Validated by `libs/core/src/runtime/host-liveness.test.ts` (injected process table and clock),
`held-notify-report.test.ts`, `notify-admission-lifetime.test.ts` and the migration cases in
`libs/core/src/storage/db.migration.test.ts`.
