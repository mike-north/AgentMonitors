# AGENTS.md

Guidance for AI coding agents (Codex and any agent that reads `AGENTS.md`) working in this
repository. Claude Code users: see [CLAUDE.md](CLAUDE.md), which covers the same ground in more
depth.

## Project

Agent Monitors is a **local-first monitoring system for agentic coding tools**: a local daemon turns
external changes (file edits, API responses, schedules) into durable, queryable work signals and
delivers them into tracked agent sessions. A pnpm + Nx monorepo: `libs/core` (`@agentmonitors/core`,
the host-agnostic engine), `apps/cli` (`@agentmonitors/cli`, bin `agentmonitors`, + the daemon/IPC
layer), and `plugins/source-*` ([bundled observation sources](docs/specs/003-source-plugins.md)).

## Specifications — consult, don't eagerly read

This project has a **canonical, code-verified specification set in [`docs/specs/`](docs/specs/)**
(index: [`docs/specs/README.md`](docs/specs/README.md)). It is the source of truth for _intended_
behavior and marks each rule as _current_ vs _target_.

**Read the one doc that matches your task — you do not need to read the set for unrelated changes.**
Use this map to decide relevance:

- [`001-monitor-definition.md`](docs/specs/001-monitor-definition.md) — `MONITOR.md` files,
  frontmatter schema, monitor identity
- [`002-runtime-delivery.md`](docs/specs/002-runtime-delivery.md) — runtime tick & scheduling, notify
  dispatch, event persistence, session projection, hook delivery, daemon/IPC, host adapters
- [`003-source-plugins.md`](docs/specs/003-source-plugins.md) — the source-plugin contract and the
  bundled sources
- [`004-validation-testing.md`](docs/specs/004-validation-testing.md) — validation surfaces and
  required test scenarios
- [`005-cli-reference.md`](docs/specs/005-cli-reference.md) — the `agentmonitors` command surface
- [`006-agent-integration.md`](docs/specs/006-agent-integration.md) — how deliveries reach an agent:
  the adapter/transport seam, hook-state transport, the Claude Code channel transport (target)
- [`000-principles.md`](docs/specs/000-principles.md) — the invariants (PP/SP/AP/BP/NP) the rest cite
- [`roadmap.md`](docs/specs/roadmap.md) — known current→target gaps ·
  [`glossary.md`](docs/specs/glossary.md) — terminology

When you change behavior, update the matching numbered doc and add one new entry file under
[`docs/specs/changelog/`](docs/specs/spec-changelog.md) (process in
[`004`](docs/specs/004-validation-testing.md) §5–6).
`pnpm specs:changelog` creates the ignored `docs/specs/changelog/HISTORY.generated.md`
view by concatenating entry bytes. Edit entries, never the generated view.

## Commands

```bash
pnpm test:docker-smoke # live Docker install smoke (uncached; skips without Docker)
pnpm verify     # pre-push gate: CI portable checks/suites and publish dry-run
pnpm build      # build publishable packages (Nx; build deps first)
pnpm test       # fast package suites only; prints omitted suites (not the pre-push gate)
pnpm check      # package checks (excludes website) + workspace checks + aipm validation
pnpm nx test @agentmonitors/core                                            # one package
pnpm --filter @agentmonitors/core exec vitest run src/runtime/service.test.ts   # one test file
pnpm affected   # build/check, test, check:api-report for projects changed since origin/main and their dependents
```

While iterating, use the focused command for the package you edit, then `pnpm affected`; both reuse
Nx's local cache. `pnpm affected` omits `test:serial`, `test:docker-smoke`, `test:scripts`, lint/format and packaging checks: also run
`pnpm test:serial` for daemon, process, IPC, preset or command-lifetime changes, and `pnpm test:scripts`
for `scripts/` changes.
Escalate to `pnpm verify` for shared configuration changes (`tsconfig.base.json`, `api-extractor.*.json`,
`nx.json`, `project.json`, Vitest configs, `scripts/test-isolation/`, root `package.json`, lockfile,
`pnpm-workspace.yaml`) or whenever the impact is unclear. The cache contract is
[004 §2.14](docs/specs/004-validation-testing.md#214-nx-cache-contract-current).

Use `pnpm verify` before pushing from macOS/Linux (POSIX shell). After `pnpm install --frozen-lockfile` with Node 24 and
the pinned pnpm, it sequentially runs build, check, API-report validation, fast tests,
serial daemon tests, Docker install smoke, script tests, standalone-consumer tests, fresh-install hook E2E,
and publish dry-run. Packaging tests need registry network access; the dry-run does not
publish. Nx dependency ordering and caching still apply; use
`NX_SKIP_NX_CACHE=true pnpm verify` when fresh execution evidence is required.

CI-only coverage: GitHub checkout/toolchain setup and change filters; Windows native
installation on a Windows runner; the separately filtered website build/link job.
The uncached `pnpm test:docker-smoke` runs the live install smoke and records a skip if the Docker
reachability probe fails or exceeds its five-second deadline, which terminates the client with SIGKILL. Report the skip as unverified Docker coverage. `apps/website` remains
excluded from root build/check/format/lint; its CI link check does not validate copy-paste
commands or semantic documentation correctness. Website changes need separate verification.
The independent live advisory audit runs separately via `pnpm check:dependency-audit`;
audit fixture/floor tests in `test:scripts` do not run that live gate. Local missing-jq
preset reductions are reported skips; CI requires jq.
See [004 §2.10](docs/specs/004-validation-testing.md#210-repository-pre-push-gate) for the
gate contract and the website decision still reserved for a human.

Note: every published TypeScript package (`@agentmonitors/core`, `plugins/source-*`) has a checked-in
API report (`<package>/api-report/*.api.md`). Changing a package's **public** API requires
regenerating its report (`pnpm --filter <package> run fix:api-report`) and committing the diff, or CI's
`pnpm check:api-report` (no `--local`) fails.
Report checks run only API Extractor after Nx builds the package and its dependencies. The report
config disables declaration rollups, so concurrent checks consume `dist/` without writing it;
the build config still emits the published `dist/public.d.ts`. Regeneration uses the same report
config with `--local`, after the same Nx build prerequisites, and only updates reports.
Direct package-script invocations bypass Nx and require a prior build; the root
`pnpm fix:api-report` command schedules those builds automatically.

## Invariants to respect

- Keep the **core host-agnostic**: Claude-specific hook names/behavior live in adapters
  (`libs/core/src/adapter/`), never in the runtime core.
- **Source vs runtime split**: sources own _how_ to observe and their change-detection state; the
  runtime owns _when_ to run, notify timing, persistence, projection, and delivery.
- **Session isolation + durability**: per-session state must survive daemon restarts; events project
  into _lead_ sessions only. _Unread_, _claimed_, and _acknowledged_ are distinct states.
- `low` / `normal` / `high` urgency are all first-class. Prefer Zod at IPC/process boundaries.
- Changes to published behavior or public types should include a Changeset.
