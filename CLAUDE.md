# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Agent Monitors is a **local-first monitoring system for agentic coding tools**: a long-running
local daemon turns external changes into durable, queryable work signals and delivers them into
tracked agent sessions at appropriate lifecycle points. Claude Code is the first host adapter, but
the core is host-agnostic.

**The canonical contract lives in [`docs/specs/`](docs/specs/)** (index:
[`docs/specs/README.md`](docs/specs/README.md)) — the source of truth for _intended_ behavior, with
each rule marked _current_ vs _target_. **Consult the doc that matches your task; you don't need to
read the set for unrelated changes.** Relevance map:
[`001`](docs/specs/001-monitor-definition.md) `MONITOR.md` files & frontmatter schema ·
[`002`](docs/specs/002-runtime-delivery.md) runtime tick, scheduling, notify, delivery, persistence,
daemon/IPC, adapters · [`003`](docs/specs/003-source-plugins.md) source-plugin contract & bundled
sources · [`004`](docs/specs/004-validation-testing.md) validation & required test scenarios ·
[`005`](docs/specs/005-cli-reference.md) `agentmonitors` CLI ·
[`006`](docs/specs/006-agent-integration.md) delivery transports (hooks, channels) & agent
integration · [`007`](docs/specs/007-agent-facing-interaction.md) act-on-signal verbs, ephemeral
monitors & observability · [`008`](docs/specs/008-reliability-process-hygiene.md) containment,
process lifecycle/cleanup & power posture · [`000`](docs/specs/000-principles.md)
the invariants the rest cite · [`roadmap`](docs/specs/roadmap.md) current→target gaps ·
[`glossary`](docs/specs/glossary.md) terminology. When you change behavior, update the matching doc
and add one new entry file under [`docs/specs/changelog/`](docs/specs/spec-changelog.md)
(process: [`004`](docs/specs/004-validation-testing.md) §5–6).
`pnpm specs:changelog` creates the ignored `docs/specs/changelog/HISTORY.generated.md`
view by concatenating entry bytes. Edit entries, never the generated view.

## Commands

pnpm + Nx monorepo (version pinned via package.json#packageManager). Package targets run through Nx with caching and dependency ordering; root scripts also run workspace and packaging checks directly.

```bash
pnpm test:docker-smoke # live Docker install smoke (uncached; skips without Docker)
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
pnpm clean          # remove dist/ + api-extractor temp/ dirs and reset the nx cache
```

Use `pnpm verify` before pushing from macOS/Linux (POSIX shell), after `pnpm install --frozen-lockfile` with Node 24 and
the pinned pnpm. It sequentially runs build, check, API-report validation, fast tests,
serial daemon tests, Docker install smoke, script tests, standalone-consumer tests, fresh-install hook E2E,
and publish dry-run. The packaging tests require registry network access; the dry-run
does not publish. Nx caching still applies; `NX_SKIP_NX_CACHE=true pnpm verify` requests
fresh execution evidence. Sequential execution keeps daemon suites isolated and prevents
concurrent packaging/API-report builds from writing the same outputs.

CI-only coverage consists of GitHub checkout/toolchain setup and change filters, Windows
native installation, and the separately filtered website build/link job. Docker smoke is
run by the uncached `pnpm test:docker-smoke` and records a skip if the Docker reachability probe
fails or exceeds its five-second deadline, which terminates the client with SIGKILL.
Report the skip as unverified Docker coverage. `apps/website` stays excluded from root
build/check/format/lint. Its existing CI link check does not prove copy-paste commands or
semantic documentation correctness; verify website changes separately. The human decision
on adding website coverage to the root gate remains open; see
[004 §2.10](docs/specs/004-validation-testing.md#210-repository-pre-push-gate).

The independent live advisory audit remains separate: run `pnpm check:dependency-audit`.
Script-suite audit fixtures/version floors do not replace that live query. Preset jq
reductions report skipped coverage when jq is unavailable locally; CI requires jq.

Per-package / single-test:

```bash
pnpm nx test @agentmonitors/core          # one project's full suite
pnpm --filter @agentmonitors/core exec vitest run src/runtime/service.test.ts   # one file
pnpm --filter @agentmonitors/core exec vitest run -t "high urgency"             # one test by name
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
`pnpm affected` does not run `test:serial`, `test:docker-smoke`, `test:scripts`, lint/format or packaging checks. Run
`pnpm test:serial` too when you touch daemon, process, IPC, preset or command-lifetime code (see the
include list in `apps/cli/vitest.serial.config.ts`), and `pnpm test:scripts` when you touch `scripts/`.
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

## Architecture

### Packages

- `libs/core` (`@agentmonitors/core`) — host-agnostic engine. Owns parsing, schema, the source
  registry, the runtime tick loop, persistence, notify policy, session projection, hook-state, and
  adapters. This is where nearly all behavior lives; it is the only published library with a curated
  public API (api-extractor rollup).
- `apps/cli` (`@agentmonitors/cli`, bin `agentmonitors`) — command surface + the daemon and its
  Unix-socket IPC layer. Thin wrapper over core (per AP6: CLI must not invent behavior the core
  doesn't define). See [`docs/specs/005-cli-reference.md`](docs/specs/005-cli-reference.md).
- `plugins/source-*` — [bundled observation sources](docs/specs/003-source-plugins.md), each a
  separately published package implementing the source contract.
- `apps/website` — public docs site (excluded from `build`/`check`; lags the specs).

### The core pipeline (read `libs/core/src/runtime/service.ts`)

`MONITOR.md` (folder-scoped, ID = parent dir name) → `parseMonitor` → runtime tick scans + resolves
the `source` against the `SourceRegistry` → `source.observe()` returns observations → **notify
dispatch** (debounce/throttle/immediate, runtime-owned timing) → materialized into durable
`monitor_events` rows → **projected** into matching _lead_ sessions via `session_event_state` →
hook-state refreshed → **adapter** surfaces pending work at a delivery lifecycle
(`turn-interruptible` / `turn-idle` / `post-compact`).

Key invariants this enforces (from `docs/specs/`, and the copilot rules):

- **Source vs runtime split**: sources own _how_ to observe and their own change-detection state
  (`nextState`); the runtime owns _when_ to run, notify timing, persistence, diffing, projection,
  and delivery. Don't move delivery logic into a source.
- **Host-agnostic core**: Claude-specific hook names / transcript behavior belong in
  `libs/core/src/adapter/claude.ts`, never in the runtime core. New hosts = new adapters.
- **Session isolation + durability**: per-session baselines, cursors, and unread state must survive
  daemon restarts and reboots; never share state across sessions unless explicitly modeling a
  projection. Events project into **lead** sessions only (subagent sessions are tracked, not
  auto-projected).
- **Three distinct delivery states**: _unread_, _claimed_, _acknowledged_ are not the same. Claiming
  a delivery never acknowledges it.
- **Urgency is first-class for all three** of `low` / `normal` / `high`, and is separate from recap
  and delivery format. `high` defaults to a 15s debounce settle, so it is _not_ instant.

### Two durable work models (do not conflate)

The repo persists **two** separate models in SQLite (better-sqlite3 + drizzle-orm):

1. **Runtime/session pipeline** — `monitor_events` + `session_event_state` (the authoritative
   monitor-delivery path).
2. **Legacy inbox** — `inbox_items` state machine (`queued → acked → in-progress →
completed|failed → archived`), exposed via `agentmonitors inbox …`. Still implemented and public,
   but **not** the authoritative path. See [`docs/specs/002-runtime-delivery.md`](docs/specs/002-runtime-delivery.md) §12.

### Daemon vs in-process (a common gotcha)

`daemon run` is the long-running process that ticks on an interval and serves a Unix socket;
`session` / `events` / `hook` commands round-trip through that socket. But `daemon once` (single
tick) and a couple of fallbacks run **in-process without the socket** — see
[`docs/specs/002-runtime-delivery.md`](docs/specs/002-runtime-delivery.md) §10.

## Conventions

- **TypeScript**: explicit named unions/interfaces for public contracts; Zod at IPC/process
  boundaries; avoid unsafe casts (document any that are unavoidable); prefer optional fields over
  `null` unless persistence/protocol requires `null`. Keep exported surfaces declaration-rollup
  friendly (api-extractor).
- **Tests**: vitest. Prefer integration coverage for daemon, CLI, and adapter behavior; some CLI
  tests are Docker-backed (`*.docker.test.ts`) and must stay deterministic. Prioritize tests for
  persistence/restart-safety, session isolation, diffing, and delivery timing.
- **Releases**: Changesets. Changes affecting published package behavior or public types should
  include a changeset. `scripts/check-no-major-changesets.mjs` blocks accidental major bumps; a
  standalone-consumer check (`pnpm test:standalone-consumer`, run in CI on every PR and pre-publish)
  validates the published packages work for external consumers. Its `plugins/source-*` coverage is
  validated against `PACKAGE_DIRS` in `scripts/publish-release-packages.mjs` (`pnpm test:scripts`
  proves the check fails loudly on drift), so a new bundled source can't ship silently untested.
  CI's `publish-dry-run` job (path-filtered to publishable package dirs, `scripts/`, and the release
  workflow) runs `pnpm publish:packages:dry-run` after a build to catch release-collateral defects —
  missing `CHANGELOG.md`, missing `publishConfig`, a built entry point `npm pack` wouldn't include,
  missing `engines.node`/`repository`/`bugs`/`homepage` metadata, or a missing `README.md`/`LICENSE`
  — on the PR that introduces them, not at release time. Every published package declares
  `engines.node` consistent with the CI-tested Node version (currently `>=24`, with Node 24 the version CI runs) — see
  `scripts/publish-release-packages.test.ts` for the assertion that keeps the two in sync.
  The Release workflow's "detect release work" gate is registry-driven (`scripts/release-gate.mjs`,
  tested by `scripts/release-gate.test.ts`): it runs when there are pending changesets **or** any
  current workspace version is still unpublished, deriving from the same `PACKAGE_DIRS` inventory as
  the publisher so the two can't drift. Because the publisher is idempotent, a partial publish
  reconciles on the next successful main CI run. See [`docs/release-process.md`](docs/release-process.md).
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
  `@agentmonitors/core` therefore bundles its CEL stack (`cel-js`, `chevrotain`, `@chevrotain/*`,
  `lodash-es`, `ramda`) into its build (`noExternal` in `libs/core/tsup.config.ts`) and lists them
  as `devDependencies`, so consumers receive the patched versions this workspace resolves; their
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
- **Review priority** (per `.github/copilot-instructions.md`): durable-state bugs, session-isolation
  errors, and event loss during debounce/compaction/batching/restart come before style.
