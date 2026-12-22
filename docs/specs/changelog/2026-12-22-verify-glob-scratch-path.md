## 2026-12-22 — `verify` writes a scratch file that matches the monitor's globs (005 §16, 002 §2.8) — Closes #839

The auto-trigger kept only a glob's last extension, so for `*.config.ts` it wrote
`agentmonitors-verify-<token>.ts`, which matched nothing, and `verify` failed at `observe` after
waiting. The scratch name now keeps the filename segment's literal text, and `verify` checks the
path against `watch.globs` and `watch.ignore` before booting. When no path can be derived it fails
at once with a `setup` failure that points to `--trigger-cmd` and `--manual`. It also prints what it
will write, and where, before it starts.

So that names such as `foo-agentmonitors-verify-<token>.md` stay owned and cleaned up, a verify
scratch key is now any basename containing `agentmonitors-verify-<12 hex>`, not only one starting
with it. A daemon older than this change cannot own or clean up a prefixed or suffixed name, so
`--use-workspace-daemon` fails with `setup` before writing the file and says to restart it.

Validated by `apps/cli/src/verify-trigger-path.test.ts`,
`apps/cli/src/commands/verify.integration.test.ts` and
`libs/core/src/runtime/object-event-suppressions.test.ts`.
