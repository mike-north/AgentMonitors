## 2026-12-26 — Run the crash recovery suites in their own CI job (004) — Refs #481

[004 §2.10 and §3.4.2](../004-validation-testing.md) move the ingress and retry kill-fault suites from
`test:serial` to `test:kill-fault`, which `pnpm verify` also runs. The required `Check And Test` gate
waits for the new `kill-fault-tests` job. The suites and their isolation are unchanged. They interrupt
every durable write, so together with the serial suite they had reached 28 of the job's 30 minutes.

Validated by `scripts/local-gate.test.ts` and `scripts/cli-suite-partition.test.ts`.
