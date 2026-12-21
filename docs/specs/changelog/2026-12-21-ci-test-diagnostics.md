## 2026-12-21 — CI test failure diagnostics (004 §2.10) — Refs #798

CI records process-specific Vitest JSON reports and streams Nx output. A unique
input refreshes CI test task hashes while dependency builds retain their cache.
Vitest steps, including the publish dry-run collateral tests, print failure details
from reports and console logs along with available memory and kernel diagnostics.
The wrapper preserves numeric exits and returns 128 plus the immediate child's
signal number on signal exits. Report uploads are best effort. Local reporting and
caching remain available.
