## 2026-11-25 — Uncached Docker install smoke (004 §2.10 and §2.14)

CI and `pnpm verify` run the live Docker install smoke as `test:docker-smoke` immediately after
`test:serial`. The smoke checks Docker reachability on every invocation and never replays a cached
result. The serial daemon suite remains cached with the standard test environment fingerprint.
