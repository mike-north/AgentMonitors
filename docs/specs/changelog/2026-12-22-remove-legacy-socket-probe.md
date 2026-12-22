## 2026-12-22 — Remove the pre-0.9.0 socket probe (002 §10.3)

An overlong socket path always resolves to the owner-only per-uid directory. The CLI no longer
starts a subprocess to look for a daemon at the shared `/tmp/agentmonitors-<hash>.sock` path that
releases up to 0.8.0 used. A daemon from those releases must be stopped before upgrading. The
finished implementation plans under `docs/specs/plans/` are also removed; git history keeps them.

