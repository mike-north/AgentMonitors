## 2026-12-22 — `jq` payload transforms run in the built packages (002 §1.1.6) — Refs #868

Every `payload.transform` with `language: jq` was rejected by the built CLI and core package,
because the CommonJS `jq-in-the-browser` factory was read as the module object. The documented
behavior is unchanged.

Validated by `apps/cli/src/commands/jq-transform.integration.test.ts`, which runs the built CLI
and both built core formats.
