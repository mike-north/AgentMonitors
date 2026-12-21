## 2026-12-21 — Bound stalled launches, exempt contention, store backoff deadlines (002 §10.8, 008 §5.3) — Refs #794, #813, #814

Start-or-join now records a hook's detached launch in the start-attempt record. A launch that never
reaches the spawn lock within 8 seconds counts as a failed start, so repeated stalls back off and
surface as the outage notice instead of relaunching on every prompt. A starter whose child loses the
bind to another daemon, or a manual `daemon run --detach`, records no failure. The retry deadline is
stored with each failed attempt, a clock step back stores the capped deadline once, and the lock and
record are keyed by the endpoint's resolved socket directory so data roots and path aliases that share
an endpoint share one history. Covered by `apps/cli/src/daemon-start.test.ts`.

Review follow-ups (002 §10.8, 006 §5.2): a launch dated in the future has expired; a launched child
removes the timeout recorded for its own lateness and waits for a held lock; a confirmed serving
daemon restarts the failure count (`served`); a daemon is the starter's own only when it reports the
child's pid (the code now matches the spec); and the backoff notice carries the restart command.
