## 2026-12-22 — The command-poll Docker watchdog suite is never cached (004 §2.10, §2.14) — Closes #680

The PID 1 reaping assertion ran inside command-poll's cached `test` target, so a recorded pass could
replay after the Docker host or the image behind its tag changed. It now runs in command-poll's own
uncached `test:docker-smoke` target, which `pnpm test:docker-smoke`, `pnpm verify` and CI run after
the serial suite. The `test` target excludes the file and no longer fingerprints Docker
reachability.

Validated by `scripts/docker-smoke-entry.test.ts`, `scripts/nx-cache-contract.test.ts` and
`scripts/vitest-pass-with-no-tests.test.ts`.
