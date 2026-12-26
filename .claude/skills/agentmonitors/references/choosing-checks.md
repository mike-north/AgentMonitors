# Choosing checks

`pnpm verify` is the pre-push gate. While you iterate, run the smallest set that covers what you
touched, then run `pnpm verify` once before pushing. The commands themselves are listed in
`AGENTS.md` and `CONTRIBUTING.md#commands`.

## By what you changed

| You changed                                                                                                                                          | Run while iterating                                                                                     | Also note                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| One package's source or tests                                                                                                                        | `pnpm nx test <project>`                                                                                | Builds its dependencies first                                               |
| Code other packages consume (mostly `libs/core`)                                                                                                     | `pnpm affected`                                                                                         | Covers dependents and API reports                                           |
| Daemon, IPC, spawned processes, presets, command lifetime                                                                                            | `pnpm affected` and `pnpm test:serial`                                                                  | The serial file list is in `apps/cli/src/serial-test-files.test-support.ts` |
| What the daemon stores, or in what order                                                                                                             | `pnpm affected`, `pnpm test:serial` and `pnpm test:kill-fault`                                          | Interrupts every durable write of a real daemon                             |
| `scripts/`                                                                                                                                           | `pnpm build`, then `pnpm test:scripts`                                                                  |                                                                             |
| Markdown, specs, root config, lint rules                                                                                                             | `pnpm check:workspace`                                                                                  | `pnpm affected` does not run root lint or format                            |
| A public export                                                                                                                                      | `pnpm fix:api-report`, commit the diff                                                                  | See `behavior-changes.md`                                                   |
| `tsconfig.base.json`, `nx.json`, `project.json`, `vitest*.config.ts`, `package.json`, the lockfile, `pnpm-workspace.yaml`, `scripts/test-isolation/` | `pnpm verify`                                                                                           | Shared config: anything can be affected                                     |
| `apps/website`                                                                                                                                       | `pnpm --filter @agentmonitors/website build` and `pnpm --filter @agentmonitors/website run check:links` | Excluded from root build and check; check changed pages by hand             |
| Dependencies                                                                                                                                         | `pnpm check:dependency-audit`                                                                           | See the dependency audit notes in `CONTRIBUTING.md`                         |

## Running one test

`pnpm --filter <package> exec vitest run <file>` and `-t "<name>"` run a single file or test. They
bypass Nx, so run `pnpm build` first. A direct `vitest run` in `apps/cli` does not rebuild the CLI
bundle that CLI tests spawn, and tests must never rebuild it themselves.

## When a failure looks environmental

- **Wrong Node.** CI runs Node 24 (`.nvmrc`). Newer Node majors have broken child-process tests
  before. Use Node 24 and the pnpm version pinned in `package.json#packageManager`.
- **Containers.** Where PID 1 does not reap child processes (many minimal containers), a few
  process-lifecycle tests can fail because exited children stay as zombies. Confirm the same
  tests pass on a normal host or in CI before treating them as regressions.
- **jq.** Preset jq reductions report a skip when `jq` is not installed. CI requires it, so a
  local skip is unverified coverage, not a pass.
- **Docker.** `pnpm test:docker-smoke` (CLI install smoke and command-poll PID 1 watchdog) records
  a skip when Docker is unreachable. Report it as unverified.
- **Stale cache.** Nx replays cached results. If a test reads a file outside its own project and
  that file is not in the target's inputs, a cached green can hide a real failure. Add the file to
  the inputs (see `libs/core/project.json`), or rerun with `NX_SKIP_NX_CACHE=true` to confirm.
- **Leaked state.** Every suite runs inside `scripts/test-isolation`, which replaces HOME, XDG
  and temp directories and removes `AGENTMONITORS_DB`, `AGENTMONITORS_SOCKET` and
  `CLAUDE_PROJECT_DIR` ([004 §2.13](../../../../docs/specs/004-validation-testing.md)). A test that
  writes outside directories it owns is a bug in the test.

## Test files

Tests are TypeScript only (`*.test.ts`); `pnpm check:test-ext` rejects `.js`, `.mjs` and `.cjs`
test files.
