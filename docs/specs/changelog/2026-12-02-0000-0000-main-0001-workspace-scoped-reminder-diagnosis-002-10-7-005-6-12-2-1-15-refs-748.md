## 2026-12-02 — Workspace-scoped reminder diagnosis (002 §10.7, 005 §§6, 12.2.1, 15) — Refs #748

Explain and workspace-requested hook diagnoses now count only workspace-local and global
events. Previously a shared session could bring another workspace's counts into either report.
Unscoped diagnoses retain the session-wide view; existing event records retain their scope.
Scoped daemon replies confirm the applied workspace. Explain and doctor exit with restart
guidance when a daemon cannot confirm scope. Hook debug queries diagnosis after delivery and
counts workspace and global events using the reservation and settled-event recheck replies.
Explain and doctor exit with a connection error if no reply arrives after sending the initial
request. Hook debug omits holds caused solely by work from another workspace.

