# AGENTS.md

Guidance for AI coding agents working in this repository. Agents that read `CLAUDE.md` load it
through that file; others read it directly. It holds only what every session needs. Full build,
test, release and dependency-audit detail, plus the TypeScript and test conventions, is in
[CONTRIBUTING.md](CONTRIBUTING.md). Task-specific routing (what a storage, source, adapter or
daemon change must also touch, and which checks prove it) is in the project skill at
[`.claude/skills/agentmonitors/`](.claude/skills/agentmonitors/SKILL.md); agents that do not
load skills can read its `SKILL.md` and the reference it points to.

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
process lifecycle/cleanup & power posture · [`009`](docs/specs/009-events-package.md) the standalone
events package · [`000`](docs/specs/000-principles.md)
the invariants the rest cite · [`roadmap`](docs/specs/roadmap.md) current→target gaps ·
[`glossary`](docs/specs/glossary.md) terminology. When you change behavior, update the matching doc
and add one new entry file under [`docs/specs/changelog/`](docs/specs/spec-changelog.md)
(process: [`004`](docs/specs/004-validation-testing.md) §5–6).
`pnpm specs:changelog` creates the ignored `docs/specs/changelog/HISTORY.generated.md`
view by concatenating entry bytes. Edit entries, never the generated view.

## Commands

pnpm + Nx monorepo. Use Node 24 and the pinned pnpm. The full command list, the `pnpm verify`
contents and the Nx cache contract are in [CONTRIBUTING.md](CONTRIBUTING.md#commands).

```bash
pnpm nx test @agentmonitors/core          # focused: the package you are editing (builds its deps first)
pnpm --filter @agentmonitors/core exec vitest run src/runtime/service.test.ts   # one file (run pnpm build first)
pnpm affected           # build/check, test, check:api-report for projects changed since origin/main and their dependents
pnpm test:serial        # also run for daemon, process, IPC, preset or command-lifetime changes
pnpm test:kill-fault    # also run for changes to what the daemon stores (crash recovery, about 10 minutes)
pnpm test:scripts       # also run for scripts/ changes (run pnpm build first)
pnpm check:workspace    # root lint, format, test-extension and spec-changelog checks (pnpm affected skips them)
pnpm verify             # pre-push gate; required for shared config changes or unclear impact
pnpm fix:api-report     # regenerate reports in api-report/*.api.md locally (--local; commit the diff)
```

- Changing a published package's **public** API (`@agentmonitors/core`, `plugins/source-*`) means
  regenerating its checked-in API report and committing the diff, or CI's `check:api-report` fails.
- The CLI binary is `agentmonitors`: build, then run `node apps/cli/dist/index.cjs <cmd>`. CLI
  tests spawn that bundle; `pnpm nx test @agentmonitors/cli` builds it first, a direct `vitest run`
  does not, and tests must never rebuild it ([004 §2.9](docs/specs/004-validation-testing.md)).
- If a test reads a file outside its project, add that file to the target's Nx inputs, or the cache
  can replay a stale green.
- Behavior or public-type changes to a published package need a Changeset. The pre-commit hook
  rejects every `major` changeset; a major bump needs an issue authorizing it and a maintainer.

## Architecture

### Packages

- `libs/core` (`@agentmonitors/core`) — host-agnostic engine. Owns parsing, schema, the source
  registry, the runtime tick loop, persistence, notify policy, session projection, hook-state, and
  adapters. This is where nearly all behavior lives. Each published TypeScript library (core and
  `plugins/source-*`) has a curated public API with a checked-in API Extractor report.
- `libs/events` (`@agentmonitors/events`) — standalone durable event log and reactions. It must not
  know about hosts, sources, monitors or workflows. Core moves onto it in steps
  ([009 §8](docs/specs/009-events-package.md)).
- `apps/cli` (`@agentmonitors/cli`, bin `agentmonitors`) — command surface + the daemon and its
  Unix-socket IPC layer. Thin wrapper over core (per AP6: CLI must not invent behavior the core
  doesn't define). See [`docs/specs/005-cli-reference.md`](docs/specs/005-cli-reference.md).
- `plugins/source-*` — [bundled observation sources](docs/specs/003-source-plugins.md), each a
  separately published package implementing the source contract.
- `apps/website` — public docs site (excluded from `build`/`check`; lags the specs).

### The core pipeline (read `libs/core/src/runtime/service.ts`)

Monitor files (folder `<id>/MONITOR.md` or flat `<id>.md`; see
[001](docs/specs/001-monitor-definition.md)) → `parseMonitor` → runtime tick scans + resolves the
`source` against the `SourceRegistry` → `source.observe()` returns observations → **notify
dispatch** (debounce/throttle/immediate, runtime-owned timing) → materialized into durable
`monitor_events` rows → **projected** into matching _lead_ sessions via `session_event_state` →
hook-state refreshed → **adapter** surfaces pending work at a delivery lifecycle
(`turn-interruptible` / `turn-idle` / `post-compact`).

Two paths differ from the file scan: ephemeral monitors are rebuilt from their stored declarations
([007](docs/specs/007-agent-facing-interaction.md)), and sources that offer `watch()` run through
`watchMonitors()` as an async iterator ([003](docs/specs/003-source-plugins.md)).

Key invariants this enforces (from `docs/specs/`):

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

### Runtime delivery storage

The runtime uses SQLite (better-sqlite3 + drizzle-orm) to store `monitor_events` and
`session_event_state` projections. Connection setup and schema migrations live in
`libs/core/src/storage/`. See [002 §12](docs/specs/002-runtime-delivery.md#12-durable-pending-work-current)
for how a resumed session catches up.

### Daemon vs in-process (a common gotcha)

`daemon run` is the long-running process that ticks on an interval and serves a Unix socket;
`session` / `events` / `hook` commands round-trip through that socket. But `daemon once` (single
tick) and a couple of fallbacks run **in-process without the socket** — see
[`docs/specs/002-runtime-delivery.md`](docs/specs/002-runtime-delivery.md) §10.

## Review priority

Durable-state bugs, session-isolation errors, and event loss during debounce, compaction, batching
or restart come before style. Prefer integration tests for
daemon, CLI and adapter behavior, and test the real input contract (stdin payloads, hooks.json
command strings), not a hand-built approximation.
