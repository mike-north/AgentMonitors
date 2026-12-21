## 2026-12-21 — CI test failure diagnostics (004 §2.10) — Refs #798

CI records process-specific Vitest JSON reports, streams Nx output, uploads results,
and prints failure details and available memory and kernel diagnostics when a test
step fails. The command's immediate-child exit code or signal is printed. Incomplete
reports and inaccessible kernel logs remain explicit limits. The summary fixture
covers test failures, suite-load errors and malformed reports; local reporting is
unchanged without the CI report directory.
