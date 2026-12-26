# Contributing to Agent Monitors

This guide is for anyone who clones the repo to develop on it. For what Agent Monitors is and how
to use it, start with the [README](README.md). The intended behavior lives in the specification set
under [`docs/specs/`](docs/specs/README.md); read the one doc that matches your change. When you
change behavior, update that doc in the same PR and add one new entry file under
[`docs/specs/changelog/`](docs/specs/spec-changelog.md) (process:
[004 §5–6](docs/specs/004-validation-testing.md)).

## Setup

Use Node 24 (the version CI runs; see `.nvmrc`) and the pnpm version pinned in
`package.json#packageManager`.

```bash
git clone https://github.com/mike-north/AgentMonitors.git
cd AgentMonitors
pnpm install --frozen-lockfile
pnpm build
```

To run the CLI from a source checkout without publishing:

```bash
alias agentmonitors="node \"$(pwd)/apps/cli/dist/index.cjs\""
```

## Commands

pnpm + Nx monorepo (version pinned via package.json#packageManager). Package targets run through Nx with caching and dependency ordering; root scripts also run workspace and packaging checks directly.

```bash
pnpm test:docker-smoke # live Docker install smoke and watchdog suite (uncached; skips without Docker)
pnpm verify         # pre-push gate: CI portable checks/suites and publish dry-run
pnpm build          # build all publishable packages (excludes workspace root + website)
pnpm test           # fast package suites only; prints omitted suites (not the pre-push gate)
pnpm check          # package checks (excludes website) + workspace checks + aipm validation
pnpm check:api-report   # validate every checked-in api-report/*.api.md against the compiled surface (CI; no --local)
pnpm fix:api-report     # regenerate reports in api-report/*.api.md locally (--local; commit the diff)
pnpm audit:prod             # pnpm audit --prod --audit-level high (raw report)
pnpm check:dependency-audit # production + resolved bundled code, gated by scripts/audit-allowlist.json (CI: .github/workflows/dependency-audit.yml)
pnpm fix:lint-ts    # eslint --fix
pnpm fix:format     # prettier --write
pnpm clean          # run each project's clean target (dist/, API Extractor temp/, the website's build output) and reset the Nx cache
```

Use `pnpm verify` before pushing from macOS/Linux (POSIX shell), after `pnpm install --frozen-lockfile` with Node 24 and
the pinned pnpm. It sequentially runs build, check, API-report validation, fast tests,
serial daemon tests, crash recovery tests, Docker suites, script tests, standalone-consumer tests, fresh-install hook E2E,
and publish dry-run. The packaging tests require registry network access; the dry-run
does not publish. Nx caching still applies; `NX_SKIP_NX_CACHE=true pnpm verify` requests
fresh execution evidence. Sequential execution keeps daemon suites isolated and prevents
concurrent packaging/API-report builds from writing the same outputs.

CI-only coverage consists of GitHub checkout/toolchain setup and change filters, an install check
on a Windows runner (native Windows is not a supported platform; Windows users run under WSL 2, see
the README), and the separately filtered website build/link job. The Docker suites (the CLI install
smoke and the command-poll PID 1 watchdog) are run by the uncached `pnpm test:docker-smoke` and
record a skip if the Docker reachability probe fails or exceeds its five-second deadline, which
terminates the client with SIGKILL.
Report the skip as unverified Docker coverage. `apps/website` stays excluded from root
build/check/format/lint. Its existing CI link check does not prove copy-paste commands or
semantic documentation correctness. For a website change, build it with
`pnpm --filter @agentmonitors/website build`, run `pnpm --filter @agentmonitors/website run check:links`
(see [apps/website/README.md](apps/website/README.md)), and check the changed pages by hand.

The independent live advisory audit remains separate: run `pnpm check:dependency-audit`.
Script-suite audit fixtures/version floors do not replace that live query. Preset jq
reductions report skipped coverage when jq is unavailable locally; CI requires jq.

Per-package / single-test:

```bash
pnpm nx test @agentmonitors/core          # one project's full suite
pnpm --filter @agentmonitors/core exec vitest run src/runtime/service.test.ts   # one file (pnpm build first)
pnpm --filter @agentmonitors/core exec vitest run -t "high urgency"             # every test whose name matches (pnpm build first)
pnpm nx build @agentmonitors/core         # build a single project (and its deps)
```

**Development loop (use this while iterating; `pnpm verify` stays the pre-push gate):**

```bash
pnpm nx test @agentmonitors/core          # focused: the package you are editing (builds its deps first)
pnpm nx run-many -t build check test -p @agentmonitors/core @agentmonitors/cli   # focused: owner + named consumers
pnpm affected                             # affected: build/check, test, then check:api-report, for projects
                                          # changed since origin/main and their dependents (NX_BASE=<ref> to
                                          # override), including uncommitted and untracked files
```

Nx caches these targets locally (`.nx/cache`), so an unchanged rerun replays in about a second. The cache
contract (which root configs, cross-project files and host facilities each target hashes) is in
[`004`](docs/specs/004-validation-testing.md) §2.14 and guarded by `scripts/nx-cache-contract.test.ts`.
`pnpm affected` does not run `test:serial`, `test:kill-fault`, `test:docker-smoke`, `test:scripts`, lint/format or packaging checks. Run
`pnpm test:serial` too when you touch daemon, process, IPC, preset or command-lifetime code (see the
include list in `apps/cli/vitest.serial.config.ts`), `pnpm test:kill-fault` when you change what the daemon stores, and `pnpm test:scripts` (after `pnpm build`) when you touch `scripts/`.
The Nx daemon is disabled (`nx.json`) so host-facility fingerprints are re-checked on every run. Escalate to `pnpm verify` when you change shared compiler, test, lint, dependency, generator or
package-export configuration (`tsconfig.base.json`, `api-extractor.*.json`, `nx.json`, `project.json`,
`vitest*.config.ts`, `scripts/test-isolation/`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`),
or when it is unclear what a change affects. If a test reads a file outside its project, add that file to
the target's inputs (see `libs/core/project.json`) or the cache can replay a stale green.

The CLI binary is `agentmonitors` (from `@agentmonitors/cli`). Build, then run `node apps/cli/dist/index.cjs <cmd>`.
CLI tests that spawn the binary use that same bundle: `pnpm nx test @agentmonitors/cli` builds it first, but a direct
`vitest run` does not, and tests must never rebuild it ([`004`](docs/specs/004-validation-testing.md) §2.9).

### Important build ordering

`@agentmonitors/core`'s build is **three sequential steps**: `tsup` (bundle) → `tsc -p tsconfig.build.json`
(emit `.d.ts`) → `api-extractor run --local -c api-extractor.build.json` (roll up `dist/public.d.ts`, the
file `package.json#types` points at). `build` uses a dedicated, `apiReport`-**disabled** api-extractor
config (`api-extractor.build.json`, which extends the shared `api-extractor.base.json`) — it never writes
into `api-report/`, even with `--local`. `check:api-report`/`fix:api-report` use a separate,
`apiReport`-**enabled**, `dtsRollup`-**disabled** config (`api-extractor.report.json`) instead.
`check:api-report` runs only API Extractor against the existing declarations; Nx orders each check
after its own `build` and `^build`. Checks may run concurrently because they never write `dist/`.
`fix:api-report` has the same build prerequisites and runs only API Extractor with `--local`
to update reports. Both Extractor tasks consume build-owned declarations. This split exists because a single
shared config previously let `build`'s `--local` rollup step (scheduled as a dependency of a sibling
package's `check:api-report` via `^build`) silently rewrite the checked-in report before the non-local
validation ever read it (issue #285) — see `api-extractor.build.json`/`api-extractor.report.json` for the
per-package variants. Every published TypeScript package (`@agentmonitors/core`, `plugins/source-*`) has
its own checked-in API report. If you change a package's **public** API surface, regenerate its report
(`pnpm --filter <package> run fix:api-report`) and commit the diff, or CI's `check:api-report` step
(non-`--local` — it fails on drift instead of silently fixing it) rejects the PR. Downstream packages
(`apps/cli`, `plugins/*`) depend on `^build`, so build core first.
Direct package scripts bypass Nx and require a prior build; root `pnpm fix:api-report` schedules
the build prerequisites automatically.

## Pull requests

- Reference issues with `Refs #N`. Use `Closes #N` or `Fixes #N` only when the PR completes the
  issue's full acceptance criteria, because GitHub closes the issue on merge.
- A bug fix ships a regression test that fails before the fix. Daemon, CLI-surface and plugin-wiring
  changes get integration coverage; `apps/cli/src/commands/cli.integration.test.ts` shows the
  pattern, including making sure no daemon is left running.
- Before pushing, run the full `pnpm verify` gate described under [Commands](#commands) (it
  includes the serial daemon, crash recovery and script tests that `pnpm affected` leaves out, and `pnpm check:aipm`
  through `pnpm check`). CI's required **Check And Test** check passes only when the
  workspace, serial daemon, crash recovery and script-test jobs all pass.
- Answer every review comment before merge, with what you changed or why you didn't, and reply on a
  thread before resolving it.
- Never flip repo visibility, publish packages locally, or change repo secrets. Releases happen only
  through the CI pipeline.

## Conventions

- **TypeScript**: explicit named unions/interfaces for public contracts; Zod at IPC/process
  boundaries; avoid unsafe casts (document any that are unavoidable); prefer optional fields over
  `null` unless persistence/protocol requires `null`. Keep exported surfaces declaration-rollup
  friendly (api-extractor).
- **Tests**: vitest. Prefer integration coverage for daemon, CLI, and adapter behavior; some CLI
  tests are Docker-backed (`*.docker.test.ts`) and must stay deterministic. Prioritize tests for
  persistence/restart-safety, session isolation, diffing, and delivery timing.
- **Releases**: Changesets. Changes affecting published package behavior or public types need a
  changeset. The pre-commit hook (`scripts/check-no-major-changesets.mjs`) rejects every major
  changeset, so a major bump needs an issue authorizing it and a maintainer to land it; a
  standalone-consumer check (`pnpm test:standalone-consumer`, run in CI on every PR and pre-publish)
  validates the published packages work for external consumers. Its `plugins/source-*` coverage is
  validated against `PACKAGE_DIRS` in `scripts/publish-release-packages.mjs` (`pnpm test:scripts`
  proves the check fails loudly on drift), so a new bundled source can't ship silently untested.
  CI's `publish-dry-run` job runs on every push to `main` and manual run, and on a PR when it touches
  release collateral (`.github/workflows/ci.yml` holds the filter). It runs `pnpm publish:packages:dry-run` after a build to catch release-collateral defects —
  missing `CHANGELOG.md`, missing `publishConfig`, a built entry point `npm pack` wouldn't include,
  missing `engines.node`/`repository`/`bugs`/`homepage` metadata, or a missing `README.md`/`LICENSE`
  — on the PR that introduces them, not at release time. Every published package declares
  `engines.node` consistent with the CI-tested Node version (currently `>=24`, with Node 24 the version CI runs) — see
  `scripts/publish-release-packages.test.ts` for the assertion that keeps the two in sync.
  The Release workflow's "detect release work" gate is registry-driven (`scripts/release-gate.mjs`,
  tested by `scripts/release-gate.test.ts`): it runs when there are pending changesets **or** any
  current workspace version is still unpublished, deriving from the same `PACKAGE_DIRS` inventory as
  the publisher so the two can't drift. Because the publisher is idempotent, a partial publish
  reconciles on the next successful main CI run.

  New publishable package checklist: it must ship a `CHANGELOG.md` (minimal: `# <name>` /
  `## 0.0.0` / `- Initial release.`), because the changesets action fails without one; an entry in
  `PACKAGE_DIRS` in `scripts/publish-release-packages.mjs`; and the standard `publishConfig`. A new
  `plugins/source-*` package also goes in `SOURCE_PLUGINS` in `scripts/test-standalone-consumer.mjs`
  with a smoke assertion.

  Versioning: while changesets are pending, the Release workflow opens or updates a "Release
  packages" version PR that bumps versions and consumes the changeset files. Once that PR is
  merged, the next successful main CI run publishes the new versions from `main`.

- **Dependency audit**: production dependencies and code bundled into published builds must stay clean. Fix by upgrading a
  direct dependency (`libs/core`, `apps/cli`, `plugins/*` package.json) or, for a transitive
  advisory, a `pnpm-workspace.yaml` `overrides` pin — never a major bump without an issue explicitly
  authorizing it. A narrowly scoped, non-fixable advisory gets a reviewed, expiring entry in
  `scripts/audit-allowlist.json` instead of a blanket ignore; `pnpm check:dependency-audit`
  (`.github/workflows/dependency-audit.yml`, PR-path-filtered + scheduled) is the gate, and
  `scripts/check-dependency-audit.test.ts` includes a lockfile regression check (`pnpm why --json`)
  that the patched versions are actually resolved. Note: a `pnpm-workspace.yaml` `overrides` pin only
  fixes _this repo's own_ audit/build — it isn't carried into a published package's own dependency
  tree, so it doesn't protect an external `npm install` of an unbundled (non-`noExternal`) dependency
  path; only a direct package.json bump (or an upstream fix) does that.
  `@agentmonitors/core` therefore bundles its CEL stack (`cel-js` and its dependencies `chevrotain`,
  `@chevrotain/*`, `lodash-es`, `ramda`) into its build (`noExternal` in `libs/core/tsup.config.ts`)
  and lists `cel-js` as a `devDependency`, so consumers receive the patched versions this workspace resolves; their
  licenses ship in `libs/core/THIRD_PARTY_NOTICES.md`. Adding a bundled dependency means adding its
  notice there. The live gate rebuilds every published tsup package sequentially into fresh temporary
  output with `--metafile`, then audits the third-party inputs that contribute bytes to
  those outputs. This includes default-inlined development imports and injected tool
  code such as tsup's shims, even without a matching `noExternal` selector. Installed
  package identities must match exact versions in `pnpm-lock.yaml`. `noExternal` remains
  declared build intent; selectors absent from the bundle are reported without failing.
  Fresh audit builds require installed dependencies, not existing `dist` output, so CI
  runs the gate after its frozen install. The gate first runs a serialized workspace
  build with Nx caching disabled so the CLI sees fresh internal package exports. It
  then builds temporary metafiles without changing release artifacts. Build failure
  or missing metadata fails closed; stale output is never reused. The extra build
  cost avoids timestamp-based freshness assumptions. The production audit and exact bundled
  findings from a full audit share the scoped, expiring allowlist. Unbundled development
  tooling stays excluded; unsupported build/lock shapes or unreachable endpoints fail
  closed.
  `pnpm test:standalone-consumer` installs the packed packages outside the workspace
  and fails on any high/critical `npm audit --omit=dev` advisory (or if the audit cannot run).
- **Review priority**: durable-state bugs, session-isolation
  errors, and event loss during debounce/compaction/batching/restart come before style.
