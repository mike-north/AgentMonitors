## 2026-12-03 — Recover workspace daemons during delivery (002 §6.2, §10.2, 005 §12.2, §13, 006 §5.2, 007 §5.4, 008 §4.4) — Refs #536

Delivery hooks and channel polls reuse SessionStart's workspace daemon startup and socket
admission. If a replacement cannot serve within the transport's budget, the transport reports
delivery unavailability in band. Reopening the existing database preserves unread events and
source baselines. Foreground hook reservations and claims resume dormant sessions, including
when nothing is pending.

The delivery-liveness process suite drives hook and channel recovery after SIGKILL, checks
concurrent hook admission, and checks outage advisories. Runtime tests cover foreground
reactivation and the passive reservation boundary.
