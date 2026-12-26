# 005 — CLI Reference

> **Status:** Draft
> **Depends on:** [000-principles.md](./000-principles.md), [002-runtime-delivery.md](./002-runtime-delivery.md), [003-source-plugins.md](./003-source-plugins.md)
> **Covers:** the `agentmonitors` command surface — purpose, arguments, flags, output shape, and current-vs-target status of every command

---

## §1 Overview

The binary is named **`agentmonitors`** and is described as _"Durable observation and event delivery for AI agents"_. `--version` is never a hardcoded literal — `apps/cli/src/index.ts`'s `getVersion()` reads it from the CLI package's own `package.json` at runtime, so it always tracks the published release. Do not record a specific version value here; it will drift.

Per AP6, all public CLI behaviour must be derivable from core contracts. The CLI wraps `@agentmonitors/core` and five bundled source packages (`@agentmonitors/source-file-fingerprint`, `@agentmonitors/source-api-poll`, `@agentmonitors/source-command-poll`, `@agentmonitors/source-schedule`, `@agentmonitors/source-incoming-changes`).

### Output formats (`--format`)

Structured-output commands — `events list`, `scan`, `monitor history`, `monitor explain`, and `source list` — support three output formats via `--format`:

| Value  | Description                                                                                                                                                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toon` | TOON (Token-Oriented Object Notation) — a compact, human-readable encoding optimised for agent context windows. Losslessly encodes the same data model as JSON with ~40% fewer tokens for typical monitor output shapes. Uses `@toon-format/toon` `encode()`. |
| `json` | JSON (`JSON.stringify(value, null, 2)`). Adding TOON did not change JSON rendering; later additions to individual command data models are documented with those commands.                                                                                     |
| `text` | Human-readable plain text (columnar tables, one record per line). Intended for interactive terminal use by authors.                                                                                                                                           |

**Default (auto-detect):** when `--format` is omitted, the CLI detects whether it is running inside an agentic TUI (agent context) or an interactive human terminal, and selects the appropriate format automatically:

- **Agent detected** → `toon`. Detection is powered by `is-agentic-tui`, which inspects well-known environment variables set by Claude Code (`CLAUDECODE=1`, `CLAUDE_CODE_ENTRYPOINT`), Cursor (`CURSOR_AGENT=1`), Gemini CLI (`GEMINI_CLI=1`), and others.
- **Human (interactive terminal)** → `text`.
- An explicit `--format` flag **always wins** and bypasses detection.

**Design invariants:**

- TOON is a **terminal rendering transform only** — durable storage (SQLite `monitor_events`, snapshots, source state, hook-state files) and the daemon IPC wire remain JSON everywhere.
- TOON support itself does not change `--format json`; individual command data models can evolve.
- TOON round-trips losslessly: `decode(encode(value))` equals the original JSON value. Tests assert this property for every structured-output command.

### In-process vs. socket commands

Commands divide into two transport modes:

| Mode                                   | Commands                                                                                                                                                       | Mechanism                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In-process** (no socket)             | `init`, `validate`, `scan`, `monitor test`, `source list`, `schema generate`, `daemon once`                                                                    | Operates directly on the filesystem and/or SQLite database. No daemon socket required.                                                                                          |
| **Daemon socket** (Unix domain socket) | `daemon run`, `daemon status`, `daemon stop`, `session open/close/list`, `events list/ack`, `hook claim`, `hook deliver`, `monitor history`, `monitor explain` | Sends JSON-RPC-style messages over a Unix domain socket via `callDaemon()` in `daemon-ipc.ts`.                                                                                  |
| **Daemon (agent-facing, _target_)**    | `snapshot`, `diff`, `summary`, `watch`, `inspect` (§14)                                                                                                        | Round-trip the daemon; transport (loopback HTTP vs the Unix socket) is an implementation detail ([007 §2.3](./007-agent-facing-interaction.md)). Read-only or declaration-only. |

**`daemon once` is notable:** although it lives under the `daemon` command group, its implementation in `runtime-client.ts` (`daemonTickClient`) calls `createRuntime()` and `runtime.tick()` directly without using the socket. It is a single-tick in-process run, not a socket call. This is consistent with [002-runtime-delivery.md](./002-runtime-delivery.md).

**`session open/close/list` and `events list/ack` are socket-first with a no-daemon store path (_current_, issue #802):** each round-trips the daemon socket when one accepts the connection. When **no daemon accepted the connection** (`DaemonConnectionError` with `requestSent === false`), the command runs the **same** core method (`openSession`, `closeSession`, `listSessions`, `listEvents`, `acknowledgeSession`) in-process against the workspace's persisted store, resolved by `resolveWorkspaceDbPath()` for `--workspace` (default: `CLAUDE_PROJECT_DIR`, else the default workspace below; `session open` ignores `CLAUDE_PROJECT_DIR`, so run a headless consumer from the workspace or pass `--workspace` to every command), and prints `No daemon running — used the persisted store for this workspace directly.` on **stderr**, so stdout stays exactly the command's output (`--format json` and `--format id` remain parseable). A daemon's refusal is reported as before. Two guards keep the store path from acting on the wrong store or behind a live daemon: a socket named by `--socket` or `AGENTMONITORS_SOCKET` **without** `--workspace` names a daemon, not a store, so with that daemon down the command keeps the no-daemon diagnostic (exit 1); and when the contacted socket is not the workspace's own, the workspace's own socket is probed first and a daemon answering there refuses the store path (exit 1). Neither guard sees a daemon bound to another socket over the same database, or one that starts between the probe and the write. So the one write whose safety depends on a daemon's memory is refused on the store path: a bare `events ack` (no `--event-ids`) skips rows leased by in-flight delivery reservations (issue #300), which exist only in a live daemon's memory, so with no daemon reachable `events ack` requires `--event-ids` (exit 1 otherwise, nothing acknowledged). Because these commands now succeed with no daemon, they are not a liveness probe; use `daemon status`. A request a daemon **received** but never answered (`requestSent === true`) is reported as an unknown outcome (exit 3) and is **never** applied in-process, because the daemon may already have applied it — the same rule as `monitor retry`. This is the headless consumer path: with no resident process, a timer runs `daemon once`, which projects new events into every lead session of the workspace, then the consumer reads and acknowledges its own session's unread events:

```bash
SESSION=$(agentmonitors session open --host-session-id ci-watcher --format id)  # idempotent: resumes the same session
agentmonitors daemon once
agentmonitors events list --session "$SESSION" --unread --format json  # act on each event …
agentmonitors events ack --session "$SESSION" --event-ids "$HANDLED_IDS"
```

The consumer acknowledges exactly the ids it handled. Unacknowledged events stay unread across runs, so a consumer that crashes before `events ack` sees them again on its next run. `events list` and `events ack` count as the session's activity, so a consumer that polls more often than the inactivity threshold stays active without reopening; one that stops goes dormant (002 §6.2), and its next read or `session open` with the same host session id resumes it. Covered by `apps/cli/src/commands/headless-consumer.integration.test.ts`.

**`monitor history` and `monitor explain` are socket-first but degrade gracefully:** both round-trip the daemon socket when one is reachable, but on a genuine connection failure they fall back to reading the persisted SQLite store **in-process** (via `daemonStatus`-style `createRuntime()` calls — `listObservationHistoryInProcess` / `explainMonitorInProcess` in `runtime-client.ts`). This keeps read-only diagnosis working after `daemon once` with no daemon running (#150). See their sections in §6 for the banner and remediation semantics.

### Default workspace (_current_, issue #903)

A command that would take the current directory as its workspace takes instead the nearest
directory, from the current one upwards, that holds `.claude/agentmonitors.local.md` or a
`.claude/monitors` directory (`findWorkspaceRoot()` in `workspace-resolution.ts`). With no match,
the workspace is the current directory. `~/.claude/monitors` holds user-level monitors, so it does
not make the home directory the workspace of the directories below it; an enabled home directory
does.

The walk is bounded:

- It checks the git root (a directory holding a `.git` directory or file), the home directory or the
  filesystem root and goes no further, so from below home it never climbs above it.
- A marker above the current directory counts only when the current user owns the directory, its
  `.claude` and the marker, and neither directory is world-writable. Another user's marker (in
  `/tmp`, say) never chooses the socket or store. The current directory itself is not checked: it
  is the workspace either way.
- It follows the physical path (`process.cwd()`), not `$PWD`: from a symlinked directory it walks up
  from the link's target.

- An explicit `--workspace` is used as given.
- `CLAUDE_PROJECT_DIR`, when set, wins over the walk for `daemon status`/`stop`, `session
list`/`close`, `events list`/`ack`, and the socket lookup of a command given no `--workspace`.
  `daemon once`/`run`, `doctor`, `verify`, `session open` and `monitor test`/`explain`/`history`/`retry`
  do not take their workspace from it, so in an unmarked subdirectory where it names that
  subdirectory, the two groups can act on different workspaces.
- The rule applies to `daemon once`/`run`/`status`/`stop`, `doctor`, `verify`, `session
open`/`list`/`close`, `events list`/`ack`, `hook claim`, `post`, `watch`, `monitor
test`/`explain`/`history`/`retry`, and the not-enabled notice of `validate`/`scan`.
- With no monitors directory named, `daemon once`/`run` and `monitor explain` read the
  `.claude/monitors` of the workspace, whether named with `--workspace` or found.
- A monitors directory given to `daemon once`/`run` is relative to the current directory. When it does
  not exist, no `--workspace` is given and the walk found another workspace, they exit 1 rather than
  observe nothing for that workspace.
- It does not apply to `init`, which sets up the current directory; to `session start`/`end` and
  `hook deliver`, which take the workspace from the hook payload's `cwd`, then
  `CLAUDE_PROJECT_DIR`, then the process cwd; or to `channel serve`, which is started like a hook
  and takes `--workspace`, `CLAUDE_PROJECT_DIR`, then the process cwd. The `[path]` of
  `validate`/`scan` stays relative to the current directory.

Verified by `apps/cli/src/workspace-resolution.test.ts` and
`apps/cli/src/commands/workspace-resolution.integration.test.ts`.

### Socket path resolution

The base daemon socket path is resolved in this priority order (implemented in `daemon-ipc.ts`):

1. `--socket <path>` CLI flag (where present)
2. `AGENTMONITORS_SOCKET` environment variable
3. `<dbDir>/agentmonitors.sock` (defaults to `~/.local/share/agentmonitors/agentmonitors.sock`)

If the resolved path exceeds 100 bytes (Unix socket limit), it falls back to `/tmp/agentmonitors-<uid>/agentmonitors-<sha256-prefix>.sock` in an owner-only directory ([002 §10.3](./002-runtime-delivery.md#103-socket-path-resolution)).

Manual daemon commands that operate on the active project — `session open`, `session close`,
`session list`, `events list`, `events ack`, `hook claim`, `doctor`, `daemon status`, `daemon
stop`, `monitor history`, and `monitor explain` — insert the enabled workspace's socket between
steps 2 and 3 via `resolveManualDaemonSocketPath()` in `manual-daemon.ts`. With no `--socket` and
no `AGENTMONITORS_SOCKET`, they read `.claude/agentmonitors.local.md` from the command workspace
(`--workspace` for `session open`/`doctor`/`monitor explain`/`monitor history`; otherwise
`CLAUDE_PROJECT_DIR` when set, then the default workspace above). If that file has `enabled: true`, the command
uses **either** the persisted `socket:` value (if one has been written, e.g. by a lazily-booted
daemon) **or**, when nothing has persisted one yet, the derived per-workspace socket
(`workspacePaths()` — issue #335). Outside an enabled workspace, the global default in step 3 is
unchanged.

**`monitor history` and `monitor explain` unified with `doctor`/`daemon status`/`session open`
(issue #374):** before this fix, both commands resolved their socket via the bare `resolveSocketPath()`
global default, bypassing `resolveManualDaemonSocketPath()` entirely — so a daemon booted for the
current workspace (e.g. lazily by a Claude Code session) was invisible to `monitor history`/`monitor
explain` unless `--socket` was passed explicitly, even though `doctor`/`daemon status` could see it
flagless from the same directory. Both commands, and their no-daemon in-process SQLite fallback
(`explainMonitorInProcess`/`listObservationHistoryInProcess` in `runtime-client.ts`), now resolve the
same workspace-scoped socket and db (`resolveWorkspaceDbPath()` in `workspace-db-path.ts`) that
`doctor` uses — keyed off `--workspace` (defaulting to the process cwd, same as `doctor`). For `monitor
history`, `--workspace` already existed as an opt-in row filter (issue #345/#307); it now also
selects which workspace's daemon/db to reach, since the workspace whose history you asked for is also
the daemon you want to reach.

**`daemon run`/`daemon once` themselves resolve their bind/read socket and db the same way** (issue
#335): with no `--socket`/`AGENTMONITORS_DB`/`AGENTMONITORS_SOCKET` overrides, an enabled workspace
binds to its persisted-or-derived per-workspace socket/db, not the bare global default — so a
directly-invoked `daemon run` (as the Getting Started guide instructs) always agrees with `doctor`,
`session open`/`list`, and `daemon status`/`stop` about which daemon and which durable state they are
each looking at. See §9.1–§9.2 and §15.

When those manual daemon commands cannot reach the resolved socket, they report a single actionable
stderr line that says no daemon is running for this workspace, tells the author to start one with
`agentmonitors daemon run` or let the plugin start it automatically when a Claude Code session
opens, and points at `agentmonitors doctor` for the full workspace-health picture (issue #331 —
`NO_WORKSPACE_DAEMON_MESSAGE` in `apps/cli/src/manual-daemon.ts`). They exit non-zero and do not
expose a raw `DaemonConnectionError` stack trace. Daemon-side application errors are still surfaced
as normal command errors and, where a command supports `--format json`, still use the command's
JSON error shape.

### Database path resolution

The runtime SQLite database is resolved in this priority order (implemented in `db-path.ts` for the
bare global default, and `workspace-db-path.ts`'s `resolveWorkspaceDbPath()` for every
workspace-aware command — `doctor`, `daemon run`, `daemon once`, `daemon status`'s in-process
fallback, and `session start`'s lazy boot):

1. `AGENTMONITORS_DB` environment variable — wins outright (tests/overrides)
2. An enabled workspace (`.claude/agentmonitors.local.md` has `enabled: true`): the persisted `db:`
   value if one has been written, else the derived per-workspace db (`workspacePaths()` — SHA-256 hash
   of `resolve(workspacePath)`, at `agentmonitors/workspaces/<hash>/inbox.db` under
   `XDG_DATA_HOME` when set and not empty, else `~/.local/share`)
3. A not-enabled workspace (no project-scoped daemon to isolate to): the shared global default,
   `~/.local/share/agentmonitors/inbox.db`

Prior to issue #335, step 2 applied only to `doctor` and `session start`'s lazy boot; `daemon
run`/`daemon once` invoked directly (with no overrides) always used step 3 regardless of whether the
workspace was enabled, so they wrote to a different SQLite file than `doctor` read from.

> Note: no `--db` flag is exposed at the top-level program; `resolveDbPath()` accepts an optional
> override argument but it is not wired to a commander option in the current codebase.

---

## §2 `init` — Bootstrap the project, or scaffold a monitor

**Source:** `apps/cli/src/commands/init.ts`
**Status:** Fully implemented

### Purpose

`init` has two forms, selected by whether a `<name>` argument is present:

- **`init <name>`** — the **scaffold** form. Creates a new monitor directory under a base directory and writes a template `MONITOR.md` for the chosen observation source. Behavior is unchanged from prior releases.
- **`init`** (no name) — the **bootstrap** form. A one-shot project onboarding that enables monitoring, fixes `.gitignore`, optionally scaffolds a first monitor, validates the result, and prints a next-steps summary. This automates the manual steps previously documented only in the `setup-monitors` skill, so time-to-first-signal no longer requires reading docs.

### Usage

```
agentmonitors init [name] [options]
```

| Argument / Flag     | Type                  | Default               | Description                                                                                                                                                                                                                                        |
| ------------------- | --------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[name]`            | positional (optional) | —                     | Monitor name, becomes the subdirectory name. **Omit to run the project bootstrap** instead of scaffolding one monitor.                                                                                                                             |
| `--dir <dir>`       | option                | `.claude/monitors`    | Base directory for monitors                                                                                                                                                                                                                        |
| `--host codex`      | option                | —                     | Bootstrap form only. Merge Codex workspace hooks and print the next steps.                                                                                                                                                                         |
| `--type <type>`     | option (choices)      | `file-fingerprint`    | Observation source type — `file-fingerprint`, `api-poll`, `command-poll`, `schedule`, `incoming-changes` — or a **preset**: `pr-review`, `my-prs` (see [Presets](#presets-pr-review-and-my-prs))                                                   |
| `--enable-only`     | boolean               | —                     | Bootstrap only: enable the project and fix `.gitignore`, then stop (no monitor, no prompts)                                                                                                                                                        |
| `--yes`             | boolean               | —                     | Bootstrap non-interactively: accept defaults and scaffold a starter monitor without prompting                                                                                                                                                      |
| `--glob <pattern>`  | option (repeatable)   | —                     | Scaffold form only. Seeds `watch.globs` (`file-fingerprint`) or `watch.paths` (`incoming-changes`), value-preserving; rejected for any other `--type`                                                                                              |
| `--command <token>` | option (repeatable)   | —                     | Scaffold form only. Seeds `watch.command` argv for `--type command-poll`, **one argv token per flag** (order-preserving, no shell/whitespace splitting); rejected for any other `--type`                                                           |
| `--name <name>`     | option                | derived from `[name]` | Scaffold form only. Seeds the frontmatter `name:` field, value-preserving (distinct from the positional `[name]`, which sets the directory). Omit to derive a readable form of `[name]` (see below) instead of the template's literal placeholder. |
| `--urgency <level>` | option (choices)      | —                     | Scaffold form only. Seeds the frontmatter `urgency:` field: `low`, `normal`, `high`                                                                                                                                                                |

`--enable-only` and `--yes` are only meaningful for the bootstrap form; when a `<name>` is given, `init` takes the scaffold path. `--enable-only` is then rejected with a non-zero exit, like `--host`, and nothing is scaffolded; `--yes` is ignored. `--type` applies to both forms: it selects the scaffolded monitor's source type in the scaffold path, and (when `--yes` scaffolds a starter monitor) overrides the bootstrap form's default source type. `--glob`/`--command`/`--name`/`--urgency` are consumed only by the scaffold form; the bootstrap form accepts but ignores them (non-goal — bootstrap behavior is unchanged, issues #330, #388).

`init --host codex` writes absolute paths to the Node executable and the CLI entry, quoted for
Codex's default POSIX hook shell (`$SHELL -lc`, falling back to `/bin/sh`), so hooks use that
installation even when Codex supplies a different `PATH`. An
invocation through the launcher records the resolved CLI entry.
Each command ends with the reserved shell comment `# agentmonitors:codex-hook:v1`, which identifies it as an AgentMon
hook even if its installation is later removed. The comment does not change the arguments.
The installer refuses known
temporary package-runner locations or entries without the `@agentmonitors/cli` package manifest before changing the workspace; install the CLI persistently
and run init from that installation instead. Paths containing backslashes, and Node or CLI paths
inside the Codex home, are refused; use an installation outside that home without backslashes in
its paths. Codex workspace hooks are POSIX-only for now; on Windows, set them up in a supported
POSIX workspace. Existing equivalent bare AgentMon hooks are updated in place. If removing a
duplicate would shift a user hook's approval position, init refuses and asks for manual resolution.
Other hooks and metadata are preserved. Changing a command requires approving the hooks again in the Codex TUI. Init also
refuses invalid JSON or event arrays and prints the folder-trust step. `--host` is rejected in the
named scaffold form. See [006 §11.8](./006-agent-integration.md#118-codex-app-server-transport-target).

### Scaffold form (`init <name>`)

Human-readable only (no `--format` flag). Byte-for-byte unchanged by the bootstrap addition **when no seed flag is passed**, except for the trailing `doctor` pointer (issue #331) and the `verify` pointer (issue #408; see below).

- **Success:** prints `Created monitor: <dir>/<name>/MONITOR.md` followed by a hint to run `agentmonitors validate <dir>` and `agentmonitors doctor`, then a line recommending `agentmonitors verify <name> --dir <dir>` to prove the monitor delivers end-to-end — with `--manual` appended for any `--type` other than `file-fingerprint` (issue #408; `verify`'s auto-trigger, [§16](#16-verify--prove-a-monitor-delivers-end-to-end), only fabricates a change for `watch.globs`-based sources today). For `--type schedule` the line instead says to set `cadence.cron` to `* * * * *` for the test and run `verify … --manual --timeout-ms 150000`, because `verify` requires a timeout for cron monitors and waits for a matching minute; the bootstrap form prints the same advice. The schedule scaffold sets no `watch.label`, so an edited cron cannot leave a stale event title.
- **Failure (duplicate):** prints to stderr `Monitor already exists: <dir>/<name>/MONITOR.md`; exits with code 1.
- **Failure (unsupported seed):** `--glob` on a `--type` with no path-pattern list in its template (`api-poll`, `command-poll`, `schedule`, `pr-review`, `my-prs`) prints to stderr `--glob is not supported for --type <type> (only file-fingerprint and incoming-changes have a path-pattern list)`; exits with code 1. No directory is created. `--command` on any `--type` other than `command-poll` prints to stderr `--command is not supported for --type <type> (only command-poll has a seedable command: argv array; the pr-review and my-prs presets ship a fixed gh query)`; exits with code 1. No directory is created. The presets deliberately reject `--command`: their `gh` query and its `--jq` reduction are the preset (see [003 §11.9](./003-source-plugins.md)), and replacing the argv would leave the monitor body describing transitions the new command cannot produce.

When the current directory's workspace is not enabled, the next steps name
`agentmonitors init --enable-only` before the `verify` command, which would otherwise fail there.

#### Seed flags (`--glob`, `--command`, `--name`, `--urgency`)

Each seed flag, when passed, replaces the corresponding field in the chosen `--type`'s template with the value given — value-preserving, not byte-for-byte: `--name`/`--glob`/`--command` values are re-emitted as single-quoted YAML scalars. The rest of the template (comments, other fields, body) is unchanged. `--glob` is repeatable (`--glob a --glob b` seeds a two-entry list) and is only meaningful for the two source types whose template has a path-pattern list: it writes `watch.globs` for `file-fingerprint` and `watch.paths` for `incoming-changes` (the field name differs per source; see [001 §2](./001-monitor-definition.md)). Values are re-emitted as single-quoted YAML scalars (`'` doubles to `''`), so arbitrary text — including embedded quotes, colons, or `#` — round-trips safely through `validate`. A scaffold with seed flags applied still passes `agentmonitors validate` (same as the zero-flag template).

#### Command-poll scaffold (`--command` and the untouched-default warning)

`command-poll`'s `watch.command` is an argv array run directly with **no shell** (spec [003 §"command-poll"](./003-source-plugins.md)); it is the entire intent of the monitor, and — unlike `file-fingerprint`'s `globs:` — there is no universally-sensible default. `--command` is repeatable and seeds that argv **one token per flag, order-preserving**: `--command git --command status --command --porcelain` yields `command: [git, status, --porcelain]`. Each token is emitted as a single-quoted YAML scalar, so a leading-dash token (`--porcelain`), embedded spaces, `#`, or `:` round-trip verbatim; the CLI never whitespace-splits a value, so it never invents shell semantics the source doesn't have. For a pipeline, seed a shell explicitly (`--command sh --command -c --command 'git status -sb | grep ahead'`). `--command` is rejected for any other `--type` (see the unsupported-seed failure above).

When `--command` is **omitted**, the scaffold keeps its illustrative default (`ls`, a listing of the project root that works in any directory) so the monitor still validates and runs. The scaffold's comments show both the argv form and the `sh -c` form. Because that default validates and runs, a scaffold left untouched silently watches the wrong thing for any other intent (issue #388). To keep that from passing as if configured, **`validate` emits a soft, non-fatal warning** for a `command-poll` monitor whose `watch.command` still equals the exact untouched default (see [§3](#3-validate--validate-monitor-files)). The warning does not mark the monitor invalid or change the exit code; if that listing is the real intent, it is safe to ignore.

**`--name` default (issue #375).** Unlike `--glob`/`--urgency`, `name:` is _always_ seeded on the scaffold path — never left as the template's literal placeholder. When `--name` is omitted, the value derives from the positional `[name]`: its `-`/`_`-separated segments are joined with spaces and the first segment is capitalized (e.g. `watch-docs` → `Watch docs`; `watchdocs` → `Watchdocs`). `--name` overrides this derivation with its own value, verbatim.

### Bootstrap form (`init`)

Runs against the current working directory. Performs, in order:

1. **Enable the project.** If `.claude/agentmonitors.local.md` does not already declare `enabled: true`, writes it with the minimal enable shape from the `setup-monitors` skill (`enabled: true` plus the "safe to delete" coordination-state note). An already-enabled file is left untouched so a re-run never clobbers socket/db fields a prior `session start` persisted.
2. **Fix `.gitignore`.** Ensures `.gitignore` contains the line `.claude/*.local.*` — appends it (creating the file if absent) when missing; a no-op when already present. Never duplicated across runs.
3. **Offer a first monitor.** Interactively (only on a TTY, and only when neither `--yes` nor `--enable-only` is given) prompts for a source type **or preset** — the two are listed as separate categories, matching the "not source types" distinction above, so the prompt and its "unknown" error never imply a preset is a kind of source (issue #444 review, finding 7) — and a monitor name, then scaffolds it through the same path as `init <name>`. `--yes` scaffolds the default monitor (`file-fingerprint`, name `my-monitor`, overridable with `--type`) with no prompt. `--enable-only` skips this step. A non-interactive invocation (non-TTY stdin) without `--yes` never prompts or hangs: it skips scaffolding and tells the caller to pass `--yes` or use `init <name>`.
4. **Validate.** When a monitor was scaffolded, runs the `validate` command in-process against the monitors directory and prints its result.
5. **Summarize.** Prints a "what happens next + how to verify" summary: automatic startup is conditioned on the Claude Code plugin being present ("If you're using the AgentMon Claude Code plugin, monitoring starts automatically the next time you open a Claude Code session"), with the manual `agentmonitors daemon run <dir> --detach` alternative stated on the very next line for any other host or bare-terminal setup (issue #338 item 3 — the prior unconditional "starts automatically" phrasing overpromised outside Claude Code; the `--detach` form is named rather than a bare `daemon run` so a reader who follows the line literally gets a backgrounded daemon instead of an occupied terminal, issue #389 P1 — see [§9.2](#92-daemon-run--continuous-loop)); a one-shot `daemon once` check; a pointer to `agentmonitors doctor` as the health-check next step (issue #331 — `doctor` is otherwise undiscoverable outside `--help`); and — when a monitor was created — how to verify it fires: `monitor test` for a dry-run, and `agentmonitors verify <name> --dir <dir>` (with `--manual` for any non-`file-fingerprint` type) as the real, CLI-only, one-command proof that it delivers end-to-end ([§16](#16-verify--prove-a-monitor-delivers-end-to-end)). The `setup-monitors` skill's "Verify It Fires" section is still named as a plugin-only supplement, never the sole pointer — a no-plugin/no-docs CLI user must not dead-end there (issue #408). The idempotent "nothing to change" re-run summary carries the same `doctor` pointer.

**Events recorded before enabling (_current_, issue #903).** A not-enabled directory records into
the shared store, and enabling moves the workspace to its own store
([Database path resolution](#database-path-resolution)). Both `init --enable-only` and bare `init`,
including a re-run with nothing to change, say how many shared-store events carry this directory's
workspace and name that store. They print an `AGENTMONITORS_DB=... events list --session <id>
--socket <shared socket> --workspace <dir>` command for up to three sessions that hold such events
or, when no session does, an `AGENTMONITORS_DB=... events list --socket <shared socket>
--workspace <dir>` command. Naming the shared daemon's socket keeps the command off the project's
own daemon, so it reads the shared store whether or not either daemon is running. The one guard it
relaxes: with `AGENTMONITORS_DB` naming the shared store and the workspace's daemon using another,
`events list` reads the store even while that daemon answers. Events are not migrated.

**Running daemon:** when a daemon started before the project was enabled still observes this
workspace on the global socket, the bootstrap prints a warning naming its pid and the exact
`agentmonitors daemon stop --socket <path>` command (002 §10.3). This includes a no-op re-run.

**Idempotency:** re-running the bootstrap on an already-enabled project whose `.gitignore` is correct (and, for `--yes`, whose default monitor already exists) changes nothing and prints an "already set up — nothing to change" message. Exits 0.

For `--host codex`, the bootstrap summary says Codex SessionStart registers the session and starts the daemon when needed. It ends with numbered next steps, also on a re-run: start `codex` and accept folder trust, review and approve the hooks with `/hooks`, run `agentmonitors doctor`, and follow the [check without Codex](https://agentmonitors.io/docs/agent-integration#check-your-setup-without-codex). When this run created `.codex/hooks.json`, init adds it to `.gitignore`, because its commands hold machine-specific paths, unless Git already ignores it or a `!` rule un-ignores it. For a file that already existed, it leaves `.gitignore` alone. In every case, unless Git already ignores the file (`git check-ignore`; a tracked file is not ignored), init warns not to commit the AgentMon hooks. Outside a Git repository, both checks fall back to the exact `.codex/hooks.json` line in `.gitignore`. Bare `init` without `--host` ends by naming `agentmonitors init --host codex`. A linked worktree refuses installation without writing and names the main checkout where Codex loads hooks.

**Exit codes:** exits 0 on success (including a no-op re-run). A linked worktree refusal exits non-zero. Scaffold-form duplicate errors still exit 1.

### Templates

Each source produces a distinct starter frontmatter block:

| Source             | Key config fields in template                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `file-fingerprint` | `globs: ['**/*.ts']`                                                                                                     |
| `api-poll`         | `url`, `method: GET`, `interval: 5m`; `change-detection.strategy` omitted so the source infers from `Content-Type`       |
| `command-poll`     | `command: [ls]`, `interval: 5m`, `change-detection.strategy: text-diff`                                                  |
| `schedule`         | top-level `cadence.cron: '0 9 * * 1-5'`, `cadence.timezone: UTC` ([001 §3.1](./001-monitor-definition.md#31-watch))      |
| `incoming-changes` | `paths: ['path/to/watch/**']` (a placeholder to replace); no `branch`, so it follows `HEAD`                              |
| `pr-review`        | `command-poll` over `gh pr list` (no `--repo`), `key: pr-review`, `interval: 5m`, `json-diff`, `urgency: high`           |
| `my-prs`           | `command-poll` over `gh pr list --author @me` (no `--repo`), `key: my-prs`, `interval: 5m`, `json-diff`, `urgency: high` |

#### Presets (`pr-review` and `my-prs`)

`pr-review` and `my-prs` are not source types — they are two ready-made `command-poll` monitors for
the two pull-request roles, selected through the same `--type` flag:

- **`pr-review`** (reviewer) — PRs in this repository actually awaiting review: open, out of draft,
  not a `changeset-release/*` release PR, **not yet decided**, and within the configured reviewer
  scope (`--search 'review-requested:@me'` by default, with `-author:@me`, `label:needs-review`, and
  unscoped scaffolded as ready-to-edit alternatives — reviewer scoping is workflow-dependent, and the
  default matches nothing when PRs are authored and reviewed under one identity). Fires when a PR
  enters the queue and when one leaves it. `urgency: high`. See
  [003 §11.9](./003-source-plugins.md) for the scoping table and the silent-empty caveat.
- **`my-prs`** (author) — the current `gh` user's recent PRs in this repository **that need something
  from them**. Each entry carries a `needs` field (`ci-failing`, `changes-requested`, `draft`,
  `merged`, `closed`); a green, non-draft, undecided PR does not appear at all, so an ordinary CI run
  produces no event. Terminal entries expire 6h after merge/close rather than lingering until they
  fall out of the query window. `urgency: high`.

Both presets carry a **membership set of actionable items** rather than full PR state, and that is
what makes `high` safe. `normal` is not an option for either: normal reminders are
coalesced-until-acknowledgment, so one claimed-but-unacked normal event from any monitor suppresses
the reminder for all of them, and normal carries no event body mid-session — an author would not
learn _which_ PR broke until recap. See [003 §11.9](./003-source-plugins.md) and
[002 §9.2/§9.3](./002-runtime-delivery.md).

**Both are automatically scoped to the repository the session is operating in — via `command-poll`'s
own workspace-root-relative `cwd` default, never a `--repo` flag or a `cwd:` baked into the scaffolded
file.** `gh` resolves the repository from its process working directory; `command-poll` (§11.1 in 003)
resolves an omitted `cwd` against the runtime workspace/config root for a project monitor, so `init`
scaffolds **no `cwd:` at all** for either preset and the correct directory is resolved fresh on every
tick, not baked in as an absolute path at scaffold time. Do not add a `cwd:` or a `--repo` flag; either
would make the preset correct only in one checkout, which is exactly the silent-wrong-repository failure
this exists to prevent (issue #444 review, findings 1 and 826) — a scaffolded preset committed or shared
to another checkout stays correct after the fix, where a baked-in absolute `cwd:` broke on the very
first tick after relocation. `my-prs` likewise resolves identity through `--author @me` rather than a
scaffolded username. A scaffolded preset is therefore correct in any checkout and needs no editing
before it runs — the intent of these presets is that PR alerting takes one command rather than ~20
hand-written lines of `gh` argv.

Both require the [GitHub CLI](https://cli.github.com) **and** [`jq`](https://jqlang.org) on the daemon's
`PATH` — `gh` authenticated (`gh auth login`), `jq` used as a separate reduction stage over `gh`'s raw
output — with inherited `GH_TOKEN`/`GITHUB_TOKEN`/`GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN`/
`GH_REPO` scrubbed before every invocation, since `gh` would otherwise give a leaked token unconditional
precedence over that auth (on `github.com` or a GitHub Enterprise Server host alike) and silently resolve
`@me` against the wrong identity, or `GH_REPO` against the wrong repository. When `gh` or `jq` is
missing, `gh` is unauthenticated, or the command runs outside a GitHub repository, the monitor emits
a `Command failing: <key>` event on its **first** tick whose `stderrTail` carries both `gh`'s own
message and the remedy — it never degrades into a silent, never-firing baseline. See
[003 §11.9](./003-source-plugins.md) for the field selection, the urgency rationale, and the failure
mechanism.

Unlike a plain `init <name> --type <source-type>` scaffold, a preset's frontmatter `name:` is **not**
derived from the positional `[name]` — it keeps the template's own curated name (e.g. `PRs awaiting my
review`) unless `--name` explicitly overrides it. Presets are the one case where the scaffolded name
is itself product value, not a placeholder to rename (issue #444 review, finding 6); `init pr-review
--type pr-review` yields `name: PRs awaiting my review`, not a derived `name: Pr review`.

---

## §3 `validate` — Validate monitor files

**Source:** `apps/cli/src/commands/validate.ts`
**Status:** Fully implemented — validates each monitor's watch config (the `watch` block minus `type`) against the source's full JSON Schema (via the core `validateScope` helper). See [004-validation-testing.md](./004-validation-testing.md) §2.2.

### Purpose

Validates all `MONITOR.md` files found in a directory: checks that each monitor references a known source and that the source config inside `watch:` is fully valid against the source's `scopeSchema` (types, enums, `required`, `items`, …), and that monitor IDs are unique within the tree.

### Usage

```
agentmonitors validate [path] [options]
```

| Argument / Flag     | Type                  | Default            | Description                               |
| ------------------- | --------------------- | ------------------ | ----------------------------------------- |
| `[path]`            | positional (optional) | `.claude/monitors` | Monitors directory, or one monitor folder |
| `--format <format>` | option (choices)      | `text`             | Output format: `text`, `json`             |

Monitor admission follows [001](./001-monitor-definition.md#monitor-input-admission-current):
at most 1 MiB of UTF-8 content, 256 tags, and 128 derive rules. Oversized monitors
are invalid and produce a bounded diagnostic naming `INPUT_LIMIT_EXCEEDED`.

### Which monitors are checked (_current_, issue #837)

`validate` and `scan` discover and check monitors the same way, so `scan` reports every monitor
`validate` rejects.

- A **monitors directory** is scanned as [001](./001-monitor-definition.md) describes.
- A **single monitor folder** holds its own `MONITOR.md`, has no monitor discovered beneath it, and
  is not a monitors directory by name or content. It is checked as that one monitor.
- A path is a monitors directory **by name** when it is called `monitors` and its parent is not, so a
  monitor whose id is `monitors` can still be checked on its own.
- It is a monitors directory **by content** when a markdown file beside `MONITOR.md` opens a
  frontmatter block and fails to parse. That failure is reported.
- Other markdown files beside a single monitor folder's `MONITOR.md` that do not parse are not
  checked; a warning names them.
- In a monitors directory, a bare `MONITOR.md` is reported: as a warning when other files were found,
  and otherwise as an error. Both say to move it to `<id>/MONITOR.md`.

### User-level monitors in commands (_target_, Refs #258)

- `init <name> --user` scaffolds into the user monitors root
  ([001 §6.1](./001-monitor-definition.md#61-user-level-monitors-target)).
- `validate`, `scan` and `doctor` cover both roots by default and label each monitor `user` or
  `project`. An explicit path or `--dir` selects only that directory,
  for `monitor explain` and `verify` too.
- `validate` with no path reports an invalid user-level monitor as a warning, so one personal file does
  not fail every project. An explicit path to the user root exits non-zero as usual. A user-level glob
  that matches nothing in this project is not a warning.
- `doctor` accepts a project with no monitors directory when user-level monitors exist.
- `monitor explain user:<id>` answers for the current workspace.
- `verify` **MUST NOT** create, edit or remove any file outside the workspace. For a monitor that watches
  only outside paths, it says so and points to `--trigger-cmd` and `--manual`.
- In a project that is not enabled, `session start` does not mention user-level monitors. `doctor`
  reports them as not running there.

### Not-enabled notice (_current_, issue #837)

`init <name>`, `validate`, `scan` and `daemon once` print one line on **stderr** when the project is
not enabled (no `enabled: true` in `.claude/agentmonitors.local.md`), naming
`agentmonitors init --enable-only`. It changes neither stdout nor the exit code. The project is the
one holding the `.claude`/`.codex` directory of the path given (`--workspace` for `daemon once`),
otherwise the current directory. When that project is the home directory (user-level monitors), no
notice is printed and `validate` skips the zero-match glob check.

### Output

**Text format:**

```
Valid monitors: <n>
  <id>: <name>
...

Invalid monitors: <n>
  <id>: <error message>
...

Warnings: <n>
  <id>: <warning message>
...
```

Both valid and invalid monitor lines use the monitor ID (the folder/stem name) as the identifier.
If the ID cannot be derived from the path (unusual), the full file path is used as a fallback.

The optional **Warnings** section carries soft, non-fatal advisories — it never changes the valid/invalid counts or the exit code, and is omitted when
there are none. Current warnings:

- **Unknown keys ([001 §3](./001-monitor-definition.md#3-monitor-frontmatter-schema)):** a
  top-level or `watch` key that nothing reads, with a did-you-mean suggestion when one is close, e.g.
  `watch.ignroe: unknown key for source "file-fingerprint", ignored. Did you mean "ignore"?`.
  Reported for invalid monitors too, since a misspelled key often explains the failure.
- **Globs match no files (issue #837):** a `file-fingerprint` monitor whose `watch.globs`, after
  `watch.ignore` and `watch.cwd`, currently match no file. Relative globs resolve against the project
  described under "Not-enabled notice". The files may simply not exist yet, so the monitor stays valid.
- **Incoming-changes paths (issue #909):** an `incoming-changes` monitor whose `watch.paths` still
  holds the placeholder `path/to/watch/**`, or matches no tracked file
  ([003 §6.1](./003-source-plugins.md#61-scope)). An omitted or relative `watch.cwd` is checked against the same
  project, and the zero-match warning says so, because the daemon resolves it from its own directory. The match check stays quiet when Git cannot answer, and is skipped for user-level
  monitors. `monitor test` prints the same warning (stderr in text output, `warnings` in JSON), and
  `doctor` shows it on the monitor's line.

- **Untouched command-poll scaffold (issue #388):** a `command-poll` monitor whose `watch.command`
  still equals the exact `init --type command-poll` default (`ls`, or the earlier
  `git ls-remote origin refs/heads/main`) is flagged, because it validates and runs but silently
  watches the wrong thing for most intents. Seed the intended command with `init … --command …`, or edit
  `watch.command`; the warning is safe to ignore when the default is intentional. See
  [§2](#2-init--bootstrap-the-project-or-scaffold-a-monitor).
- **Shell syntax in a command-poll argv:** the command runs without a shell, so `validate` flags a
  `watch.command` whose program name (first element) contains whitespace or a shell operator (`|`,
  `&&`, `;`, `>`), or whose later element is exactly an operator, and suggests
  `["sh","-c","…"]`. Other arguments are not inspected: an `sh -c` script or a jq filter legitimately
  holds both. The check is advisory and deliberately narrow: `<`, `2>`, `&` and `$(` are not
  detected, and a program path containing a space draws the warning.

If no monitors are found: prints `No monitors found.`

If a file path (rather than a directory) is passed: prints an error to stderr naming
`agentmonitors monitor test` as the symmetric command for single-file testing, and exits 1
(`monitor test` redirects the other direction for a directory with no `MONITOR.md` of its own — §6).

**JSON format (`--format json`):**

```json
{
  "valid": <number>,
  "invalid": <number>,
  "monitors": [
    { "id": "<string>", "name": "<string>", "source": "<string>" }
  ],
  "duplicateIds": [{ "id": "<string>", "filePaths": ["<string>"] }],
  "errors": [
    { "filePath": "<string>", "file": "<string>", "error": "<string>" }
  ],
  "warnings": [{ "id": "<string>", "warning": "<string>" }]
}
```

`warnings` is additive (issue #388): an array of `{ id, warning }`, `[]`
when none apply. It never affects `valid`/`invalid` or the exit code. Consumers that ignore unknown
keys are unaffected.

(In text output, each invalid monitor is labelled by its monitor ID, followed by an indented
`file: <absolute path>` line. In JSON output, `errors[].file` carries that absolute path, while
`errors[].filePath` carries the monitor ID as its value; the key name `filePath` is
preserved for backward compatibility with existing JSON consumers. `duplicateIds` is the raw
scan-level collision list — same shape as `scan`'s `duplicateIds` (§4) — and is `[]` when there are
no collisions; each duplicate ID is additionally folded into `errors` as an invalid-monitor entry
(its `filePath` is the comma-joined file paths, and it has no `file`),
so `invalid`/`errors` already reflect the duplicate without requiring a consumer to cross-reference
`duplicateIds`.)

### Validation logic (current)

1. Parses all `MONITOR.md` files via `scanMonitors()` from `@agentmonitors/core` (parse errors are included in `errors`).
2. Checks each monitor's `watch.type` field against the built-in `SourceRegistry`; unknown sources produce an error listing available sources.
3. Validates each monitor's `watch` config (minus `type`) against the source's full `scopeSchema` (draft-07) via the exported core `validateWatchScope` helper (wrapping `validateScope`) — types, enums, `required`, `items`, and other keywords, plus actionable collection-strategy and timezone diagnostics.
4. Rejects duplicate monitor IDs within the scanned tree (see [001 §4](./001-monitor-definition.md)).
5. Words each message for the author (004 §2.2): fields are named by YAML path, such as
   `watch.command` or `watch.globs[0]`; a YAML syntax error reads
   `Failed to parse YAML frontmatter at <file>:<line>:<column>: <reason>`.
6. If a parse failure appears to use the pre-migration top-level `source:` + `scope:` shape, appends a hint to rewrite it as `watch: { type, ... }`.

### Exit codes

Exits with code 1 if any monitor is invalid. Exits 0 if all monitors pass (or if no monitors are found).

---

## §4 `scan` — Discover and summarise monitors

**Source:** `apps/cli/src/commands/scan.ts`
**Status:** Fully implemented

### Purpose

Lists the monitors at a path and reports the ones `validate` would reject
([§3](#3-validate--validate-monitor-files), issue #837).

### Usage

```
agentmonitors scan [dir] [options]
```

| Argument / Flag     | Type                  | Default            | Description                           |
| ------------------- | --------------------- | ------------------ | ------------------------------------- |
| `[dir]`             | positional (optional) | `.claude/monitors` | Directory to scan                     |
| `--format <format>` | option (choices)      | auto (see §1)      | Output format: `toon`, `json`, `text` |

### Output

**Text format:** a columnar table with headers `ID`, `Name`, `Source`, `Urgency` (column widths 30, 40, 20, open). Rejected monitors are left out of the table; if there are any, appends `<n> file(s) failed validation:` and one `<path>: <error>` line each. `errors` in the structured formats lists the same monitors. Unknown-key warnings (§3) are listed under `Warnings:`.

If no monitors and no errors: prints `No monitors found.`

**TOON format (`--format toon`):** encodes the same data model as the JSON format using `@toon-format/toon` `encode()`. Decodes losslessly back to the identical JSON value.

**JSON format (`--format json`):**

```json
{
  "monitors": [
    {
      "id": "<string>",
      "name": "<string>",
      "source": "<string>",
      "urgency": "<string>",
      "tags": ["<string>"],
      "notify": "<string | null>"
    }
  ],
  "errors": [{ "filePath": "<string>", "error": "<string>" }],
  "duplicateIds": [{ "id": "<string>", "filePaths": ["<string>"] }],
  "warnings": [{ "id": "<string>", "warning": "<string>" }]
}
```

`warnings` **MUST** equal the `warnings` `validate` reports for the same path
([§3](#3-validate--validate-monitor-files), issue #905): files found but not checked, unknown-key
advisories, globs or `incoming-changes` paths that cannot match, an untouched `command-poll` scaffold and shell syntax in a
`command-poll` argv. Both commands collect them through one helper. Text format prints them under
`Warnings:`. They do not
change the exit code.

Note: `tags` defaults to `[]` when absent; `notify` defaults to `null` when absent; `duplicateIds` is `[]` when no collisions exist. Each entry carries the colliding monitor `id` (derived from the folder name) and the `filePaths` of all `MONITOR.md` files that derive that id (at least two).

### Exit codes

Exits **0** on a clean scan — any number of valid monitors, or none — with an empty `errors` and
empty `duplicateIds`, regardless of `--format` (issue #420). Exits **1** when the scan surfaces a
genuine problem: a monitor that `validate` rejects (`errors` non-empty) or a duplicate monitor id
(`duplicateIds` non-empty). This makes `scan && <next-step>` scripts meaningful — a non-zero exit
signals a real config defect, not "scan ran." A missing or non-directory `[dir]` argument is caught
earlier by the shared directory check and also exits 1. The parse/duplicate details are still
printed informatively (not just as an exit code) so the specific offending file or id is visible.

---

## §5 Upgrading from the inbox command

The legacy `inbox` command has been removed. With the daemon running, use `agentmonitors session list`
to find the session ID, then use the event commands to inspect and acknowledge its monitor events.
[§11](#11-events--query-or-acknowledge-runtime-events)

Rows written through the removed `InboxService` API are available in SQLite after the database upgrade.
[002 §3.2](./002-runtime-delivery.md#32-workspace-database-schema-versions-current)

---

## §6 `monitor test` — Dry-run an observation source

**Source:** `apps/cli/src/commands/monitor-test.ts`
**Status:** Fully implemented

### Purpose

Reads a single `MONITOR.md` file (given directly or as the monitor's folder), resolves its source, and runs a live observation cycle to verify configuration without writing to the database. For stateful sources (`source.stateful === true`), automatically runs a second observation after 100 ms to demonstrate change detection.

### Source configuration validation

Before calling `source.observe()`, validates `watch` minus `type` through the same
`validateWatchScope` helper as `validate` (§3). Invalid source configuration exits 1 before any
source network request or command execution. Rejection details match `validate`; the command adds
an `Invalid watch config: ` prefix. Text errors go only to stderr as `Error: <message>`; JSON errors
go only to stdout as `{ "error": "<message>" }`. `validate` retains its stdout summary/error-list
contract in both formats.

**Verified in:** `apps/cli/src/commands/monitor-scope-parity.integration.test.ts` —
`monitor test / validate scope parity` covers identical invalid scopes in both formats and checks
HTTP/file sentinels before `monitor test` error-output assertions, with valid source controls.

### Usage

```
agentmonitors monitor test <path> [options]
```

| Argument / Flag     | Type                  | Default | Description                                 |
| ------------------- | --------------------- | ------- | ------------------------------------------- |
| `<path>`            | positional (required) | —       | A monitor's folder or its `MONITOR.md` file |
| `--format <format>` | choices               | `text`  | Output format: `text`, `json`               |

### Output

**Text format:**

- Prints `Testing monitor "<name>" (source: <sourceName>)...`
- A reader that closes the pipe early (`monitor test … | head`) MUST NOT crash the command: the
  remaining output is dropped and the dry-run finishes with its usual exit status (_current_).
- For `api-poll`, the baseline line reports the HTTP status and, except under the `status-code`
  strategy (which never reads the body), the response size in bytes (_current_).
- If a source reports `outcome: "no-files-matched"` (currently `file-fingerprint` when its
  scope expands to zero files), prints an error naming `watch.globs` / `watch.cwd` and does not
  establish a baseline or run the second observation.
- For stateful sources with no first-run observations and non-nullish `nextState`: prints
  baseline message, runs second observation, then either prints observations or explains no
  changes were detected. State is source-owned; primitives such as `0`, `false`, and `""` are valid.
  Absent/null initial state fails with `Observation failed: Stateful source "<sourceName>" returned no baseline state.`
  The `no-files-matched` diagnostic above takes precedence over this guard.
- Prints observation titles and snapshots.
- For a `schedule` monitor with a cron cadence, first prints `Cron:`, `Timezone:`, `Next fire:` (the
  start, in UTC, of the first matching minute after the current one, or
  `none in the next five years`) and `Due now: yes|no`, evaluated with the scheduler's matcher
  ([002 §2.1](./002-runtime-delivery.md)). When not due, the source is not run, no observation is
  reported and the command exits 0. JSON adds
  `schedule: { cron, timezone, dueNow, nextFireAt }` (`nextFireAt` is `null` when there is none).
  `--ignore-schedule` runs the source even when not due, to preview its output; `Due now` and
  `schedule.dueNow` still say `no`, and text output says the daemon would not fire now.
- If a monitor's folder is passed (a directory that directly contains a `MONITOR.md` file), that
  file is tested, exactly as if its path had been passed — the folder name is the monitor ID, and
  `validate`/`scan` take directories, so the folder is the natural argument (issue #800). The path is resolved
  against the working directory before the monitor id is derived, so `monitor test .` (or a bare
  `MONITOR.md`) run from inside the monitor's folder works.
- If any other directory is passed (one with no `MONITOR.md` of its own, such as a monitors root):
  prints an error to stderr naming `agentmonitors validate` as the symmetric command for a whole
  directory, and exits 1 — instead of a raw `EISDIR` read error (issue #338 item 6; the shared
  `resolveMonitorFile()` helper mirrors `validate`'s own `requireDirectory()` file-vs-directory
  redirect, §3).

- When the source returns an execution report ([003 §2.9](./003-source-plugins.md#29-execution-reports-and-source-health-current),
  `command-poll`), prints the baseline run's exit status (or why there is none) and a short stdout
  and stderr excerpt, with terminal control characters removed. A failed run (not spawned, timed out,
  signalled, or a nonzero exit) prints `Error: Command failed (<reason>). …` to stderr and exits 1
  without claiming a baseline. Under `change-detection.strategy: exit-code` a nonzero exit is data:
  the output says so and the command exits 0. A failed second run is reported the same way.

**JSON format (`--format json`):** an execution report appears as `execution`
(`{ failed, exitCode?, error?, stdoutExcerpt, stderrExcerpt }`); a failed run adds a top-level
`error` and reports `baseline: false`.

```json
{
  "monitor": "<name>",
  "source": "<sourceName>",
  "baseline": <boolean>,
  "observations": [
    { "title": "<string>", "snapshot": <any> }
  ]
}
```

`baseline: true` indicates the JSON result is from the second (post-baseline) observation.
It MUST NOT be reported when initial baseline establishment failed. An unavailable
`incoming-changes` repo/ref rejects with the exact source diagnostic in 003 §6.5. Text prints
`Error: Observation failed: <diagnostic>` to stderr (after the existing testing banner on stdout),
exits 1, and prints no baseline/second-observation/configured-correctly success claim. JSON writes
only `{ "error": "Observation failed: <diagnostic>" }` (plus `warnings` when a paths warning applies, §3) to stdout, stderr empty, exit 1. There is no
new unavailable outcome field. If the initial observation established a baseline but the second
rejects, use the same failure envelope/exit 1; the baseline line already printed in text remains
truthful, but no successful follow-up summary is printed. Neither failure nor success writes DB
state in `monitor test` (Refs #305, decision #555).

When a source reports `outcome: "no-files-matched"`, JSON output is:

```json
{
  "monitor": "<name>",
  "source": "<sourceName>",
  "baseline": false,
  "outcome": "no-files-matched",
  "observations": [],
  "error": "<message>"
}
```

**Error output:** Uses `reportError()` — JSON `{ "error": "<message>" }` to stdout when `--format json`; `Error: <message>` to stderr otherwise. The `no-files-matched` diagnostic uses the structured JSON shape above for `--format json` and the same `Error: <message>` stderr convention for text. Exits 1.

### Exit codes

Exits 1 on: file not found, parse error, unknown source, observation exception,
`no-files-matched`, absent/null initial state from a stateful source, or a failed execution report. Exits 0 on successful
dry-run, including genuine quiet/no-change runs where the source matched its scope.

### Bounded numeric options

**Status:** Current.

`daemon run --poll-ms` / `--reap-after-ms`, `verify --timeout-ms`,
`monitor explain --history-limit` / `--event-limit`, and `monitor history --limit`
accept only plain decimal digits within their inclusive option-table ranges. Fractions,
signs, exponent notation, partly numeric strings and out-of-range values are rejected.
Every occurrence is checked in command-line order. The first invalid value is reported.
If all values are valid, the last occurrence of each flag takes effect.
Omission keeps each documented default, including the monitor-derived verification budget.
The row-count cap of `1000` applies at the CLI boundary; IPC limits are unchanged.

Invalid input exits with code `1` before monitor discovery, local-state resolution, daemon
connection/startup, or file writes. The only output in text/toon format is one stderr line:
`Error: <flag> must be a whole number from <min> to <max> (got "<value>").`
Commands supporting JSON format instead write one stdout line, `{"error":"<same message without Error: prefix>"}`,
with empty stderr. The raw value is JSON-escaped so the diagnostic always occupies one line.
`daemon run` retains text-only stderr errors; `verify` retains its existing `text` and `json` formats.

For example, `monitor history --limit 1junk` MUST reject the value rather than return one row,
while `daemon run --reap-after-ms 0` MUST retain zero and disable idle reaping.
`apps/cli/src/commands/numeric-options.integration.test.ts` enforces the ranges, exact output,
unchanged defaults, accepted boundaries and absence of side effects before rejection.

### `monitor history` — Observation audit trail

**Status:** Fully implemented (socket with a no-daemon in-process DB fallback).

Lists the per-tick outcomes the runtime records for each due monitor
([002 §"Persistence Schema"](./002-runtime-delivery.md)) — useful for answering "why didn't my
monitor fire?". Round-trips through the daemon socket (`history.list`) when a daemon is reachable,
auto-discovering the **same per-workspace socket** `doctor`/`daemon status`/`session open` use
(issue #374, `resolveManualDaemonSocketPath()` — see "Socket path resolution" in §1) — no `--socket`
flag is required to reach a daemon already running for the current workspace.

Text output MUST render observation timestamps as ISO UTC (_current_), both for daemon replies and
for the no-daemon fallback.
For example, `2026-01-02T03:04:05.000Z` displays the same way under
`TZ=America/Los_Angeles`. This case is covered in
`apps/cli/src/daemon-client-compat.integration.test.ts`.

**No-daemon fallback (#150):** observation history is read-only durable state, so if the daemon is
unreachable (a genuine connection failure — socket refused/absent or request timeout) the command
reads the persisted SQLite store **in-process**, from the same workspace-resolved db (issue #374),
instead of erroring. When it returns rows, text output is prefixed with the banner _"No daemon
running — showing persisted state from the last tick."_ (the `--format json` array is unchanged).
When the daemon is down **and** there are no persisted rows, it prints an actionable remediation
line, exits 1, rather than a raw Node `connect ENOENT …`. The wording depends on whether the
workspace is actually enabled — i.e. whether `resolveManualDaemonSocketPath()` really derived a
workspace-scoped socket, or the probe fell through to the bare global default (issue #374 review
follow-up: the message must not claim workspace scoping that never happened):

- **Enabled workspace:** _"No daemon running for this workspace and no persisted state to show.
  Start it with `agentmonitors daemon run` (or it starts automatically when a Claude Code session
  opens); if the daemon you want lives at a different socket, point at it with `--socket <path>`.
  Or use `agentmonitors monitor test <path>` for a one-shot check."_
- **Not enabled** (no workspace scoping occurred): _"No daemon running at the default socket and no
  persisted state to show. Start it with `agentmonitors daemon run`, enable this workspace so its
  socket is auto-discovered (`agentmonitors init --enable-only`), or point at the daemon you want
  with `--socket <path>`. Or use `agentmonitors monitor test <path>` for a one-shot check."_

A daemon-side **application** error (the daemon answered with an error) is still surfaced verbatim
as `History failed: <message>`, never masked as "daemon not running" (the #94/#98 distinction
holds).

```
agentmonitors monitor history [monitorId] [--socket <path>] [--workspace <path>] [--limit <n>] [--format <toon|text|json>]
```

| Argument / Flag      | Default             | Description                                                                                                                     |
| -------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `[monitorId]`        | —                   | Filter to a single monitor id                                                                                                   |
| `--socket <path>`    | resolved default    | Unix domain socket path for the daemon                                                                                          |
| `--workspace <path>` | current working dir | Opt-in row filter to one workspace's history (issue #345/#307) — also selects which workspace's daemon/db to reach (issue #374) |
| `--limit <n>`        | `50`                | Maximum rows (newest first), a whole number from `1` to `1000` inclusive                                                        |
| `--format`           | auto (see §1)       | `toon`, `text` (one row per line), or `json`                                                                                    |

**`--dir` is intentionally NOT accepted here (issue #420 P5).** `init`, `validate`, and `monitor
explain` take `--dir` for the **monitors directory** (`.claude/monitors`), whereas history scopes by
`--workspace` (the **project root**) — two different directories. Rather than silently alias `--dir`
to `--workspace` (which would resolve the wrong workspace, and thus the wrong socket/db, for a user
who passes `--dir .claude/monitors` out of habit), the bare `error: unknown option '--dir'` gets a
second stderr line pointing at the right flag: `monitor history scopes by --workspace (the project
directory), not --dir.` The default error line and non-zero exit are unchanged.

Each row reports `result` — `triggered` (≥1 observation became an event), `suppressed` (observations
returned but none emitted this tick), `no-change` (the source returned nothing), `no-files-matched`
(a file-system source matched zero files), `errored` (the source's `observe()` or its `ingest()`
threw; the failure was isolated so other monitors still ran — see
[002 §`observation_history`](./002-runtime-delivery.md)), or `rebaselined` (the source advanced its
baseline without computing a delta, e.g. after a force-pushed/gc'd ref; distinct from `no-change`) —
plus the monitor id, source name, and timestamp.

For an `errored` row, text appends two spaces and its nonempty string
`observationData.error` after the source column. Strip VT sequences and C0/DEL/C1 controls,
collapse whitespace to one line, and cap the displayed error at 512 Unicode code points including
`...` when truncated. Rows without a usable error keep the existing columns. JSON/toon retain the
existing row shape and original error value; no stored bytes change. Socket and offline fallback
use the same text rendering apart from the existing no-daemon banner.

### `monitor explain` — Pipeline diagnosis

**Status:** Fully implemented (socket with a no-daemon in-process DB fallback).

Diagnoses where a single monitor's signal currently stops. The command asks the daemon for a
read-only staged report (`monitor.explain`) built from the monitor definition, scheduling state,
recent `observation_history`, notify state and held batches, `monitor_events`, and
`session_event_state` projection rows. Auto-discovers the **same per-workspace socket**
`doctor`/`daemon status`/`session open` use (issue #374, `resolveManualDaemonSocketPath()` — see
"Socket path resolution" in §1) — no `--socket` flag is required to reach a daemon already running
for the current workspace.

```
agentmonitors monitor explain <monitorId> [--dir <path>] [--workspace <path>] [--socket <path>] [--history-limit <n>] [--event-limit <n>] [--format <toon|text|json>]
```

| Argument / Flag       | Default             | Description                                                                                       |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| `<monitorId>`         | —                   | Monitor id to diagnose                                                                            |
| `--dir <path>`        | `.claude/monitors`  | Directory containing monitor definitions                                                          |
| `--workspace <path>`  | current working dir | Workspace path used for session projection, and (issue #374) which workspace's daemon/db to reach |
| `--socket <path>`     | resolved default    | Unix domain socket path for the daemon                                                            |
| `--history-limit <n>` | `10`                | Observation history rows included in structured output; whole number from `1` to `1000` inclusive |
| `--event-limit <n>`   | `10`                | Materialized event rows included in structured output; whole number from `1` to `1000` inclusive  |
| `--format`            | auto (see §1)       | `toon`, `text` (stage summary), or `json` (full report)                                           |

JSON/toon `events[]` are `MonitorEventRecord`s and carry the same `acquiredAt` field as
`events list` (ISO-8601 source-return time for a poll with recorded acquisition, otherwise `null`).

Text output prints one line per stage with a status glyph, followed by a verdict:

- `✓` — `ok` (stage produced its signal)
- `○` — `healthy` (the stage ran and the correct outcome was "nothing to do" — e.g. the watched
  target genuinely hasn't changed; an idle monitor is not a bug)
- `⏳` — `pending` (intentionally holding, e.g. debounce/throttle, or upstream hasn't produced input)
- `✗` — `failure` (a real fault: invalid definition, errored observe, missing projection, daemon
  down)

For an errored observation with a usable error string, the observation reason is
`Source observation failed: <displayed error>` using the same bounded single-line error policy as
history text. For example: `✗ Observation: Source observation failed: <003 §6.5 diagnostic>`.
JSON/toon expose this reason and `status: "failure"`, while `details` and the included history
retain the original error data. Another stage can still win the verdict under the existing
severity order. History/explain exit codes are unchanged: a successfully retrieved diagnostic
report exits 0 even when it reports a source failure.

**Held notify work (current, #574).** The notify stage reports every nonempty
debounce or rollup batch from the same workspace-scoped store reads the runtime
uses to release it. This read is independent of definition discovery: a missing,
parse-failed, duplicated, unknown-source or scope-rejected definition still shows
the held count and strategy beside its failure. A scheduling rejection also keeps
the hold visible. The failure remains the verdict; the hold is `pending`.
A same-id definition competing with a live watcher's admitted path also yields
`releaseBarrier: "definition-rejected"` in both commands, preserving the held
count and the rest of the report. Tick continues to refuse that ambiguity.
If the requested tree omits a held monitor, both commands resolve its captured
and live admitted paths through the same read-only lookup as tick. A valid
resolved definition with an available source and valid scope is not rejected
merely for being outside that tree. `releaseBarrier: "none"` and
`blockedByDefinition: false` can therefore accompany a discovery-stage failure;
source cadence and stored pacing still govern release through the live watcher.
For a rejected persistent definition, text explains `Fix the definition so the
runtime can release this work under its notify policy.` An unresolved source
instead asks to restore its registration. Repair permits release under 002 §4; it does not bypass pacing,
retry ordering or captured-envelope validation.

**Retired notify work (current, #667).** For a retired ephemeral monitor with a
discard receipt, the notify stage is `ok` and reports `discarded-on-cancel` or
`discarded-on-retirement`, its accepted observation count and recording time.
JSON `stages[].details` contains `monitorId`, `disposition`, `recordedAt` and
`observations`. Text includes the identifier and count, including when the
declaration is no longer active. This is terminal accounting, not a pending hold.

For a single batch, JSON `stages[].details` keeps its existing `observations`,
`dueAt`/`overdue` (debounce) or `window` (rollup), and adds `monitorId`, `strategy`,
`blockedByDefinition`, `releaseBarrier` and `reason`; rollup also includes its captured `timezone`
(default `UTC`). Timing comes from the stored batch and captured definition,
including when the current definition is rejected or edited. Unavailable legacy
rollup metadata is `unknown`, including a captured envelope with missing or null
`monitor` or `frontmatter`. Such envelopes remain counted and never abort either
report. The current definition cannot supply missing captured timing. Mixed legacy state reports both batches in one
notify stage: `details.observations` is their total and `details.holds` contains
each batch's fields. Empty batches and throttle suppression contribute no held
observations: throttle drops notifications rather than retaining accepted work.
While a throttle cooldown is active the stage is `pending`, says that changes observed during it are
discarded, and reports `details.discardedObservations` (`at least N` in the reason when the history
scan limit is reached). After it, a nonzero count stays in the `ok`
reason and details until the next emission ([002 §4.2](./002-runtime-delivery.md#42-throttle-semantics)).

When a valid monitor has held work and no materialized events, materialization
and delivery remain `pending` even if the latest source tick observed no change.
That latest tick does not erase earlier accepted observations. Existing loss and
retry failures retain their precedence, and existing materialized events retain
their separate projection/delivery diagnosis.

For example, a changed file enters a one-hour debounce batch, then the next tick
finds no additional change. Explain still shows `debounce is holding 1
observation(s)` and pending materialization/delivery. Corrupting its definition
adds a definition failure and repair guidance without changing that held count.
The real-CLI/live-daemon cases in
`apps/cli/src/commands/held-notify.integration.test.ts` enforce this outcome and
rejected-definition debounce/rollup text/JSON parity.

**Which history rows each stage reads (current, #591).** History holds more than source
outcomes: lost observations (002 §2) and the retained-work drain's reports (002 §2.7) are
`errored` rows too, though no source call failed. Explain classifies every row in the
`--history-limit` window once, by what it records, and each stage reads only the kinds it owns:

| Kind               | Rows                                                                                                                                                                                                                                                           | Read by                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| source outcome     | `triggered` with observations, `suppressed`, `no-change`, `no-files-matched`, `rebaselined`, a `triggered` row with `observed: 0` whose `sourceOutcome` is `no-files-matched` or `rebaselined` (002 §15), and any `errored` row with none of the markers below | Observation                             |
| released work      | any other `triggered` row with `observed: 0`: held work flushed, or retained work drained, with no new source input (002 §2.6, §2.7)                                                                                                                           | Observation (`ok`)                      |
| admission loss     | `errored` with `notRetained: true` or `holdRefused: true` (002 §2, §4.7)                                                                                                                                                                                       | Materialization, as an outstanding drop |
| skipped-retry loss | `errored` with `skipped: true` (002 §2.7)                                                                                                                                                                                                                      | Materialization, as an outstanding drop |
| retry drain        | `errored` whose error starts `Materialization retry <id>` followed by `failed: `, `could not be discarded ` or `stopped after ` (002 §2.7)                                                                                                                     | Materialization, as retained work       |
| unrecognized       | any other `result`                                                                                                                                                                                                                                             | no stage                                |

Materialization reads its kinds through the store's outstanding-drop query and the retry outbox,
not through the window, so a loss stays reported after newer rows push it out.

Two limits follow from what history records:

- **Unmarked runtime failures.** An `errored` row the runtime writes for any other failure
  (scheduling, ingest, a held flush, Interpret, a notify edit) carries no marker, so it reads as a
  source outcome, as before.
- **Drain text.** Retry-drain rows carry no marker either. The runtime writes their errors through
  one builder, and explain recognizes the same opening, with a UUID, or a ULID for a retry
  from before schema version 11. A source error that opens the same way, id included, therefore reads as a drain report. Explain
  cannot check that the outbox held that retry when the row was written: a retry leaves the outbox
  when it completes, and history does not record outbox state.

The Observation stage reports the newest row in the window that is not `unrecognized`:

- No history at all: `failure`, `No observation history has been recorded for this monitor.`
- While the monitor holds retained work (pending or terminal): no tick calls the source except
  the one that retained the work (002 §2.7). The ticks after it write only drain reports, skipped
  retries and released work, so the retaining tick's newest row is the newest row of any other
  kind. If that row is an unmarked `errored` row and is not the retaining span's own
  materialization failure, it is that tick's source failure. A held flush retained on a failing
  source call records the source's row after the flush's rows (002 §2.6), and the stage reports it
  as a source outcome (`failure`, `Source observation failed: <error>`). Otherwise, the stage
  reports `ok`, `The source is not called while retained materialization work remains (002 §2.7);
the Materialization stage reports that work.` The span records its failure both as its
  `errored` row and as the initial last error of the retry it queued. The row is the span's own
  failure when its error (stored with the retry's safe-text rule) equals some retry's last error.
  If no retry matches, the row is a source failure when the oldest retry has no attempt yet.
  Once the oldest retry has been attempted, the row is a source failure only in 002 §2.6's
  order: directly preceded by another unmarked `errored` row, the flush's failure.

  These rows are read heuristically, with these limits:
  - **Window.** The rows are read from the explained `--history-limit` window, and each later
    failed attempt or terminal tick adds a drain report to it. At the default of 10, the retaining
    tick's source failure leaves the window after about eight further drain reports; from then on
    the stage reports the pause.
  - **Equal text.** A source failure whose error, under the safe-text rule, equals a retry's last
    error reads as the span's own failure, and so as the pause. Under that rule, control
    characters (line breaks included) become spaces and only the first 1,024 UTF-16 code units
    count.
  - **Missing flush row.** A retaining tick whose flush could not write its own best-effort
    failure row leaves only the source's row. That row fails the stage until the oldest retry is
    attempted, and then reads as the pause.
  - **Reverse misread.** A span with no events whose previous tick's source failed looks like
    002 §2.6's order once the oldest retry has been attempted and its last error has changed. Its
    own failure row then reads as a source failure.

  Accepting a last-error match only when no unmarked `errored` row precedes the row would close
  the equal-text gap, but it would turn the reverse misread into one that holds before any
  attempt as well, so explain does not do it.

- A source outcome: the reasons above (`Source observation failed: <error>`, `healthy` for
  `no-change`/`rebaselined`, and so on), unchanged.
- Released work: `ok`, `Held or retained work was materialized without new source input (observed 0).`
- An admission loss: `ok`, `The source’s latest call returned observations the runtime could not
keep; the Materialization stage reports the loss.`
- A skipped-retry loss: `ok`, `No source outcome has been recorded since a terminal retry was
skipped; the Materialization stage reports the loss, and the source is called again on the
monitor’s next due tick.`
- A retry-drain report with no retained work left: `ok`, `No source outcome has been recorded
since the monitor’s retained work drained; the source is called again on the monitor’s next due
tick.`
- Only unrecognized rows: `pending`, `No recent observation history row records an outcome this
version recognizes.`

These Observation outcomes are `ok` so that the stage owning the row wins the verdict. A
`no-change`/`rebaselined` Observation is `healthy` for the downstream stages only when it is a
source outcome and no retained work remains. Materialization's retained-work reasons end in
`Last error: <displayed error>`, the oldest such retry's last error under 002 §10.7's display
rule: `<n> observation(s) are durably queued for materialization retry. Last error: …` while it
is pending, and the terminal reason with its repairs followed by `Last error: …`. Text prints each
stage's reason verbatim, so text and JSON agree.

For example, right after `monitor retry skip`, text shows:

```diff
-✗ Observation: Source observation failed: native fault Retry skipped after 5 failed attempts.
+✓ Observation: No source outcome has been recorded since a terminal retry was skipped; the Materialization stage reports the loss, and the source is called again on the monitor’s next due tick.
 ✗ Materialization: 1 observation(s) were dropped because the runtime could not keep them; the newest, an observation (<path>, "<title>"), failed: native fault Retry skipped after 5 failed attempts.
-Verdict: failure at Observation - Source observation failed: native fault Retry skipped after 5 failed attempts.
+Verdict: failure at Materialization - 1 observation(s) were dropped because the runtime could not keep them; …
```

Verified: `libs/core/src/runtime/explain-history.test.ts` (each kind),
`libs/core/src/runtime/explain-history-stages.test.ts` (a skip explained at once, a span whose
only observations a hold refused, a failed retry attempt, a terminal pause, released work, a
genuine source failure before and after retained work drains, a source failure in the tick whose
held flush retained work (002 §2.6) before and after a later attempt and when the flush could not
record its own failure, the retaining span before and after an attempt that changes its last error,
and rows with an unknown outcome) and, through the built CLI in text and JSON,
`apps/cli/src/retry-repair.test.ts`.

**Delivery counts (current, #572).** The delivery stage's reason and JSON `details` count the
monitor's projections for sessions whose current role is lead. Retained projections from a session
reopened as a subagent leave the tally. Each counted projection falls under exactly one count:

- `netSuppressed` — an older intermediate of a `baseline-strategy: net` catch-up span that the
  per-recipient net collapse folded into a newer endpoint before any claim surfaced it (002
  §1.1.7). The session was never shown it. It stays under this count whether or not it is
  later acknowledged (an acknowledgement, scoped or bulk, can reach it), so it is never counted as `claimed` or
  `acknowledged`. A row an older version marked suppressed after it had already been shown keeps
  that marker and still counts here.
- `unread` — unsuppressed and unacknowledged, with no current claim. This includes an expired claim.
- `claimed` — unsuppressed and unacknowledged, with a current claim. A claim either
  rendered the event itself or covered it with a generic normal/low reminder that names no
  events (002 §9.2–§9.3), so `claimed` does not mean the event's content was shown.
- `acknowledged` — not suppressed and acknowledged.

A row an earlier claim surfaced keeps its own count even when a later `post-compact` recap
collapses over it into a newer endpoint: the collapse marks only unclaimed intermediates
suppressed. A count is omitted while it is zero.

A genuinely idle monitor therefore renders `○` at the observation stage with an affirmative verdict
(e.g. "Source ran, observed 0 changes — your watched target genuinely hasn't changed (not a bug)."),
never `✗`. When the history row carries `exitCode`
([003 §11.5](./003-source-plugins.md#115-failure-semantics-fail-open-as-a-health-signal)), the reason names it instead,
e.g. "Source ran, exited 1, no change." JSON output returns:

```json
{
  "monitorId": "<id>",
  "generatedAt": "<iso timestamp>",
  "monitor": {
    "id": "<id>",
    "displayName": "<name>",
    "filePath": "<path>",
    "sourceName": "<source>",
    "urgency": "low|normal|high"
  },
  "stages": [
    {
      "id": "definition|scheduling|observation|notify|materialization|delivery",
      "label": "<display label>",
      "status": "ok|pending|healthy|failure",
      "reason": "<one-line reason>",
      "details": {}
    }
  ],
  "verdict": {
    "status": "ok|pending|healthy|failure",
    "stage": "definition|scheduling|observation|notify|materialization|delivery",
    "reason": "<one-line reason>"
  },
  "observations": [],
  "events": [],
  "projections": [],
  "leadSessions": []
}
```

**Verdict severity ranking**: the verdict reflects the _highest-severity_ stage, not the first
non-`ok` stage. The severity order is `failure` > `pending` > `healthy` > `ok`. A `healthy` or
`ok` observation stage never masks a downstream `failure` or `pending` (#149). A fully idle
monitor (all stages `healthy`) reports a `healthy` verdict.

**Live workspace confirmation:** the selected daemon must confirm the requested workspace.
An unsupported method or missing or different confirmation causes exit 1 with a message to
restart the daemon. A reply that fails this check cannot trigger a local SQLite read.

**No-daemon fallback (#150):** if the request cannot be sent (socket refused or absent, or connection
timeout), `monitor explain` runs the **same** `explainMonitor` in-process
against the persisted SQLite store — the same workspace-resolved db (issue #374, `resolveWorkspaceDbPath()`)
`doctor` reads — exactly as `daemon once` runs a tick in-process. A read-only diagnosis tool must not
require a live daemon: the data from the last tick is already in the DB.
If no reply arrives after sending, explain reports the connection error and exits 1.
**Crucially, a daemon connection failure is NOT itself reported as a stage `failure`** — unlike the
pre-#150 behaviour which fabricated a `✗ Scheduling: failure` verdict, the in-process path runs the
full pipeline read and produces real stage statuses from persisted state.

The report is rendered according to three cases:

- **Definition failure** (parse error, monitor not found, duplicate ID, unknown source): the report
  is shown as-is — no no-daemon banner. Any persisted notify hold is included
  beside the failure, with the same definition-repair guidance. Exits 0.
- **Definition ok, persisted state exists** (`observation_history` or `monitor_events` rows present):
  the real per-stage diagnosis is shown, prefixed with the banner _"No daemon running — showing
  persisted state from the last tick."_ (text) or annotated with a `"notice"` field alongside the
  full report (JSON). Exits 0.
- **Definition ok, nothing persisted** (no history, no events — the daemon never ran): an actionable
  remediation line is printed instead of a raw Node `connect ENOENT …`, and exits 1. As with
  `monitor history` above, the wording depends on whether the workspace is actually enabled (issue
  #374 review follow-up):
  - **Enabled workspace:** _"No daemon running for this workspace and no persisted state to show.
    Start it with `agentmonitors daemon run` (or it starts automatically when a Claude Code session
    opens); if the daemon you want lives at a different socket, point at it with `--socket <path>`.
    Or use `agentmonitors monitor test <path>` for a one-shot check."_
  - **Not enabled:** _"No daemon running at the default socket and no persisted state to show. Start
    it with `agentmonitors daemon run`, enable this workspace so its socket is auto-discovered
    (`agentmonitors init --enable-only`), or point at the daemon you want with `--socket <path>`. Or
    use `agentmonitors monitor test <path>` for a one-shot check."_

A daemon-side **application** error (the daemon answered with an error) is **not** masked as "daemon
not running": it is surfaced verbatim as `Explain failed: <message>` with exit code 1. Malformed
command arguments remain normal CLI errors.

### `monitor retry` — Repair a terminal materialization retry (_current_)

**Status:** Implemented (socket, with an in-process fallback when no daemon is reachable).

A materialization retry that fails its last automatic attempt becomes _terminal_, and its monitor
takes no newer input until the retry is repaired (002 §2.7). These two commands are the repairs.
They name a retry exactly as `monitor explain` and `doctor` list it (`Retry <id>: status=terminal …`):
by its monitor id and its record id.

```
agentmonitors monitor retry rearm [--workspace <path>] [--socket <path>] [--format <toon|text|json>] -- <monitorId> <retryId>
agentmonitors monitor retry skip  [--reason <text>] [--workspace <path>] [--socket <path>] [--format <toon|text|json>] -- <monitorId> <retryId>
```

| Argument / Flag      | Default             | Description                                                                        |
| -------------------- | ------------------- | ---------------------------------------------------------------------------------- |
| `<monitorId>`        | —                   | Monitor whose retry outbox holds the retry                                         |
| `<retryId>`          | —                   | The retry's record id, as `monitor explain` and `doctor` list it                   |
| `--reason <text>`    | none                | `skip` only: why the observation is given up, recorded with the loss (≤ 200 chars) |
| `--workspace <path>` | current working dir | The workspace the retry was admitted in; also which workspace's daemon/db to reach |
| `--socket <path>`    | resolved default    | Unix domain socket path for the daemon (resolved like `monitor explain`, §1)       |
| `--format`           | auto (see §1)       | `toon`, `text`, or `json`                                                          |

- **`rearm`** returns the retry to automatic retry: its failed attempts and last error reset and its
  first retry delay (1 second) starts again. Its identity, stored observation and place in the
  monitor's order are unchanged. The monitor stays paused until the retry completes; then it takes
  newer input in order. If the retried attempt fails again, the retry backs off and can become
  terminal again exactly as before (attempt limit and backoff are unchanged).
- **`skip`** gives the retry up. In one transaction, its observation is recorded as an outstanding
  loss and the retry is removed. The loss is a drop under the one loss rule (002 §2), so `doctor`
  fails the monitor's check and `monitor explain` reports a materialization failure until a later
  event for the same object key supersedes it, with the wording and clearing rule of §15. Its
  error is the retry's last error followed by
  `Retry skipped after <n> failed attempts[: <reason>].` The reason is trimmed and may be at most
  200 characters, so the note and the reason always appear in full; when the whole error would
  pass the 1,024-character diagnostic cap, the last error is shortened and ends in `…`. The
  monitor takes newer input on its next tick, once no other retained work is ahead of it.
- **A retired verify artifact's retry.** When the retry's observation is a verify scratch artifact
  whose cleanup authority is in effect (002 §2.8), both commands remove the retry as
  verify-artifact cleanup instead: no loss is recorded, `doctor` and `monitor explain` report no
  dropped observation for it, and `rearm` does not re-arm it. Dropping it is the cleanup its owner
  asked for, and no later event could supersede a loss for its scratch key. The decision is made
  inside the repair's own store transaction. The command succeeds, wakes a paused watcher like any
  repair, and the monitor takes newer input on its next tick unless other retained work is ahead
  of it.

Both commands refuse, exit 1, and change nothing when:

- no retry of that monitor in that workspace has the id (a retry of another monitor or workspace is
  treated as not found): `<Re-arm|Skip> failed for retry <id> of monitor <monitorId> in workspace
<path>: Materialization retry record not found: <id>`;
- the retry is not terminal. A pending retry is still attempted automatically, so neither repair
  applies: `… Materialization retry record is pending, not terminal, so it cannot be
<re-armed|skipped>. It is still retried automatically (<n> of 5 attempts failed; next attempt at
<iso8601>): <id>`;
- `skip` only: the trimmed reason is longer than 200 characters: `Skip failed for retry <id> of
monitor <monitorId> in workspace <path>: Skip reason is <n> characters; at most 200 are allowed.`

The command asks the workspace's daemon (`retry.rearm` / `retry.skip`, Zod-validated params
`{ monitorId, retryId, workspacePath, reason? }`), waiting up to 15 seconds for its reply. While
another process holds the store's write lock, the daemon's own tick can wait up to 5 seconds for it
before the daemon reads the request, and the repair's write may then wait up to 5 seconds more; the
15 seconds cover both waits with a margin. A daemon blocked on a lock for longer than that can still
answer too late: the command then reports the outcome as unknown (below), and the daemon may apply
the repair after the command has given up. A daemon repair
(re-arm or skip) also wakes a watcher of that monitor that is paused on the retry, instead of
leaving it to its one-minute recheck. Which path applies depends on how far the request got:

- **No daemon accepted the connection** (no socket, connection refused): no daemon has the
  request, so the command applies the same core transaction to the workspace-resolved database
  (§1 "Database path resolution") and prints `No daemon running — applied to the persisted store;
it takes effect on the next tick.` first.
- **A daemon accepted the request but no reply arrived** (the wait above ran out, or the
  connection closed first): the daemon may already have applied the repair, or may still apply it
  once it reads the request, so the outcome is unknown. The command writes nothing, exits 3 and prints
  ``<Re-arm|Skip> outcome unknown for retry <id> of monitor <monitorId> in workspace <path>: the
daemon received the request but no reply arrived (<cause>). The <re-arm|skip> may already have
been applied, or may still be applied; nothing was written to the store from here. Check with `<explain command>` or
`<doctor command>` before running it again.`` (the commands are quoted and scoped as below).
- **The daemon answered with an error** (a refusal, or a daemon too old to know the method): the
  error is reported, never retried in-process.

Text output, after a re-arm:

```
Re-armed retry <id> of monitor <monitorId>: its failed attempts are reset and it is next attempted at <iso8601>.
The monitor stays paused until this retry completes, then takes newer input in order.
```

After a skip:

```
Skipped retry <id> of monitor <monitorId>. Its observation is recorded as an outstanding loss until a later event for the same object supersedes it; see `agentmonitors monitor explain [--workspace <path> --dir <path>] -- <monitorId>`.
The monitor takes newer input on its next tick unless other retained work is still ahead of it.
```

After either repair of a retired verify artifact's retry:

```
Removed retry <id> of monitor <monitorId> as verify-artifact cleanup: its observation is a verify scratch artifact whose cleanup has taken effect, so it is neither re-armed nor recorded as a loss.
The monitor takes newer input on its next tick unless other retained work is still ahead of it.
```

The suggested `monitor explain` (and, for an unknown outcome, `doctor`) runs verbatim from the
directory the repair ran in, quoted and scoped the way `doctor` scopes its remediation commands:
an argument that is not shell-safe is single-quoted, and when `--workspace` names another directory
than the current one the command carries `--workspace <path>`, which both commands take to mean that
workspace's own definitions; `--dir <path>` is carried only when the definitions are elsewhere.

JSON/TOON output is `{ action: "rearm"|"skip", outcome:
"rearmed"|"skipped"|"verify-artifact-cleanup", monitorId, workspacePath, via: "daemon"|"in-process",
retry }`. `outcome` says what the repair did (`verify-artifact-cleanup` for a retired verify
artifact's retry, whichever the action). `retry` is the record's safe metadata (`id`, `status`,
`attemptCount`, `nextAttemptAt`, `lastError`, `createdAt`, `updatedAt`): after a re-arm, its new
state, which keeps `lastError`; after a removal, its state when it was removed. The stored observation is never part of it. A refusal prints
`{ "error": "<message above>" }`.

The tick report names both commands for a terminal retry (002 §2.7), as do the `monitor explain`
materialization reason and the `doctor` remediation (§15). These repairs and every suggested
`monitor explain`/`monitor history` command **MUST** place all flags before an option terminator
`--`, followed by the monitor and retry IDs, so IDs such as `-watcher` remain positional.
This is the current behavior. For example:

```sh
agentmonitors monitor retry rearm --workspace /work/project -- -watcher 5f0c2c1e-7d0b-4f0e-9a53-2f6f0c1c9b11
agentmonitors monitor explain --workspace /work/project -- -watcher
agentmonitors monitor history --workspace /work/project -- -watcher
```

Shell quoting and workspace scoping remain unchanged. Any additional flags (including `--format`
and `--reason`) belong before `--`. Verified by the explain/doctor × rearm/skip leading-hyphen
regressions in `apps/cli/src/retry-repair.test.ts`, which execute the suggestions verbatim through
`/bin/sh` from another directory and check the persisted repair. Follow-up regressions in the same
suite execute skip-success and both unknown-outcome explain hints, plus doctor explain/history
hints for dropped observations, pending retries, terminal retries, orphan drops and orphan retained
work. They use `-watcher` and verify that inspection reads the intended retry or loss without
changing it.

Verified: `apps/cli/src/retry-repair.test.ts` (built CLI against a real `daemon run`: re-arm then
success with later input in order, re-arm then failure, skip with the loss in `doctor` and
`monitor explain` until superseded, each with one daemon and across a daemon restart; refusals
through the daemon and in-process; a reachable daemon's error reported, never applied
in-process; the in-process path, running the re-arm `doctor` suggests; re-arm and skip of a
retired verify artifact's retry through the daemon and in-process, with no loss and the monitor
resuming, and unregistered and foreign-workspace controls that still record the loss),
`libs/core/src/runtime/retry-repair.test.ts` and
`libs/core/src/runtime/retry-repair-retired-artifact.test.ts`.

---

## §7 `source` — Manage observation source plugins

**Source:** `apps/cli/src/commands/source.ts`
**Status:** `list` is fully implemented; `search`, `install`, `update`, `remove` are **placeholders — not implemented** (NP3).

### §7.1 `source list`

```
agentmonitors source list [--format <format>]
```

| Flag                | Type    | Default       | Description            |
| ------------------- | ------- | ------------- | ---------------------- |
| `--format <format>` | choices | auto (see §1) | `toon`, `json`, `text` |

Lists all sources registered via `registerCoreSources()` (currently: `file-fingerprint`,
`api-poll`, `command-poll`, `schedule`, `incoming-changes`).

**TOON format (`--format toon`):** encodes the source list using `@toon-format/toon` `encode()`.
It carries the same fields as the JSON value below; `fieldDescriptions` is rendered as
`{ field, description }` rows so long descriptions with bracketed examples round-trip cleanly.

**Text output (`--format text`):**

```
Installed sources:

  <name>
    Config fields: <field1>, <field2>, ...
    - <field1>: <description>
    Required: <field1>, ... (or "(none)")
```

**JSON output (`--format json`):**

```json
[
  {
    "name": "<string>",
    "configFields": ["<string>"],
    "scopeFields": ["<string>"],
    "fieldDescriptions": { "<field>": "<description>" },
    "required": ["<string>"]
  }
]
```

`scopeFields` remains as a backwards-compatible JSON alias for existing consumers. New users should read `configFields`; these are fields written flat inside `watch:` alongside `type`, not under a `scope:` key.
`fieldDescriptions` is additive metadata derived from each source's JSON Schema `description` and
rendered as plain terminal-safe text.

### §7.2 `source search` — placeholder

```
agentmonitors source search [query]
```

Prints to stderr:

```
Plugin search is not yet implemented. (query: "<query>")
Install plugins manually: pnpm add --prefix ~/.config/agentmonitors <package-name>
```

Exits 1.

### §7.3 `source install` — placeholder

```
agentmonitors source install <name>
```

Prints to stderr:

```
Plugin installation is not yet implemented: <name>
Install manually: pnpm add --prefix ~/.config/agentmonitors <name>
```

Exits 1.

### §7.4 `source update` — placeholder

```
agentmonitors source update [name]
```

Prints to stderr:

```
Plugin update is not yet implemented. (package: <name>)
```

Exits 1.

### §7.5 `source remove` — placeholder

```
agentmonitors source remove <name>
```

Prints to stderr:

```
Plugin removal is not yet implemented: <name>
```

Exits 1.

---

## §8 `schema` — JSON Schema management

**Source:** `apps/cli/src/commands/schema.ts`
**Status:** Fully implemented

### §8.1 `schema generate`

```
agentmonitors schema generate [-o <file>]
```

| Flag                  | Type   | Default | Description                                   |
| --------------------- | ------ | ------- | --------------------------------------------- |
| `-o, --output <file>` | string | —       | Write schema to file; omit to print to stdout |

Calls `generateMonitorSchema(registry.list())` from `@agentmonitors/core` and outputs the resulting JSON schema (pretty-printed with 2-space indent).

- **Without `--output`:** prints schema JSON to stdout.
- **With `--output <file>`:** writes to file and prints `Schema written to <file>`.

### Exit codes

Exits 0 on success. No explicit error handling; filesystem errors propagate as uncaught exceptions.

---

## §9 `daemon` — Runtime loop management

**Source:** `apps/cli/src/commands/daemon.ts`
**Status:** Fully implemented

### §9.1 `daemon once` — Single in-process tick

```
agentmonitors daemon once [monitorsDir] [options]
```

| Argument / Flag      | Type                  | Default            | Description                                                                                          |
| -------------------- | --------------------- | ------------------ | ---------------------------------------------------------------------------------------------------- |
| `[monitorsDir]`      | positional (optional) | `.claude/monitors` | Directory containing `MONITOR.md` files                                                              |
| `--workspace <path>` | string                | `process.cwd()`    | Workspace path for session projection and per-workspace db resolution (resolved to an absolute path) |
| `--format <format>`  | choices               | `text`             | `text`, `json`                                                                                       |
| `--force`            | boolean               | `false`            | Evaluate every monitor even if not yet due, and release held debounce batches now (for testing)      |

**Transport: in-process.** `daemonTickClient` calls `createRuntime(dbPath).tick()` directly — no daemon socket is contacted. `dbPath` is resolved via `resolveWorkspaceDbPath()` (see "Database path resolution" above) — for an enabled workspace this is the persisted-or-derived per-workspace db, not the bare global default, so `daemon once`'s writes are visible to `doctor` and every other workspace-aware command (issue #335).

**Text output:** `Evaluated <n> monitor(s), emitted <n> event(s).` — when one or more monitors'
`observe()` errored on the tick, the summary instead ends with `, <k> errored:` followed by one
indented `  <monitorId>: <message>` line per errored monitor (so a silently-swallowed source error
is not hidden behind a clean `emitted 0`). When nothing errored the line is unchanged, ending with
`.`, so a genuine no-change tick stays clean.

When one or more monitors were found but skipped because they are not yet due, the summary is
extended with a parenthetical suffix: `(<n> not yet due — next due in <s>s)`, where `<s>` is the
number of seconds until the soonest-due skipped monitor. The wording is intentionally generic so
it is accurate for both interval-based monitors (file-fingerprint, api-poll) and schedule monitors
whose cron window has not yet opened. This makes a second `daemon once` run within a monitor's
next-due window distinguishable from "no monitors found" — the two situations previously produced
identical output (issue #152).

**`--force` (issue #801):** for testing a monitor without waiting. Every monitor is observed even
when its interval has not elapsed or its cron window has not opened, and a debounce batch that would
otherwise settle (e.g. `urgency: high`'s 15s default) is materialized on this tick, so a change made
just before the run is reported as `emitted`. The forced observation is still recorded, so an
unforced run right after it reports the monitor as not yet due. Rollup windows and throttle
suppression are unchanged. See [002 §10.1](./002-runtime-delivery.md#101-daemon-once--single-tick).

Authors may configure a top-level `cadence.interval` or `cadence.cron` with an optional
`cadence.timezone` in the `MONITOR.md` frontmatter. Legacy cadence remains accepted (001 §3.1).
For monitors without an authored cadence, the runtime uses the source's default interval
(002 §2.1). The daemon's `--poll-ms` controls how often it wakes up to check which monitors are due.

**Monitors that cannot run:** a monitor file that does not parse, fails the schema, names an unknown
source or has invalid source config does not stop the tick. Each is printed as
`<monitorId>: skipped — <reason>` and listed in `skippedMonitors` with a `validationError`
([002 §2.5](./002-runtime-delivery.md#25-tick-result)). The exit code stays `0`. `daemon run` logs
a rejection when it first appears or its reason changes, not on every poll.

**JSON output (`--format json`):** the raw `RuntimeTickResult` object:

```json
{
  "evaluatedMonitors": ["<monitorId>", ...],
  "emittedEventIds": ["<eventId>", ...],
  "erroredObservations": [{ "monitorId": "<monitorId>", "message": "<error>" }, ...],
  "skippedMonitors": [{ "monitorId": "<monitorId>", "nextDueAt": "<iso8601>" }, ...]
}
```

### §9.2 `daemon run` — Continuous loop

```
agentmonitors daemon run [monitorsDir] [options]
```

| Argument / Flag        | Type                  | Default                           | Description                                                                                                                                                                                                                      |
| ---------------------- | --------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[monitorsDir]`        | positional (optional) | `.claude/monitors`                | Directory containing `MONITOR.md` files                                                                                                                                                                                          |
| `--workspace <path>`   | string                | `process.cwd()`                   | Workspace path for session projection and per-workspace db/socket resolution (resolved to an absolute path)                                                                                                                      |
| `--poll-ms <ms>`       | number (string)       | `30000`                           | Polling interval in milliseconds; whole number from `1` to `2147483647` inclusive                                                                                                                                                |
| `--socket <path>`      | string                | resolved default                  | Unix domain socket path for the daemon                                                                                                                                                                                           |
| `--reap-after-ms <ms>` | number (string)       | `300000`                          | Idle interval in milliseconds. Whole number from `0` to `2147483647` inclusive. `0` disables idle reaping.                                                                                                                       |
| `--detach`             | boolean               | `false`                           | Run the daemon in the background and return (issue #389 P1); see **Background mode** below                                                                                                                                       |
| `--log <path>`         | string                | `<workspace data dir>/daemon.log` | With `--detach`, append the backgrounded daemon's stdout+stderr here (created if missing). **Requires `--detach`** — given without it, the command errors rather than silently discarding the flag (issue #389 review finding 3) |

Starts the daemon loop: creates a Unix domain socket server, listens for IPC commands, then polls `runtime.tick()` at `--poll-ms` intervals. The runtime gates each monitor's observation by its effective cadence (002 §2.1).

**Db/socket resolution (issue #335):** with no `--socket`/`AGENTMONITORS_DB`/`AGENTMONITORS_SOCKET`
override, an enabled workspace binds to its persisted-or-derived per-workspace socket and db (the
same `resolveManualDaemonSocketPath()`/`resolveWorkspaceDbPath()` every other workspace-aware command
uses) rather than the bare global default. This is what makes a directly-invoked `daemon run` — the
Getting Started guide's own documented usage, with no flags beyond `[monitorsDir]` — agree with
`doctor`, `session open`/`list`, and `daemon status` about the workspace's durable state.

**Short intervals:** a pull monitor is observed every `ceil(interval / poll) * poll`. After its first
tick with monitors, the daemon prints one warning per monitor for which that is longer than its
interval, then one line with `agentmonitors daemon stop` and
`agentmonitors daemon run --detach --poll-ms N`, where `N` is the shortest such interval, plus
`--reap-after-ms 0` when this daemon has reaping disabled (002 §2.1). `--detach` prints the same
lines in the calling terminal.

**Idle reap:** a hand-started daemon with no session and no attached channel stops itself after
`--reap-after-ms` (default 300000, 5 minutes). For standalone use without agent sessions, pass
`--reap-after-ms 0`.

**Pre-enable daemon:** if a daemon for this enabled workspace still answers on the global socket,
`daemon run` warns on stderr with the command that stops it, then starts. If that daemon has the same
database open, `daemon run` instead exits 1 without starting (002 §10.3).

**Startup check:** refuses to start if another daemon is already listening at the resolved socket path (exits with error message and code 1). This check runs before `--detach` backgrounds anything, so `--detach` can never spawn a second daemon onto a bound socket.

**Recording the endpoint (_current_, issue #908):** in an enabled workspace, `daemon run --detach`
writes its socket and database to `.claude/agentmonitors.local.md`, as `session start` does, so that
`hook deliver` can reach a daemon started by hand. It does so after the started daemon is verified,
and also in the refusal above when the answering daemon is on the workspace's **derived** socket (the
refusal still exits 1, and says the socket was recorded). A socket already recorded is never
replaced, and another `--socket` is not recorded while a daemon answers on the derived socket, so a
second daemon does not redirect the workspace's hooks. A foreground `daemon run` records nothing.

The socket recorded is an explicit `--socket` path or the workspace's derived one; a TCP port given as
`--socket` is not recorded. **The first recorded
socket sticks:** it is also the one every later `session start` boots a daemon on, including a
one-off `--socket` given in a workspace that had none recorded. To reset it, stop that daemon
(`agentmonitors daemon stop --socket <path>`) and delete the `socket:` line (and `db:`, to return to
the derived database) from `.claude/agentmonitors.local.md`.

`AGENTMONITORS_SOCKET` and `AGENTMONITORS_DB` are per-process overrides: when either is set, nothing
is recorded, so an override is never pinned for later sessions. An `AGENTMONITORS_DB` that
names the workspace's own database (as in the restart command a hook prints, [002
§10.2](./002-runtime-delivery.md#102-daemon-run--continuous-loop--unix-socket-server)) overrides nothing and does not prevent recording.

`session start` re-reads the file before writing to it after a daemon boot, so what another command
wrote during the boot is kept. If monitoring was turned off during the boot, it writes nothing
to the file and registers no session.

**Background mode (`--detach`, issue #389 P1):** without it the daemon runs in the foreground and
occupies the terminal until `Ctrl-C` or `daemon stop` — but `init`'s "what happens next" summary
tells manual/non-plugin users to start the daemon themselves ([§3](#3-init--scaffold-a-monitor)),
which left them to discover `& disown` and their own log redirection. With `--detach`, the command:

1. Resolves every value exactly as the foreground path does (monitors dir, workspace, socket, db,
   `--poll-ms`, `--reap-after-ms`) and passes them **explicitly** to the child, so the backgrounded
   daemon is the same daemon a foreground run would have been.
2. Re-invokes itself as a detached, `unref`'d child running plain `daemon run` (no `--detach`) — the
   same `spawnDetachedDaemon()` path a hook-driven lazy boot takes ([§10.1](#101-session-start)) —
   with the child's stdout+stderr appended (never truncated) to `--log`.
3. Polls the socket until SOMETHING answers, up to 15s, racing that poll against the spawned child's
   own `error` event (issue #389 review finding 2): a synchronous OS-level spawn failure (bad
   `execPath`, `ENOENT`) is reported immediately with the real cause, rather than waiting out the
   full 15s and pointing at a log file the daemon never got the chance to write. On a genuine
   readiness timeout, the child (whose pid is now known) is sent `SIGTERM` before the command exits
   non-zero — a slow bind must not leave a live background daemon the user was told failed.
4. Once something answers, verifies the daemon that actually bound the socket IS the child THIS
   invocation spawned (issue #389 review finding 1): concurrent lazy-boot elsewhere (`session start`
   has no cross-process pre-spawn lock; only the bind-time startup lock,
   [§9.2](#92-daemon-run--continuous-loop) internals, serializes the actual bind) can make the
   spawned child lose the race and exit while a DIFFERENT daemon answers. `daemon status`'s response
   now carries the answering process's `pid` and `reapAfterMs` (see [§9.3](#93-daemon-status)) so
   `--detach` can compare it against its own spawned pid: on a match it reports success as before; on
   a mismatch it reports the OTHER daemon's pid and its actual reap setting (not the
   `--reap-after-ms` THIS invocation requested), exits non-zero, and suggests `daemon stop` + retry.
   Identity must be **proven**, not assumed: `daemon status` is retried within the same 15s readiness
   window, and an unproven outcome — a status call that keeps erroring, or one that reports no pid to
   compare against — is reported as a failure, never as success (round-2 review finding 3611413813).
5. **Never reports a failure while leaving its child running** (round-2 review finding 3611470928).
   Every non-success `--detach` outcome — readiness timeout, spawn error, race loss, and unproven
   identity — terminates the process THIS invocation spawned and confirms it is gone (`SIGTERM`,
   escalating to `SIGKILL` if it has not exited within a short grace window) before returning. Only
   the spawned child is ever signalled, through its own handle and only while it is still unreaped
   ([008 §5](./008-reliability-process-hygiene.md)): a child that has already exited counts as gone
   and its pid, which the OS may have reused, is never signalled. A daemon proven to be serving under
   a DIFFERENT pid belongs to a concurrent lazy boot and is left untouched. Without this, "the daemon did not start" could be
   false — an unowned daemon would keep serving, indefinitely under `--reap-after-ms 0`, and the
   retry the error message suggests would collide with the process that invocation orphaned. The
   error message states whether the cleanup succeeded.
6. On success, prints the pid, the socket, the log path, whether it recorded the socket for hooks,
   and whether idle reaping is active.

`--detach` composes with `--reap-after-ms 0`: that pair is the supported way to run a daemon that
stays up while **no** agent session is open (so a monitor can raise work for an idle agent), and the
success output says "reaping disabled" rather than an idle-stop window. The child is `detached: true`
and `unref`'d, so it outlives the shell that started it; `daemon stop` reaches it like any other.

**Signal handling:** `SIGINT` and `SIGTERM` trigger a graceful stop (closes the socket, exits the loop).

**Idle reaping** runs after each tick. `--reap-after-ms` accepts whole milliseconds from `0` to
`2,147,483,647` inclusive. Zero disables idle reaping. An active session or an attached channel
resets the idle interval. The daemon stops on the first successful reap check after both the
required idle interval and any observed channel protection deadline have elapsed. Until a session
has registered, the required idle interval is at least 10 seconds. A channel deadline includes
40 seconds of grace after its capped lease, and still applies if the heartbeat is removed.
See [006 §12.8](./006-agent-integration.md#128-the-lease-keeps-the-daemon-alive-for-an-idle-channel-attached-session-issue-435-option-a).

**Stdout per tick (when events emitted _or_ one or more monitors errored):**
`Emitted <n> event(s) from <n> monitor(s).` — when one or more monitors' `observe()` errored, the
line ends with `, <k> errored:` followed by one indented `  <monitorId>: <message>` line per errored
monitor. A tick that neither emits nor errors logs nothing (no per-tick noise), but an errored
monitor is never silent.

**Tick errors** that fail the whole tick (not a single monitor's `observe()`) are logged to stderr as `AgentMon runtime tick failed: <message>` but do not stop the loop.

### §9.3 `daemon status`

```
agentmonitors daemon status [options]
```

| Flag                | Type    | Default          | Description                            |
| ------------------- | ------- | ---------------- | -------------------------------------- |
| `--socket <path>`   | string  | resolved default | Unix domain socket path for the daemon |
| `--format <format>` | choices | `text`           | `text`, `json`                         |

No `--workspace` flag: like `hook claim`/`events list`, the socket resolution below is workspace-aware
via `CLAUDE_PROJECT_DIR`/the [default workspace](#default-workspace-_current_-issue-903), not an explicit flag (issue #335 — previously `daemon
status` used only `--socket`/the bare global default, so it could disagree with `doctor`/`session
list` about a workspace-scoped daemon they could already see). If the daemon is reachable (socket
`ping` succeeds, resolved via `resolveManualDaemonSocketPath()` the same way `doctor` resolves it),
queries status via the socket. Otherwise falls back to calling
`createRuntime(resolveWorkspaceDbPath(...)).status()` in-process against the same per-workspace
database `doctor` would read.

In an enabled workspace, a daemon for the same workspace still answering on the global socket
(started before the workspace was enabled) is reported: a warning line with the stop command in text
output, and `preEnableDaemon: { socketPath, pid, dbPath }` in JSON. The live daemon's reply also carries
`workspacePath`, the workspace it observes, which this match uses, and `dbPath`, the database it has
open.

**Text output** (when a daemon is actually running — `pid`/`Reaping` are omitted from the in-process
fallback, which has no OS process or reap window of its own to report):

```
Daemon running: yes|no
Socket: <path>
Workspace: <daemon's>[ (not this workspace: <current>)]
Pid: <n>
Sessions: <n>
Active sessions: <n>
Dormant sessions: <n>
Events: <n>
Reaping: disabled|stops after <n>s idle
Last tick: <n> monitor(s) skipped (<id>: <reason>; …), <n> monitor(s) errored (<id>: <message>; …)
Last tick: failed (<message>)
```

A running daemon prints at most one of the two `Last tick:` lines, and only when its last finished
tick threw, skipped a monitor that cannot run as written, or had an errored observation. Monitors
that are only waiting for their cadence are not counted. The text line caps each monitor's reason or
message at 120 characters, eliding the middle; JSON output keeps it whole. JSON output carries the same facts as
`lastTick`: `{ completedAt, failure?, skipped: [{ monitorId, reason }], errored: [{ monitorId,
message }] }`, present once the daemon has finished a tick, with empty arrays after a clean one. The
report lives in the daemon process, so the no-daemon fallback has none and `daemon once` does not
update it.

**JSON output:**

```json
{
  "running": <boolean>,
  "socketPath": "<string>",
  "pid": <number>,
  "sessions": <number>,
  "activeSessions": <number>,
  "suspendedSessions": <number>,
  "dormantSessions": <number>,
  "events": <number>,
  "reapAfterMs": <number>,
  "workspacePath": "<string>",
  "currentWorkspacePath": "<string>",
  "servesCurrentWorkspace": <boolean>
}
```

`workspacePath` is the workspace the answering daemon observes for, `currentWorkspacePath` the one
this command resolved, and `servesCurrentWorkspace` whether they are the same directory (issue
#903). Directories that are not enabled share one daemon, so the two can differ. A daemon too old
to report its workspace omits `workspacePath` and `servesCurrentWorkspace`, and the text line says
it is unknown.

`pid` (the OS process answering) and `reapAfterMs` (the `--reap-after-ms` this daemon is actually
running with; `0` = disabled) are additions from issue #389 review findings 1/4: `daemon run
--detach` reads them back to confirm the daemon it spawned is the one actually serving the socket
(rather than a different daemon that won a concurrent lazy-boot race), and to prove `--reap-after-ms`
reached the running process without waiting out the idle window. Both are absent from the
in-process fallback (no live daemon to ask).

### §9.4 `daemon stop`

```
agentmonitors daemon stop [--socket <path>]
```

| Flag              | Type   | Default          | Description                            |
| ----------------- | ------ | ---------------- | -------------------------------------- |
| `--socket <path>` | string | resolved default | Unix domain socket path for the daemon |

Resolves the socket the same workspace-aware way `daemon status` does (issue #335). Sends a `stop` message to the daemon over the socket. Prints `AgentMon daemon stopping.` on success, followed by the `Workspace:` line of `daemon status` (§9.3), (issue #903). Without `--socket`, it refuses to stop a daemon that serves another workspace: it names that workspace and the `--socket` command that stops it, and exits 1 with the daemon still running. A daemon that reports no workspace, or that does not answer `status`, is stopped as before.

When nothing listens there (no socket file, or one left by a dead daemon) it prints
`No daemon running.` and exits 0. Without `--socket`, in an enabled workspace it also warns about a
daemon for the workspace still on the global socket (§9.3); if that is the only daemon found, it
prints `No daemon running at <workspace socket>.` with that warning and exits 1 because one is still
running. Any other error goes to stderr with exit 1.

---

## §10 `session` — Manage agent sessions

**Source:** `apps/cli/src/commands/session.ts`
**Status:** Fully implemented. `open`, `close` and `list` route through the daemon socket, with the no-daemon store path described under "In-process vs. socket commands" (issue #802). `start` and `end` are hook lifecycle commands and keep their own daemon handling.

### §10.1 `session open`

```
agentmonitors session open --host-session-id <id> [options]
```

| Flag                       | Type              | Default                    | Description                                                                                                                                                                                                                                                      |
| -------------------------- | ----------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--host-session-id <id>`   | string (required) | —                          | Host session id from the integrating runtime                                                                                                                                                                                                                     |
| `--workspace <path>`       | string            | the default workspace (§1) | Workspace path for the session; resolved to an absolute path (`path.resolve()`) the same way `doctor`/`daemon once`/`daemon run` resolve theirs (issue #335), so a relative or trailing-slash value cannot silently fail `doctor`'s exact-string workspace match |
| `--socket <path>`          | string            | resolved default           | Unix domain socket path                                                                                                                                                                                                                                          |
| `--agent-identity <id>`    | string            | —                          | Explicit AgentMon agent identity                                                                                                                                                                                                                                 |
| `--hook-state-path <path>` | string            | —                          | Override hook-state file path                                                                                                                                                                                                                                    |
| `--role <role>`            | choices           | `lead`                     | `lead`, `subagent`                                                                                                                                                                                                                                               |
| `--format <format>`        | choices           | `text`                     | `text`, `json`, `id`                                                                                                                                                                                                                                             |

Calls `claudeCodeAdapter.createSessionInput()` before sending to the daemon (`session.open` IPC method). With no daemon accepting the connection, the same input opens (or resumes) the session in the workspace's persisted store, so the next `daemon once` projects into it. The open is an explicit registration at the current time, so it reopens a session whose recorded end is earlier ([002 §6.1](./002-runtime-delivery.md#61-session-identity)); the JSON record carries `endedAt` while a session is ended.

**Text output:**

```
Opened session: <session.id>
Agent identity: <session.agentIdentity>
Hook state: <session.hookStatePath>
```

**Dormancy note (_current_, issue #808).** With `--format text` or `id`, a note on **stderr** says
that the session goes dormant after 30 minutes without activity, that `events list` and `events ack`
count, that a daemon with idle reaping on then stops if nothing else keeps it up, and the command
that keeps one running (`agentmonitors daemon run --detach --reap-after-ms 0`, after `daemon stop`
when one is already running; it asks for a custom monitors directory to be added). When a daemon is
running, it says that one started by an earlier release does not count reads. It reports the running daemon's own `--reap-after-ms` and is omitted
when that daemon has reaping disabled. With no daemon it describes the default. `--format json`
never prints it. For a daemon that a service manager keeps up with no open session, see
[Persistent daemon](../../apps/website/src/pages/docs/persistent-daemon.md).

**JSON output:** full `AgentSessionRecord` object.

**`--format id` output:** just `<session.id>` — no surrounding text, no JSON envelope. Added
(issue #338 item 4) so verification recipes that only need the AgentMon session id for later
commands don't need a hand-rolled JSON-parsing one-liner:

```bash
AGENTMON_SESSION_ID=$(agentmonitors session open --host-session-id "$HOST_ID" --format id)
```

### §10.2 `session close`

```
agentmonitors session close <sessionId> [options]
```

| Argument / Flag      | Type                  | Default                                                | Description                                                              |
| -------------------- | --------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `<sessionId>`        | positional (required) | —                                                      | AgentMon session id                                                      |
| `--socket <path>`    | string                | resolved default                                       | Unix domain socket path                                                  |
| `--workspace <path>` | string                | `$CLAUDE_PROJECT_DIR`, else the default workspace (§1) | Workspace whose daemon or persisted store holds the session (issue #802) |
| `--format <format>`  | choices               | `text`                                                 | `text`, `json`                                                           |

Marks the session dormant (`session.close` IPC method).

**Text output:** `Closed session: <session.id>`

**JSON output:** full `AgentSessionRecord` object.

### §10.3 `session list`

```
agentmonitors session list [options]
```

| Flag                 | Type    | Default                                                | Description                                                    |
| -------------------- | ------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| `--socket <path>`    | string  | resolved default                                       | Unix domain socket path                                        |
| `--workspace <path>` | string  | `$CLAUDE_PROJECT_DIR`, else the default workspace (§1) | Workspace whose daemon or persisted store to read (issue #802) |
| `--format <format>`  | choices | `text`                                                 | `text`, `json`                                                 |

**Text output:** one line per session: `<id>  <status>  <agentIdentity>  <workspacePath | "(global)">`, then `  host pid <n>` or `  host unknown` when a hook recorded evidence, then for a suspended session `  suspended since <ISO time>, expires <ISO time>` (002 §6.3). `<status>` is `active`, `suspended` or `dormant`.

**JSON output:** `AgentSessionRecord[]` array.

### §10.4 `session start` — Lazy-boot daemon and register session

```
agentmonitors session start
```

No flags. Like `hook deliver`, this command is hook-invoked and reads its context from the **Claude
Code hook payload on stdin** (a JSON object — there is **no `CLAUDE_CODE_SESSION_ID` env var**; see
006 §5.0). If stdin is a TTY or empty/unparseable, the payload is `{}`.

| Payload field | Description                                                              |
| ------------- | ------------------------------------------------------------------------ |
| `session_id`  | Host session id (required; quiet no-op if absent — not a Claude session) |
| `cwd`         | Workspace path when `CLAUDE_PROJECT_DIR` is unset, then `process.cwd()`  |

**Workspace (_current_, issue #876):** for Claude Code, `CLAUDE_PROJECT_DIR` wins over the payload's
`cwd`, which follows the agent after `cd`. Codex uses the payload's `cwd`
([006 §5.0](./006-agent-integration.md#50-input-contract-stdin-json)). `session end` and
`hook deliver` choose the workspace the same way.

**Normalization (_current_, issue #877):** all three resolve that path to an absolute, normalized
form, as `session open` does, because events are projected by exact path match. Symlinks are not
resolved.

**Behavior:**

0. Reads the hook payload from stdin. `hostSessionId = session_id`; if absent, exits silently (not a Claude session).
1. Reads `.claude/agentmonitors.local.md` in the workspace. If absent or `enabled: false`, exits silently (quick-exit).
2. Derives per-workspace socket/db paths via `workspacePaths()` (overridden by `socket`/`db` fields in the local state file if present).
3. Pings the socket once. A daemon on another protocol version gets no write: the command reports it on stderr and stops ([002 §10.4](./002-runtime-delivery.md#104-ipc-wire-protocol)). With no daemon, it starts or joins one through the shared start-or-join path ([002 §10.2](./002-runtime-delivery.md#102-daemon-run--continuous-loop--unix-socket-server)): a detached `daemon run` with the derived socket/db paths, the monitors dir and `reap-after-ms` from the local state, at most one start per backoff interval, waiting up to 8 seconds. If that does not end ready, it writes `lastBootFailureAt` and one stderr line naming the reason (pending, backoff, failed or uncertain) and `agentmonitors doctor`, and does not open the session.
4. Persists the resolved socket/db paths back to `.claude/agentmonitors.local.md` (so sibling hooks can use them without re-deriving). Derived paths are recorded with the workspace they belong to, and a copy of the file in another directory ignores them ([002 §10.2](./002-runtime-delivery.md#102-daemon-run--continuous-loop--unix-socket-server)).
5. Opens a session via the `session.open` IPC method (`claudeCodeAdapter.createSessionInput()` with `hostSessionId` and `workspacePath`) and the hook's start time as `registeredAt`. If the daemon reports the session ended after that time, it is not reopened and stderr says so ([002 §6.1](./002-runtime-delivery.md#61-session-identity)).
6. **Surfaces the post-compact recap in the same process.** `session start` reads the hook payload
   once and uses it to reserve, render, and write the `SessionStart` hook JSON for that session when
   there are recap candidates. It awaits the stdout write before committing, using the same flow
   as `hook deliver` (006 §5.6). If the write fails, including an asynchronous `EPIPE`, it releases
   the reservation and preserves each row's prior delivery state and the recap cursor.
   A successful write consumes offers only for posts represented in the rendered context,
   including a post shown with a truncated body. Posts omitted by the 4,000-character cap keep
   their current offer, including a final needs-attention offer. Later recaps can show unread
   monitor events and posts eligible under the retry policy in 002 §7.2.
7. **Waits for first baselines.** Returns once the daemon has observed each monitor at least once,
   so a change made afterwards is delivered. The wait is bounded at 5 seconds; a monitor still
   without a baseline, or whose first observation failed, is named on stderr, and stderr also says
   when the baselines could not be checked
   ([002 §2.10](./002-runtime-delivery.md#210-first-baseline-at-session-start-current)).

**Output:**

- **stdout** — **Nothing pending** (a fresh start with no unread events) → **no stdout**.
  **Compact-resume with unread events** → the `SessionStart` recap JSON on stdout (the
  `additionalContext` carries the unread events' bodies). This is the only `session …` subcommand
  that emits hook-wire JSON, so its stdout MUST stay clean (wire JSON only).
- **stderr** — on successful registration, a one-line ack `AgentMon: session <id> registered;
daemon at <socket>` (issue #420 P3). Silent success was a dead end that forced a hand-wiring user
  to run a second `session list` just to confirm it worked. stderr keeps stdout wire-clean (the
  Claude Code host never reads hook stderr), so this never disturbs the recap JSON. Not emitted on
  the quick-exit paths — only when a session is actually registered.
- **stderr, missing or unreadable payload** (issue #908) — when stdin yields no string `session_id`
  (a terminal, empty input, invalid JSON, `{}`, a misspelled field), `session start` and
  `hook session-start` for `--host claude` write one line saying so and naming `--help`. stdout stays
  empty and the exit code is 0. The not-enabled quick-exit stays silent.

**Exit code (two layers):**

- The command **always exits 0** (issue #536). A failure — no daemon after start-or-join, or a `session.open`/reserve/commit/write error — is reported on **stderr** only. Every host hook entry point (`session start`, `session end`, `hook deliver`, `hook session-start`, `hook session-end`, `hook pre-compact`, `hook post-compact`) enforces exit 0 once, at the CLI entry, including after an uncaught exception or an unhandled rejection.
- The **plugin hook wrapper** (`agent-plugins/agentmonitors/hooks/hooks.json`) still runs the command as `agentmonitors session start || true`; hand-wired hooks without the wrapper get the same guarantee from the command itself.

**Transcript location (issue #535).** When the hook payload carries `transcript_path`, `session start` records
that path, and only the path, as the evidence source the channel confirms its pushes against
([006 §4.5.2](./006-agent-integration.md)). The record is
`<dataRoot>/agentmonitors/host-evidence/claude-transcript-<sanitized host session id>.json`. A path
that is not absolute or does not name `<session_id>.jsonl` is ignored, and recording never fails
the command. Transcript content is never read here.

**Designed for use as a `SessionStart` hook** (see 006 §5.6). Claude Code does not need the daemon to be pre-started.

### §10.5 `session end` — Deregister session

```
agentmonitors session end
```

No flags. Reads the same stdin hook payload as `session start` (`session_id` + `cwd`; the session id
never comes from the environment) and chooses the workspace as `session start` does (§10.4).
`--help` on both commands documents the payload with an example.

**Behavior:**

0. Reads the hook payload from stdin. `hostSessionId = session_id`; if absent, `--host claude` writes
   one line to stderr and exits 0 (issue #908).
1. Reads `.claude/agentmonitors.local.md`. If absent, `enabled: false`, or no `socket` field, exits silently.
2. If the daemon is unreachable or on another protocol version, exits silently.
3. Calls `session.list` to find the runtime session whose `hostSessionId` matches the payload's `session_id`, then calls `session.close` on it with the hook's start time as `endedAt`. The daemon ignores an end older than the session's latest registration ([002 §6.1](./002-runtime-delivery.md#61-session-identity)); stderr then reports that the session was kept open.

**Output:** stdout is always empty (this command has no wire output). On a successful close, a
one-line ack `AgentMon: session <id> ended` is written to **stderr** (issue #420 P3), symmetric with
`session start`'s registration ack. The other quiet-return paths above (not enabled, no socket,
unreachable daemon, or no matching session) stay fully silent.

After all sessions for a workspace are closed, a channel that keeps refreshing its heartbeat can
keep the daemon running. If its heartbeat is removed, the next idle check can start the idle
interval, and any previously observed channel protection deadline still applies. With idle reaping
enabled, the daemon stops at a tick once both deadlines have elapsed. See [§9.2](#92-daemon-run--continuous-loop).

**Designed for use as a `Stop` hook** in Claude Code.

---

## §11 `events` — Query or acknowledge runtime events

**Source:** `apps/cli/src/commands/events.ts`
**Status:** Fully implemented. Both subcommands route through the daemon socket, with the no-daemon store path described under "In-process vs. socket commands" (issue #802).

### §11.1 `events list`

```
agentmonitors events list [--session <id>] [options]
```

`events list` has two modes:

- **Workspace listing** (no `--session`, _current_, issue #866) — read-only: the materialized
  `monitor_events` rows of `--workspace`, plus workspace-agnostic (global) rows, newest first. It
  needs no session. It reads and changes **no delivery state** (unread, claimed, acknowledged),
  which is per session, so rows carry no `deliveryState`. Ephemeral-monitor events
  ([007 §4.6](./007-agent-facing-interaction.md)) and direct posts
  ([002 §7.2](./002-runtime-delivery.md#72-direct-posts-and-required-acknowledgement-current))
  belong to sessions and are never listed here.
- **Session listing** (`--session <id>`) — the events projected into that session, with its delivery
  state.

Both modes use the daemon socket, with the no-daemon store path of §1. `events ack` still requires
`--session`.

**`--session` takes the AgentMon session id** on both `events list` and `events ack` — the `id` from
`session open` / `session list`, not the host's own session id (`hostSessionId`). A value that names
no AgentMon session, including a host session id or an empty string, makes either command exit 1
with `Session not found: <value>` on stderr, on both the daemon and the no-daemon store path. A
session with no events still lists `[]` and exits 0. (A bare `events ack` with no daemon reachable
is refused for the missing `--event-ids` before the session is looked up.)

**Every `Session not found` error carries a hint** (issue #908) that points to `agentmonitors session
list` (`--format json` shows each `id` beside its `hostSessionId`): a `Hint:` line on stderr in text
mode, and a `hint` field beside the unchanged `error` in JSON.

| Flag                  | Type                | Default                                                | Description                                                                          |
| --------------------- | ------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `--session <id>`      | string              | —                                                      | AgentMon session id; selects the session listing                                     |
| `--socket <path>`     | string              | resolved default                                       | Unix domain socket path                                                              |
| `--workspace <path>`  | string              | `$CLAUDE_PROJECT_DIR`, else the default workspace (§1) | Workspace to list, or whose daemon or persisted store holds the session (issue #802) |
| `--monitor <id>`      | string              | —                                                      | Filter by monitor id                                                                 |
| `--urgency <urgency>` | choices             | —                                                      | `low`, `normal`, `high`                                                              |
| `--tag <tag>`         | string (repeatable) | `[]`                                                   | Filter by tag; may be specified multiple times                                       |
| `--scope <pairs>`     | string              | —                                                      | Scope filters as `key=value,key2=value2`                                             |
| `--since <iso>`       | string              | —                                                      | Only events created after this ISO-8601 date or date-time                            |
| `--limit <n>`         | positive integer    | —                                                      | Only the newest `n` matching events                                                  |
| `--unread`            | boolean flag        | —                                                      | Only unread events (unacknowledged — see note below); requires `--session`           |
| `--since-baseline`    | boolean flag        | —                                                      | Only events since the session baseline; requires `--session`                         |
| `--format <format>`   | choices             | auto (see §1)                                          | `toon`, `json`, `text`, `id`                                                         |

`--since` is exclusive of the given instant. A date alone is UTC midnight; a date-time with no zone
is local time. An unparseable `--since`, a `--limit` that is not a positive whole number, or
`--unread`/`--since-baseline` without `--session` exits 1. `--format id` prints one event id per
line and nothing when there are none.

**Unknown `--monitor` (workspace listing).** A monitor id exits 1 with `Unknown monitor: <id>` when
`<workspace>/.claude/monitors` defines no monitor with it (a definition that fails to parse still
counts) **and** the workspace has no event or observation-history record for it. A known monitor
with nothing matching lists `[]` and exits 0. A monitor defined only in another directory is known
once a tick has observed it. The session listing does not check `--monitor`.

**Session-only ids (workspace listing).** `--monitor message/post` and any `--monitor ephemeral:...`
exit 1: those events belong to one session, and the message points at `--session <id>`.

**A daemon for another workspace (workspace listing).** The listing asks the daemon what it serves
(the `scope` IPC method) and exits 1, naming that workspace, when the daemon serves neither this
workspace nor this workspace's database. This happens when `--socket` or `AGENTMONITORS_SOCKET` names
another workspace's daemon. A daemon sharing the database is accepted, as is a daemon too old to
answer `scope`.

**No store yet (workspace listing).** With no daemon reachable and no database file for the
workspace, the listing is empty (`No events found.` in text), exits 0 and creates nothing. stderr says
the workspace has no persisted store yet.

**`--session` discovery (issue #420 P2).** A manual/no-docs user has no obvious way to find a
session id, so `events list --help` points at `agentmonitors session list`, and `events ack`, which
requires `--session`, appends the same pointer to `error: required option '--session <id>' not
specified` (the default `error:` line and the non-zero exit are unchanged).

**The modes are stated in `--help` (issue #389 P3).** `events --help` renders one summary line per
subcommand: _"List the workspace's events, or one session's with `--session <id>`"_ and
_"Acknowledge one or more events for a session (requires `--session <id>`)"_. `events list --help`
says the workspace listing shows and changes no delivery state.

**A listing is session activity (issue #808).** `events list` and a successful `events ack` advance
the session's last activity and revive one that inactivity retired, with a daemon or on the store
path; neither changes an ended or suspended session
([002 §6.2](./002-runtime-delivery.md#62-inactivity-retirement-for-unverifiable-sessions-current)).

**`--unread` matches "unacknowledged," not "never seen" (002 §7; issue #338 item 1).** It filters
on `acknowledgedAt IS NULL`, which **includes** events already claimed at a delivery lifecycle but
not yet run through `events ack`. Each returned event's `deliveryState` field (see below)
disambiguates: `unread` (never surfaced), `claimed` (surfaced once, still unacknowledged), or
`acknowledged`.

**TOON output (`--format toon`):** encodes the `MonitorEventRecord[]` array using `@toon-format/toon` `encode()`. Decodes losslessly to the JSON value.

**Text output (`--format text`):** the compact view, and the default in a human terminal (agent
contexts default to `toon`; see "Output formats"). `--help` names it. In the session listing, one
line per event: `<id>  <monitorId>  <urgency>  <deliveryState>  <title>`,
with a trailing `  <summary>` appended when the event's per-object `summary` (002 §5.1) says
something the monitor's authored `title` (002 §5.4) doesn't already — i.e. `summary` differs from
`title`. `title` names what the monitor is _for_; it's identical across every row from a
multi-object source (e.g. a `file-fingerprint` glob watching several files), so without this
suffix those rows would render as indistinguishable duplicates.

Deliberately **NOT** also suppressed when `summary` equals `body`, unlike the delivery transports'
`buildEventBlock` detail line (006): that second guard exists there because the rendered block
template ALSO prints `body` on its own line below the detail, so an equal summary/body would
duplicate it. This `--format text` row never renders `event.body` at all, so there is no duplicate
to guard against — suppressing on `summary === body` here would just drop the only per-object
detail a `{ title, body }`-only observation has (issue #449 review).

Every human-text field in the row (`monitorId`, `title`, the `summary` suffix) is
**source-/author-controlled and untrusted** — a monitor's authored `name` (frontmatter) or a
source's own `title`/`summary` can carry a raw CR, LF, Unicode line/paragraph separator, or a
terminal escape sequence. Each field is passed through a control-safe single-line transform before
interpolation: CR/LF and the Unicode LINE/PARAGRAPH SEPARATOR collapse to a single space (keeping
the row one physical line); every other C0/C1 control character, DEL, and TAB is escaped to a
visible `\uXXXX` form rather than silently dropped or passed through raw — so a hostile payload
cannot forge an extra row or emit a raw escape sequence to the terminal, and is visible rather than
silently absorbed (issue #449 review). `--format json`/`--format toon` are unaffected — `summary`
is already a field on the returned `MonitorEventRecord`, and those formats do not risk row-forging
in the same way.

In the workspace listing, the delivery-state column is replaced by the event's created time
(ISO-8601): `<id>  <monitorId>  <urgency>  <createdAt>  <title>`, with the same `summary` suffix.
When the event has a change summary (`diffText`), it follows on lines indented four spaces, bounded
like the delivery transports' `Changes:` section ([006 §4](./006-agent-integration.md)) and
control-escaped line by line (TAB becomes two spaces), so it cannot forge a row. The monitor's
instruction body is not printed; JSON and TOON carry it.

**JSON output (`--format json`):** `MonitorEventRecord[]` array. Each element carries a
`acquiredAt` field: an ISO-8601 source-return timestamp for a poll with recorded acquisition,
or `null` for legacy events and for non-poll events, except a watched batch that follows a clock step
(002 §1.1.7). TOON carries the same value. For a poll event,
`createdAt` remains the observation's tick provenance; other producers keep their own
`createdAt` rules.

Each element also carries a
`deliveryState?: 'unread' | 'claimed' | 'acknowledged'` field reporting the **requesting session's**
delivery state for that event (002 §7). Present only in the session listing; the workspace listing
has no single session's state to report and omits it.
Direct posts also carry `messageState` ([002 §7.2](./002-runtime-delivery.md#72-direct-posts-and-required-acknowledgement-current)).
The text format uses that value in the delivery-state column for a post.

**Scope parsing:** the `--scope` value is split on `,`, then each segment is split at its first `=` to build a `Record<string, string>`, so a value may contain `=` (_current_, issue #889). Segments that cannot be parsed as `key=value` are silently dropped.

**Note on `--tag`:** this flag is repeatable (using a custom `collectTag` accumulator). Example: `--tag foo --tag bar` filters for events tagged with both `foo` and `bar`.

If a matching event has malformed persisted tags, its text line includes a diagnostic. JSON and
TOON include `tagsError` and an empty `tags` array on that row. Other matching events remain in the
list. Malformed cells never match `--tag`.

### §11.2 `events ack`

```
agentmonitors events ack --session <id> [options]
```

| Flag                 | Type              | Default                                                | Description                                                              |
| -------------------- | ----------------- | ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `--session <id>`     | string (required) | —                                                      | AgentMon session id                                                      |
| `--socket <path>`    | string            | resolved default                                       | Unix domain socket path                                                  |
| `--workspace <path>` | string            | `$CLAUDE_PROJECT_DIR`, else the default workspace (§1) | Workspace whose daemon or persisted store holds the session (issue #802) |
| `--event-ids <ids>`  | string            | —                                                      | Comma-separated event ids; omit to ack all unread                        |

On success prints `Acknowledged <n> events.` (`1 event.` for one), where `<n>` counts events that
were unread until this command; an already-acknowledged id is accepted and not counted. A daemon
older than the CLI reports no count, and the CLI then prints `Acknowledged events.`. No `--format`
flag; error output goes to stderr.

**Unknown ids.** Every id in `--event-ids` must be one of the session's events. Otherwise the command
exits 1 with
`Events not found in session <session>: <ids>. Nothing was acknowledged; retry with the remaining ids.`,
naming each such id, and acknowledges none of the ids, including the valid ones. An `--event-ids`
value that names no id at all (`""` or `,`) exits 1 with `--event-ids named no event ids`.

Bulk acknowledgement covers every event `events list --unread` shows for the session, including
net-suppressed and Interpret-suppressed ones that were never delivered to a transport
([002 §7](./002-runtime-delivery.md)), and events whose tags are malformed. The one exception is
below.

**Exception — rows leased by an in-flight delivery reservation:** omitting `--event-ids`
acknowledges every unread row for the session **except** any currently held by outstanding
delivery reservations (issue #300) — for example, a channel push still mid-surfacing one or more
events. Those rows are left unread so they can still be redelivered if their reservation is
released instead of committed; each becomes eligible for a future no-`--event-ids` ack once its
reservation resolves. `monitor explain`/`hook deliver --debug` report this state as `reserved-in-flight`, never
`already-claimed`, and never recommend `events ack` for it.

---

## §12 `hook` — Claim hook-delivery payloads

`hook session-start`, `hook session-end`, `hook pre-compact`, `hook post-compact`,
and `hook deliver` accept `--host claude|codex` (default `claude`). Codex hook
stdin supplies `session_id`, `cwd`, and `hook_event_name`. Session start opens a
lead session with the `codex` adapter, without a transport binding; verification
against the shared control socket belongs to the daemon-side transport (§006 11.8).
Compaction commands are no-ops. Every `hook` subcommand has a `--help` description. Codex delivery uses hook-specific JSON only at
SessionStart, UserPromptSubmit, PreToolUse, and PostToolUse; other events do not
reserve work, even with a lifecycle override. See 006 §11.3 for probe evidence.
When the daemon is cold, Codex session registration continues in a detached
background process without claiming a SessionStart recap; subsequent hooks can
deliver once registration succeeds. SessionStart checks the last end timestamp
and opens under a per-workspace, per-host-session lock; SessionEnd records the
maximum end timestamp and closes under the same lock. Daemon readiness for a
start is awaited before taking the lock. Overlapping mutations serialize in
lock-acquisition order; the end marker filters starts whose entry time is not
after an already recorded end. Lock acquisition is bounded. An orphaned lock is
never removed automatically and degrades that session to best-effort ordering.
If locking or marker I/O fails, the hook falls back to best-effort marker and
session handling.

Each foreground Codex hook has a 2-second absolute budget, matching the existing
daemon RPC timeout in `apps/cli/src/daemon-ipc.ts`. It stops foreground work
early enough to use the last 200 ms for best-effort release of known reservations.
This bounds waits on external parties (daemon IPC, stdout and release); local
synchronous work such as state-file reads and rendering is not bounded by it.
Foreground Codex hook processes exit after their action completes, with a
watchdog at the budget's end; pending stderr diagnostics may be dropped and
cannot keep the process alive. The action waits for an advisory stdout write
to complete or time out and joins known reservation releases until they settle
or the cleanup cutoff passes before exiting.
A reservation whose response was lost, or whose release cannot be confirmed,
returns through the daemon's reservation lease expiry (006 §4.5.1). Output is
written in one call before commit. If that write stalls past the deadline,
stdout may contain a partial JSON object; the hook does not start a commit after
the deadline. A commit request sent before expiry may still have an uncertain
outcome if its response is lost, as described in 006 §4.5.1; a known
reservation whose commit was not handed to the socket is released best effort.
Direct-post offers retain the existing preparation rules in that section: a
prepared offer can be consumed even if the write later fails or stalls, while
the post remains in session-scoped unread history.

**Source:** `apps/cli/src/commands/hook.ts`
**Status:** Fully implemented. Routes through the daemon socket.

### §12.1 `hook claim`

```
agentmonitors hook claim --session <id> --lifecycle <lifecycle> [options]
```

| Flag                      | Type               | Default          | Description                                                    |
| ------------------------- | ------------------ | ---------------- | -------------------------------------------------------------- |
| `--session <id>`          | string (required)  | —                | AgentMon session id                                            |
| `--socket <path>`         | string             | resolved default | Unix domain socket path                                        |
| `--lifecycle <lifecycle>` | choices (required) | —                | `turn-interruptible`, `turn-idle`, `post-compact`              |
| `--format <format>`       | choices            | `json`           | `text`, `json` — **default is `json`** (unique among commands) |

Claims a pending delivery payload for a session at the specified lifecycle point (`hook.claim` IPC method). Returns `null` if no delivery is pending.

**Unknown ids fail (_current_, issue #908).** A `--session` value that names no AgentMon session
exits 1 with `Session not found: <value>`, as `events list` does (§11.1); `null` only means nothing
is pending. A host session id is not accepted: when the value matches one, the hint names the AgentMon
id or ids to pass instead.

Unacknowledged claims return to pending after **30 minutes** by default, then follow their
urgency's next delivery point. Expiry never acknowledges. Configure the shipped runtime in the
existing workspace coordination file, `.claude/agentmonitors.local.md`:

```yaml
---
enabled: true
claim-ttl-ms: 60000
---
```

`claim-ttl-ms` is a **positive safe integer in milliseconds** (`60000` means one minute).
When constructing a runtime/store, zero, negative, fractional and nonnumeric values are rejected
with an error naming the setting; they never silently fall back to the default. Coordination-only
reads and rewrites preserve the complete policy-field line byte for byte, including separator and
trailing whitespace, without validating or applying it. Runtime composition trims/interprets only
the value after the colon. Other coordination fields retain their existing normalization. Thus editing a bad
replacement does not prevent session start/end against an already-running daemon, and a disabled
workspace still takes its silent lifecycle quick exit. Precedence is the target workspace's
`claim-ttl-ms`, when present, then **1,800,000 ms (30 minutes)**. There is no claim-TTL CLI flag or
environment override. Database/socket overrides select storage/transport; they do not override
this policy. Explicit workspace arguments and hook workspace context select the coordination file;
unscoped runtime composition uses `CLAUDE_PROJECT_DIR`, then the current directory. Offline
`monitor history` without `--workspace` selects storage and policy from cwd while leaving its
history query unscoped; `CLAUDE_PROJECT_DIR` does not select a different policy for that database.

The policy applies to monitor events store-wide, across all urgency bands. Direct posts use
their own schedule (§18). Daemon run (including lazy/detached startup), daemon once, and
in-process CLI readers including doctor/explain resolve the same workspace file through runtime composition. `enabled` controls automatic startup, not this
setting's use by explicitly invoked commands. Session coordination rewrites preserve the value.
Restart a running daemon after editing it: runtimes load policy when opening their store. Omitting
or deleting the setting restores the default. SDK callers retain the `RuntimeStore` constructor's
`claimTtlMs` option.

The durable cycle starts at the first claim or the latest claim after expiry and survives restarts
and downtime. Recaps within a live cycle do not extend it. In-flight reservation leases remain
independent. See [002 §7.1](./002-runtime-delivery.md#71-claim-expiry-current).

**JSON output (default):**

```json
<DeliveryClaim object | null>
```

**Text output (`--format text`):**

- If no pending delivery: `No pending delivery.`
- If delivery present: prints `claim.message` **verbatim** — the runtime's unattributed semantic
  body ([002 §9.2](./002-runtime-delivery.md#92-normal-urgency)). No transport attribution is added
  here; `hook claim` is a diagnostic view of the claim, not a delivery surface.

---

### §12.2 `hook deliver`

```
agentmonitors hook deliver [--host <host>] [--lifecycle <lifecycle>] [--format <format>] [--socket <path>] [--debug]
```

| Flag                      | Type    | Default          | Description                                                                                                                                |
| ------------------------- | ------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--host <host>`           | choices | `claude`         | Hook host: `claude` or `codex`                                                                                                             |
| `--lifecycle <lifecycle>` | choices | derived          | Optional override (`turn-interruptible`, `turn-idle`, `post-compact`); normally derived from the firing event                              |
| `--format <format>`       | choices | hook wire JSON   | Claude `text` emits rendered context for inspection; Codex always emits the measured hook JSON envelope                                    |
| `--socket <path>`         | string  | from `.local.md` | Override daemon socket path                                                                                                                |
| `--debug`                 | boolean | `false`          | Write a step-by-step diagnosis to **stderr** (issue #334); **stdout is byte-identical to a non-`--debug` run in every mode** — see §12.2.1 |

**Designed to run as a Claude Code or Codex lifecycle hook.** Reads the hook payload as **JSON on stdin**
(Claude Code delivers hook input via stdin, **not** env vars — there is no `CLAUDE_CODE_SESSION_ID`
env var). It uses `session_id`, `hook_event_name`, and `cwd` from the payload, claims pending
deliveries for that session, and emits them as **advisory, non-blocking `additionalContext`** at the
turn boundary. The lifecycle is derived from `hook_event_name`; the same command line works on every
event.

Emission requires an enabled project, an explicit per-workspace `socket:` in
`.claude/agentmonitors.local.md` (or `--socket`), a reachable daemon, and a tracked AgentMon session
whose `hostSessionId` matches the hook payload's `session_id`. Empty output means nothing is pending
or the workspace/session is not configured.

**Behavior:**

1. Read stdin as a JSON hook payload (TTY/empty/unparseable → `{}`; Codex also bounds incomplete input). If `session_id` is absent → exit 0, print nothing on stdout; ALSO write a one-line malformed-payload diagnostic to **stderr** (see §12.2.1).
2. Derive the lifecycle from `hook_event_name` (unless `--lifecycle` is passed). Claude treats `PreToolUse` and `Stop` as unmapped and warns on stderr. Codex silently returns on any event outside its four measured context events, even with an override.
3. Read `.claude/agentmonitors.local.md` from `CLAUDE_PROJECT_DIR` for Claude only, then payload `cwd`, then process cwd. If `!enabled` → exit 0, print nothing. If enabled but there is no explicit socket → exit 0 and warn on stderr.
4. Check daemon availability. If unreachable → exit 0, print nothing.
5. List sessions, find the one matching `session_id` and the selected adapter. If not found → exit 0, print nothing on
   stdout; ALSO write `hook deliver: no session registered for host session id "<id>"` to
   **stderr**, unconditionally — not gated behind `--debug` (issue #329; see §12.2.1).
6. Reserve a delivery through daemon IPC; if none is available, exit 0 without output.
7. Render the reserved claim, preserving coverage of the reserved events. A `normal`/`low` claim with `events: []` and a populated `message` renders a reminder line (see Note below).
8. Write the selected host output and then commit the reservation. A write failure releases it instead; a lost or expired lease follows 006 §4.5.1.

**ALWAYS exits 0.** Any internal error is swallowed to avoid interrupting the user's session. A hook
that exits non-zero can block tool calls.

**Claude default output and `--format json` (when there is something pending):** compact Claude Code hook
wire JSON. The example below is pretty-printed for readability; the command emits the compact
`JSON.stringify(output)` form on stdout.

```json
{
  "continue": true,
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "additionalContext": "AgentMon: monitored changes are pending — consider handling them before continuing.\nWhen handled, acknowledge: agentmonitors events ack --session <id> --socket <path> --event-ids <ids>\n\n### watch-src (high)\n..."
  }
}
```

**Claude wire output (reminder only — a pending `normal`/`low` change, no body injection):**

```json
{
  "continue": true,
  "hookSpecificOutput": {
    "hookEventName": "UserPromptSubmit",
    "additionalContext": "AgentMon: Monitored changes are pending. Run `agentmonitors events list --session <id> --socket <path> --unread` to see them, then acknowledge only the ones you handled, using their comma-separated ids from that list: `agentmonitors events ack --session <id> --socket <path> --event-ids <ids>`."
  }
}
```

The `AgentMon: ` prefix is added by **this transport**, not by the runtime: the claim's own
`message` is the unattributed semantic body ([002 §9.2](./002-runtime-delivery.md#92-normal-urgency)),
and the channel transport renders that same body with no prefix at all
([006 §5](./006-agent-integration.md)).

**No output** when nothing is pending (empty stdout + exit 0).

**Text output (`--format text`):** prints only the rendered
`hookSpecificOutput.additionalContext` string, with no JSON wrapper. This format is for manual
inspection; hook configurations should use the default/json wire output.

#### §12.2.1 `--debug` diagnosis (issue #334) and the always-on stderr diagnostics (issues #329, #420)

Empty stdout + exit 0 is the command's contract both when nothing is pending **and** when the stdin
payload is misconfigured (unknown session, workspace not enabled, urgency held) — indistinguishable
failure modes for the command most often run by an invisible hook system, and undiagnosable without
a flag (blind DX study S3 F3). `--debug` writes a parallel, step-by-step diagnosis to **stderr only**;
**stdout's contract does not change in any mode** — a hook wired without `--debug` behaves exactly as
before, and running the identical payload with and without `--debug` produces byte-identical stdout.
The hook normalizes the workspace path before lookup. Debug lines are written after the delivery
attempt, and no debug daemon request runs before stdout is written. The read-only diagnosis uses
the workspace and global events at the time of the query, after any delivery commit. It requires
daemon confirmation of scope (002 §10.7). Claim and cap details use workspace and global events from
the existing reservation and settled-event recheck. A delivery reply with unknown event scope
contributes no claim or cap count. Eventless reminders carry no event scope, so debug reports their
stdout outcome without a claim summary.

**Four branches also write to stderr WITHOUT `--debug`.** Every other quiet-return branch resolves
itself (the ~15s high-urgency claim-settle window) or is a genuinely idle, non-actionable state.
These four cannot: they can never resolve on their own, and their silent empty output is
indistinguishable from "nothing pending." Claude writes exactly one line to stderr in each case;
Codex attempts diagnostics on the applicable branches but may drop them on exit. **Stdout and the
exit code are unaffected**:

- **Malformed / non-hook payload** (step 1 — no `session_id`; issue #420 P1):

  ```text
  hook deliver: no session_id in the stdin payload — expected a Claude Code hook JSON payload on stdin; nothing delivered.
  ```

  Codex names a `Codex` hook payload instead of a `Claude Code` payload.

- **Unmapped lifecycle** (step 2 — `hook_event_name` maps to no delivery lifecycle; issue #420 P1):

  ```text
  hook deliver: hook_event_name "<name>" does not map to a delivery lifecycle (only UserPromptSubmit, PostToolUse, and SessionStart do); nothing delivered.
  ```

- **No per-workspace socket configured** (step 3 — the workspace is enabled, but neither `--socket`
  nor a `socket:` entry in `.claude/agentmonitors.local.md` names one, and falling back to a shared
  default socket would cross workspace isolation; issue #389 P2). This is NOT manual-only (issue #389
  review finding 6, correcting an earlier claim here) — `session start`'s own SessionStart-hook lazy
  boot can time out mid-session, leaving the workspace enabled with no socket persisted, which is the
  SAME shape as a workspace that has never had a session start at all. `.local.md`'s
  `lastBootFailureAt` marker (written by `session start`'s boot-timeout guard, cleared on the next
  successful boot) tells the two apart, and each gets its own message:
  - Never configured (no `lastBootFailureAt`):

    ```text
    hook deliver: no per-workspace socket configured (neither --socket nor a `socket:` entry in .claude/agentmonitors.local.md) — refusing to fall back to a shared default socket; nothing delivered. Start a daemon for this workspace with `agentmonitors daemon run --detach`, or pass --socket.
    ```

  - This session's own lazy boot failed (`lastBootFailureAt` present):

    ```text
    hook deliver: no per-workspace socket configured — the last automatic daemon boot for this workspace (via the SessionStart hook) failed to come up in time; nothing delivered. It will retry automatically the next time a session starts here — run `agentmonitors daemon run --detach` yourself only if you need it available before then.
    ```

  A workspace that is **not enabled** stays silent on both streams — that is an opt-out, not a
  misconfiguration, and warning there would fire on every hook in every unmonitored repo.

- **Unresolvable `session_id`** (step 5; issue #329):

  ```text
  hook deliver: no session registered for host session id "<id>"
  ```

The plugin only wires `hook deliver` into `UserPromptSubmit` with a well-formed payload, so the
malformed-payload, unmapped-lifecycle, and unresolvable-`session_id` branches only ever fire on the
manual/no-docs path these diagnostics exist to unblock — the no-socket branch above is the one
exception, reachable from the automated path too (see above).
Untrusted stdin values in these lines (`<name>`, `<id>`) are JSON-string-escaped — including DEL,
the C1 controls (U+0080–U+009F), and the U+2028/U+2029 line/paragraph separators, which
`JSON.stringify` alone leaves raw — so no control or line-breaking code point can reach the terminal
raw, and truncated at 128 characters — at a code-point boundary, never splitting a surrogate pair —
with a trailing `…`.
Every other quiet-return branch stays silent by default; use `--debug` for those.

Each `--debug` line is prefixed `agentmonitors hook deliver --debug:` for easy filtering (a
distinct, unprefixed line format from the always-on warning above). The diagnosis reports, in order:

1. The parsed stdin payload's `session_id` / `hook_event_name` / `cwd` (or `(none)` when absent).
2. Why resolution stopped, if it did — no `session_id`; an unmapped `hook_event_name` (§12.2 step 2);
   a disabled/misconfigured workspace (§12.2 step 3, the "cwd mismatch" symptom); no socket configured;
   an unreachable daemon; or no tracked session matching `session_id` (a workspace/session mismatch;
   this is the same branch that already warned on stderr unconditionally above — `--debug` adds the
   known-session count for extra context).
3. On successful resolution: the resolved AgentMon session id, workspace, and status.
4. **Unread (unacknowledged) event counts by urgency**, including claimed-but-unacknowledged events,
   from the scoped read after the delivery attempt.
5. **Per-band hold reasons** for anything not yet deliverable, naming the mechanism:
   - `settle-window` — pending high-urgency events exist but none has aged past the 15s claim-time
     settle window yet (002 §9.1).
   - `already-claimed` / `coalesced-until-ack` — the coalesced normal/low reminder (002 §9.2/§9.3) is
     suppressed because some or all of the band's unread events are already claimed. This is the SAME
     vocabulary `monitor explain`'s reminder-suppression diagnosis uses (002 §10.7, issue #333), so the
     two surfaces agree on what to call it.
   - `deferred-by-cap` — the post-reservation recheck found settled high-urgency work beyond the
     reservation, the same condition that adds the pending-work marker to output. When stdout was
     written, this diagnostic is recorded once the commit attempt finishes, whether the commit
     succeeds, lapses, fails or times out, so it appears before items 4 and 5. Counts
     separately report workspace and global settled events pending beyond the reservation and events
     reserved for delivery, never the earlier sizing preview or an assumed cause of deferral.
     If the remainder has no events with known in-scope workspace, the diagnostic reports that work
     was deferred without counts. Pending work remains eligible for delivery.
6. The reservation mode, urgency and count when the reservation includes workspace or global
   events, or a null claim when nothing was reserved.
7. Whether anything was emitted to stdout, and in which format.

Every untrusted stdin field interpolated into a `--debug` line — `session_id`, `hook_event_name`, and
`cwd` (including the workspace path derived from `cwd`) — gets the identical control-safe rendering as
the always-on warnings above (issue #365): JSON-string-escaped, including DEL, the C1 controls
(U+0080–U+009F), and the U+2028/U+2029 line/paragraph separators, and truncated at 128 characters at a
code-point boundary with a trailing `…`. `--debug` is opt-in, but a hostile payload must not reach the
operator's terminal/logs raw merely because the operator chose to diagnose it.

Any internal error is still swallowed on stdout (the always-exit-0 contract, unchanged); in `--debug`
mode it is additionally named on stderr rather than silently disappearing.

**Lifecycle → urgency surfacing:**

| Lifecycle            | Derived from hook events          | Surfaced payload                                                                |
| -------------------- | --------------------------------- | ------------------------------------------------------------------------------- |
| `turn-interruptible` | `UserPromptSubmit`, `PostToolUse` | settled high-urgency event bodies; normal-urgency changes as reminder text only |
| `turn-idle`          | override only                     | low-urgency changes as reminder text only                                       |
| `post-compact`       | `SessionStart`                    | unread monitor events and eligible posts as a recap                             |

Note: for a derived `turn-interruptible` lifecycle, `normal` urgency produces `events: []` (reminder
only — no body injection); `low` does likewise at `turn-idle`. "Reminder only" is **not** silence:
the command emits a hook JSON object whose `additionalContext` is this transport's attribution
prefix followed by the claim's advisory `message` (the same unattributed line `hook claim --format text`
surfaces — see [002 §9.2](./002-runtime-delivery.md#92-normal-urgency) for its normative wording), so
a default (`normal`-urgency) monitor produces a visible mid-turn reminder that names the exact
commands to run, including the acknowledge step. Body text is surfaced only
for **high-urgency settled events** and **`post-compact`** (`SessionStart`) recap. The claimed rows
are not acknowledged, so the event stays unread and re-discoverable via `events list --unread`.
Over-cap context is truncated at a code-point boundary with an explicit `[truncated …]` marker; the
truncated-away events stay unread (claiming ≠ acking) and are likewise re-discoverable.

**Transcript location (issue #535).** When the hook payload carries `transcript_path`, `hook deliver` (when monitoring is enabled) records
that path, and only the path, as the evidence source the channel confirms its pushes against
([006 §4.5.2](./006-agent-integration.md)). The record is
`<dataRoot>/agentmonitors/host-evidence/claude-transcript-<sanitized host session id>.json`. A path
that is not absolute or does not name `<session_id>.jsonl` is ignored, and recording never fails
the command. Transcript content is never read here.

See [006 §5](./006-agent-integration.md) for the full transport spec and hook registration examples.

---

## §13 `channel` — Claude Code channel server

**Source:** `apps/cli/src/commands/channel.ts`
**Status:** Two-way (push + `agentmon_ack` tool) implemented. Plugin packaging is the remaining
target work; see [006 §4](./006-agent-integration.md).

### `channel serve`

Runs AgentMon as a Claude Code **channel**: an MCP server (stdio) that pushes pending
turn-interruptible deliveries (settled high-urgency events, and coalesced normal reminders) into the
session as `<channel source="agentmonitors" …>` events. Intended to be spawned by Claude Code via a
channel plugin, not run by hand.

**Usage:** `agentmonitors channel serve [--socket <path>] [--poll-ms <ms>] [--host-session-id <id>] [--host-server-name <name>] [--workspace <path>]`

- `--socket` — daemon Unix socket path. `channel serve` is spawned **automatically** by the
  plugin's `.mcp.json` (without a socket flag), so its precedence is _not_ the same as
  `resolveManualDaemonSocketPath` (issue #335), which the manually-typed `session`/`events`/`hook`/
  `daemon` commands use. Instead: an explicit `--socket` wins outright; otherwise an **enabled**
  `--workspace` (see below) uses its persisted-or-derived per-workspace socket — the same socket
  `session start` lazy-boots (issue #358) — **before** `$AGENTMONITORS_SOCKET`; only a not-enabled
  workspace falls back to `$AGENTMONITORS_SOCKET`, then the standard global-default path. This
  order is deliberately env-var-last for `channel serve`: because it has no interactive moment
  where a user deliberately sets `AGENTMONITORS_SOCKET`, a value left over from a different
  workspace must never win over the current, enabled workspace's own socket — doing so would
  either cross-connect the channel to another workspace's daemon (a session-isolation break) or
  land on a dead socket (reproducing issue #358's original symptom). This mirrors the isolation
  guarantee `hook deliver` already enforces (§12) by refusing to fall back past an enabled
  workspace's socket at all.
- `--poll-ms` — delivery poll interval in milliseconds (default: `3000` when omitted). The value
  must be a whole number written as plain decimal digits, from `100` to `2147483647` inclusive. The
  floor bounds an accidental storm: each poll is a daemon round trip plus a heartbeat write, so a
  mistyped tiny value cannot drive more than ten polls a second. The ceiling is the largest delay
  Node's timers honor. Anything else — negative, `0`, fractional, partly numeric (`1junk`),
  exponent or hex forms, or out of range — is rejected **before** the MCP server starts or the
  daemon is contacted: `channel serve` writes one line,
  `Error: --poll-ms must be a whole number from 100 to 2147483647 (got "<value>").`, to stderr and
  exits `1`. An explicit `0` is an error, never the default.
- `--host-session-id` — host session id (default: `$CLAUDE_CODE_SESSION_ID`).
- `--host-server-name` — exact host-assigned server identity used for transcript confirmation
  (default: `agentmonitors`). The shipped plugin sets `plugin:agentmonitors:agentmonitors`.
- `--workspace` — workspace path (default: `$CLAUDE_PROJECT_DIR`).

**Behavior:** declares the `claude/channel` capability **and `tools`**, and connects over stdio. If a
host session id is available, it resolves the AgentMon session via `session.open` (idempotent) and,
every `--poll-ms`, attempts a `turn-interruptible` delivery; each reserved `DeliveryClaim` is
rendered into a `<channel>` event (006 §4.2). It also exposes the **`agentmon_ack`** tool: the agent
calls it with `event_ids` (or none, to ack all unread except any rows leased by in-flight delivery
reservations — see §11.2's exception) and it routes through `events.ack` for the
bound session (006 §4.3). It reuses the claim path, so claimed-state and cross-transport dedup with
the hook-state surface are automatic.

**Host confirmation (issue #535).** Before reserving a claim or preparing offers, the channel opens
the session transcript. If it cannot open the transcript, it skips the push. Each push has a fresh
`delivery_id` in its meta. The send and the match against the host's channel-origin transcript
entry share a 5-second deadline (006 §4.5.2). An unconfirmed push, including a send that does not
settle by that deadline, releases the monitor reservation to the hook path. Direct-post offers
already prepared stay consumed (§18). The channel stops pushing for the rest of its process with
one stderr note on an unconfirmed push. The heartbeat reports the resulting route (`confirmed` or
`unproven`), which `doctor` (§15) and `verify` (§16) show. A missing/unreachable daemon is handled quietly (the hook-state
path still delivers durably); the server shuts down when stdin closes (MCP disconnect). With no host
session id it stays connected (the ack tool reports an error if called) but does not poll.

**Output:** none on stdout (the stdio channel is the MCP transport). Runtime errors are quiet by
design; the only exception is an invalid `--poll-ms`, which is reported on stderr before startup.

---

## §14 Agent-facing interaction & ephemeral monitors (_target_)

**Status:** **mostly target** — §14 specifies the agent-facing verbs greenlit in Epic #259. As of
Refs #312, **§14.4 `watch` is _current_** (see its own status line); §14.1–§14.3 and §14.5 remain
_target_ and do not ship today. Each **MUST** be moved to _current_, with `verified:` references, when
it ships (the semantic contract is [007](./007-agent-facing-interaction.md); retire the matching
[roadmap.md](./roadmap.md) gap at that time). These commands are **read-only or declaration-only** —
they never claim, acknowledge, advance a cursor, or trigger a fresh source observation
([007 §2.1](./007-agent-facing-interaction.md)). They round-trip the daemon (transport — loopback
HTTP vs the Unix socket — is an implementation detail, [007 §2.3](./007-agent-facing-interaction.md))
and support the standard `--format` shapes (§1). An agent invokes them **in response to a pushed
signal or at its own turn boundary**, never on a timer of its own (PP9).

### §14.1 `snapshot` — fetch the current stored snapshot

```
agentmonitors snapshot <monitorId> [--object <objectKey>] [--session <id>] [--socket <path>] [--format <format>]
```

Returns the latest stored `monitor_snapshots` text for `(workspacePath, monitorId, objectKey)` — the
same text the runtime diffs against — with **no** re-fetch of the underlying resource and **no**
delivery-state change ([007 §3.1](./007-agent-facing-interaction.md), SP5). When the monitor watches
exactly one object, `--object` may be omitted; when it watches several and `--object` is omitted, the
command lists the available object keys rather than guessing.

### §14.2 `diff` — diff one object between two points in time

```
agentmonitors diff <monitorId> --object <objectKey> [--from <point>] [--to <point>] [--session <id>] [--socket <path>] [--format <format>]
```

Computes a textual diff of one observed object between two stored points, each a durable event id or
an ISO-8601 timestamp (resolved to the snapshot at/just-before it). `--from` defaults to the
session's own baseline cursor; `--to` defaults to the latest snapshot — so a bare invocation answers
"what has changed for me since my baseline" ([007 §3.2](./007-agent-facing-interaction.md)). Uses the
runtime's `buildDiff` (strategy-aware — structural for `strategy: json-diff`, line-based otherwise,
issue #437) so agent-visible diffs match delivered diffs. A referenced point whose snapshot has been
pruned is a **clear error**, not an empty diff.

### §14.3 `summary` — lightweight payload orientation

```
agentmonitors summary <monitorId> [--object <objectKey>] [--session <id>] [--socket <path>] [--format <format>]
```

Returns a cheap orientation — monitor id, `objectKey`, urgency, `changeKind`, unread/claimed counts,
event `title`/`summary` — **without** the full snapshot or diff
([007 §3.3](./007-agent-facing-interaction.md)). The cheapest act-on-signal read.

### §14.4 `watch` — declare / list / cancel an ephemeral monitor

**Status:** **current** (Refs #312). Implemented on the same daemon/pipeline as a persistent monitor.
Verified: `apps/cli/src/commands/watch.ts` + `apps/cli/src/daemon-ipc.ts` (`watch.declare|list|cancel`)
→ `AgentMonitorRuntime.declareEphemeralMonitor`/`listEphemeralMonitors`/`cancelEphemeralMonitor`
([007 §4](./007-agent-facing-interaction.md)); the
`describe('ephemeral monitors: watch declare/list/cancel (007 §4 / 005 §14.4)')` suite in
`apps/cli/src/commands/cli.integration.test.ts`.

```
agentmonitors watch <source> --session <id> --scope <spec> [--urgency <u>] [--instruction <text>] [--display-name <name>] [--socket <path>] [--format <format>]
agentmonitors watch list --session <id> [--socket <path>] [--format <format>]
agentmonitors watch cancel <ephemeralId> --session <id> [--socket <path>] [--format <format>]
```

Declares an **ephemeral, session-scoped** monitor on the same daemon/pipeline as a persistent
`MONITOR.md` monitor (AP7, [007 §4](./007-agent-facing-interaction.md)) — "tell me when _X_, and
remind me of _this instruction_ when it does." `<source>` is a registered source name; `--scope` is
the source config as either `key=value,...` (scalar-valued) or a JSON object (for array/nested/typed
scopes, e.g. `--scope '{"globs":["src/**"]}'`). The scope is validated by the **same** shared core
helper (`validateWatchScope` — the `validateScope` schema check plus the BP3
`change-detection.collection` friendly wrapper) as `agentmonitors validate` (§3), so an ephemeral
monitor cannot express a config a persistent one could not, and an invalid scope is rejected with the
identical diagnosis (including the keyed-collection case), except that fields are rooted at `scope.`
(what `--scope` supplies) rather than `watch.`. `--session` is the declaring AgentMon
session id and **MUST** name a **lead** session; an unbindable or non-lead declaration is
**rejected**, never silently made global (its events would never deliver — [007 §4.6](./007-agent-facing-interaction.md)).
The declaration **performs no watching**: it registers intent and returns; the daemon does all
observation/scheduling/notify/persist/project/deliver (PP9/PP10). Its events project into the
**declaring session only**, never a sibling lead session in the same workspace
([007 §4.6](./007-agent-facing-interaction.md)). The monitor is **reaped when its declaring session
ends or goes dormant** ([002 §6.2](./002-runtime-delivery.md)), including when a suspension expires ([002 §6.3](./002-runtime-delivery.md)); it is paused while the session is suspended, and survives a daemon restart while the
session lives ([007 §4.4](./007-agent-facing-interaction.md)); `watch cancel` reaps it immediately and
only the owning session may cancel it. `watch <source>` is the default action, so `agentmonitors watch
schedule --session … --scope …` and `agentmonitors watch declare schedule …` are equivalent. (A
fire-condition `--until` flag — the seed of dependent chains, #124 — is **not** part of this primitive
and remains _target_; see [007 §8](./007-agent-facing-interaction.md).)

### §14.5 `inspect` — observability (received / pending / armed)

```
agentmonitors inspect [--session <id>] [--socket <path>] [--format <format>]
```

Returns, for a session, three **distinct** buckets in one read
([007 §5](./007-agent-facing-interaction.md)): **received** (delivered/acknowledged), **pending**
(unread — fired, waiting), and **armed-but-not-yet-fired** (a condition the daemon has detected but is
holding inside a settle/debounce/throttle/rollup window or a recorded `net`/Interpret suppression).
For each armed entry it reports the **hold reason** and, where deterministic, the **earliest time it
could fire** — so the agent learns "a change is coming and roughly when" **without polling**. A pure
read: `inspect` never claims, acks, or advances a cursor.

---

## §15 `doctor` — Unified workspace health check

Per-monitor delivery counts distinguish `netSuppressed` from unread, claimed, and acknowledged,
using the same classification and current lead-session scope as `monitor explain`. Delivery
bookkeeping commits together (002 §1.1.7).
When an older daemon omits `netSuppressed`, its other counts can include suppressed projections.
With an active lead session, the text rollup reports `delivery-counts=unavailable (older daemon)`
in place of the counts. JSON gives each of the four `monitors[].delivery` fields the value `null`.

**Source:** `apps/cli/src/commands/doctor.ts`
**Status:** Fully implemented (daemon-served report when reachable, in-process durable-state
fallback otherwise — issue #373).

### Purpose

Answers "is my monitoring working, and if not, where is it broken?" from one command, replacing the
ad-hoc stitching of `daemon status`, `monitor explain`, `events list`, and `session list` that the
[setup-monitors skill](../../agent-plugins/agentmonitors/skills/setup-monitors/SKILL.md) formalizes.
It runs a named sequence of checks for the current workspace and prints a per-monitor rollup.

As of issue #425 it also answers a second question the checks above cannot: **"what is the listening
method for this workspace, and is it healthy right now?"** — see "Delivery transports" below.

**`doctor` diagnoses only — it never mutates state.** There is no `--fix` (a later issue may add
remediation). It does **not** check host-plugin installation (whether the Claude Code plugin is
installed is the host's side). It never folds in or changes `monitor explain`.

### Usage

```
agentmonitors doctor [--dir <path>] [--workspace <path>] [--socket <path>] [--format <text|json>] [--json]
```

| Flag                 | Default                        | Description                                                                                         |
| -------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| `--dir <path>`       | `<workspace>/.claude/monitors` | Directory containing monitor definitions                                                            |
| `--workspace <path>` | current working dir            | Workspace to diagnose (session projection + event scoping); resolved to an absolute path            |
| `--socket <path>`    | resolved default               | Unix domain socket path for the `doctor.report` RPC (also doubles as the daemon-reachability check) |
| `--format <format>`  | `text`                         | Output format: `text`, `json`                                                                       |
| `--json`             | off                            | Select JSON output                                                                                  |

### Environment

Text output includes an Environment section, and JSON includes an `environment` object, including
when a report fails. `binary` identifies the invoked script, the loaded entry's real path, the launcher and the
first executable file found on `PATH`, following symlinks and skipping directories. `dataRoot`
has `path` and `source` (`env` for `XDG_DATA_HOME`,
`default` for the home-based default). The root resolver records that source. Workspace `local.md`
does not set the root: it can pin `socket` and `db` independently, exposed in `localPins` alongside
the paths selected by the current invocation in `selectedPaths`. With a live report, the database
actually read is `environment.daemon.db`, captured at daemon startup. Offline reports read
`selectedPaths.db` when something exists at that path and no `database-path-unusable` finding
applies. Otherwise there is no persisted state doctor can read,
and doctor builds the report from an empty in-memory store rather than creating the database or its
directory (issue #799). The `environment.daemon` object also records the serving process's binary and
data root when known. The daemon captures these as real absolute paths at startup. A relative data
root is resolved in the serving process's working directory. Doctor compares these identities
directly with its own startup paths. `versions` contains `cli`, `daemon` and `channel`. The channel version comes
from its transport heartbeat. Serving-process fields are optional in the report reply. Missing fields
are shown as `unknown` in text and `null` in JSON.

For example, after changing a workspace pin from `old.db` to `new.db` while its daemon is running,
`selectedPaths.db` shows `new.db`, `environment.daemon.db` shows `old.db`, and
`daemon-db-mismatch` directs the operator to check the configuration and restart the daemon.

`findings` is an array of `{ code, detail, remediation }` diagnostics. `binary-wrapper` identifies a
different Node entry point on `PATH` or a shell launcher whose literal configuration points to a
different CLI or overrides relevant environment variables. Doctor inspects launchers without
executing them. Forwarding to the same installation with the same environment produces no warning.
Neither does the published `agentmonitors` launcher (`bin/agentmonitors.cjs` of the package named
`agentmonitors`) when the `@agentmonitors/cli` Node resolves from it is the running CLI; when it
resolves to another installation, the warning names that entry too (issue #841). The same applies to
a shell launcher that `exec`s the published launcher.
A launcher whose behavior depends on shell expansion or control flow can remain unverified.

`data-root-temporary` and `database-temporary` independently flag the root and selected database
under a known temporary directory. Containment follows symlinks through the deepest existing
ancestor, including on first use. The database check applies to on-disk paths.
`database-path-unusable` names what prevents opening or creating the selected database: the
database path itself being a symbolic link to a missing target, or, when nothing exists there, a
directory component that is a symbolic link to a missing target (which `mkdir -p` reports as a bare
`ENOENT`), a file where a directory is needed, or an unwritable directory where the next component
would be created. Doctor inspects these paths without creating them (issue #799).
`local-path-mismatch` flags a pinned socket or database outside the root and allows the workspace's
derived short-socket fallback. `daemon-binary-mismatch`, `daemon-root-mismatch` and
`daemon-db-mismatch` compare known serving-process evidence with the current invocation. These
three and `database-path-unusable` each produce a failed check of the same name and exit 1. Other findings, including
`daemon-version-mismatch`, are advisory.

### Transport and data source

Doctor compares each relevant hook and channel heartbeat's `cliRealPath` with the loaded CLI entry.
Each writer captures the real path at startup and retains it across heartbeat refreshes. Older
records without `cliRealPath` remain readable and use their symlink-resolved `cliPath`. A different
installation produces `cli-path-mismatch` with a repair in text and JSON, even when versions agree.
Doctor excludes that route from delivery coverage. A known difference in the transport's data root
also excludes the route and is reported as `environment-mismatch`. Each mismatch fails the affected
transport check, including when there is no active lead. Another working route can keep
`deliverable` true, and without an active lead the delivery verdict can remain idle.

For active Codex leads, text output reports each session's current delivery route and its reason.
It also states that idle delivery goes through hooks and `wake-on-delivery` has no effect on
Codex 0.172.0. JSON output includes `codexDelivery` entries with `hostSessionId`, `route`, `degraded`, `pushScope` (`active-turn-only`),
optional `reason` and `remediation`, `idleDelivery` (`hooks`), and
`wakeOnDelivery` (`no effect on Codex 0.172.0`). A missing live verification does not prove a hook route.
Each entry also includes `hostMode` with `mode` (`shared-daemon`, `embedded`, or `unknown`) and optional `cause` and `fix`; it does not itself establish a delivery route.
See [006 §11.8](./006-agent-integration.md#118-codex-app-server-transport-target).

`doctor` prefers the **live daemon's own connection** when one is reachable: it calls `doctor.report`
over the daemon socket (the same transport `monitor explain`/`monitor history` use). An
**in-process** read of the persisted SQLite store is available when the initial request cannot be
sent. If the initial request is sent and no reply arrives, doctor reports the connection error and
exits 1. The initial and refreshed live reports and
every live delivery diagnosis must confirm the requested workspace. An unsupported method or missing
or different confirmation causes exit 1 with a message to restart the daemon.
A separate reader connection opened
fresh against the same on-disk SQLite file as a live writer's connection can observe that writer's
commits with a lag — WAL visibility across processes is not the same immediacy guarantee as reads on
the writer's own connection — so an in-process-always read could freeze the per-monitor rollup
(`last-observed`, `last-event`, delivery counts) at a stale snapshot even while `events list`/`monitor
history`, served straight from the live daemon, already showed the current state. Routing through the
daemon when one is reachable means `doctor`'s rollup is read from the exact same connection that
materialized the data, eliminating that cross-connection lag; the in-process fallback remains correct
for the case there genuinely is no live daemon to ask (its own report is then read from the last
committed state, same as before). The database and socket are resolved for the workspace the same way
the daemon resolves them: `AGENTMONITORS_DB` / `AGENTMONITORS_SOCKET` win, then an enabled workspace's
persisted `.claude/agentmonitors.local.md` `db:` / `socket:` (or the derived per-workspace paths), then
the global defaults. `daemon run`/`daemon once` apply the same resolution rules when binding; a
different environment or stale workspace pin can nevertheless select different paths. The
`daemon-reachable` check uses `doctor.report` rather than a separate ping, but a later diagnosis connection failure
or a failed refresh connection revokes the earlier reachability result.

### Checks

`doctor` runs this ordered sequence, printing one line per check with a `pass` (`✓`), `fail` (`✗`),
`skip` (`○`), `idle` (`◇`) or `warn` (`!`) status and, where there is a next step, a remediation:

| Check                | Passes when                                                                                           | Remediation on failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project-enabled`    | `.claude/agentmonitors.local.md` has `enabled: true`                                                  | Run `agentmonitors init --enable-only`, or create `.claude/agentmonitors.local.md` with `enabled: true` yourself — the **same** enable step the `SessionStart` monitors-found-but-disabled advisory names (006 §5.6, §2), so all three surfaces agree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `monitors-directory` | the monitors directory exists                                                                         | Create the directory and scaffold a monitor with `agentmonitors init`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `monitors-valid`     | every discovered monitor validates (no scope/parse/dup errors); `detail` also lists unknown keys (§3) | Run `agentmonitors validate <dir>` and fix the reported errors (`skip` when there are no monitors)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `daemon-reachable`   | the daemon answered the report and subsequent required requests                                       | Start it with `agentmonitors daemon run`, or let a Claude Code session start it automatically — `idle` when it doesn't and no lead session is registered (nothing is actually broken); **`fail`** when it doesn't but a lead session IS registered (issue #382 — an agent session is open with no daemon serving it, almost certainly a mid-session crash), see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `lead-session`       | a lead session is registered for this workspace                                                       | Open a Claude Code session (the `SessionStart` hook runs `agentmonitors session start`, which lazy-boots the daemon and registers a lead session automatically); to do it by hand with no plugin, pipe a hook payload to that same command — `echo '{"session_id":"manual-cli-session","cwd":"<path>"}' \| agentmonitors session start`. It recommends `session start`, **not** `session open`, because `session open`'s `--host-session-id` is a required option with no meaningful value for a manual CLI user — a copy-pasted `session open` fails with `error: required option '--host-session-id' not specified` (issue #387). The failure `detail` and remediation both **name the exact workspace path searched** (issue #335), so a future db/socket-derivation mismatch is self-diagnosing: compare it directly against `agentmonitors session list`'s workspace column; `idle` (not `fail`) when no lead session is registered, see below |
| `transport:<name>`   | the transport (`hook` / `channel`) is within its heartbeat lease and bound to this workspace's daemon | Reported per problem code (006 §12). A known installation or data root mismatch always fails. Other route defects are evaluated for active leads. A transport that has never reported in is usually `idle` with an active lead and `skip` otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `delivery-verdict`   | every active lead has a usable route and delivery is not currently blocked                            | Names the blocker and affected host. Suppression remediation names exact claimed event IDs and the resolved socket, never an ack-all command. The verdict is `idle` under the conditions below. An active Codex lead with no usable route fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `monitor:<id>`       | the monitor is valid and has been observed at least once                                              | Start the daemon (or wait for the next tick), then check `agentmonitors monitor history <id>`; `monitor test` dry-runs it (`skip` for an invalid monitor — see `monitors-valid`). With no daemon running and no active lead session, a never-observed monitor is `idle` (`pending first observation`), not `fail` (issue #841)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `channel-workspace`  | no live channel server is bound to a workspace that cannot feed it; the check is absent when so       | Relaunch the session from the workspace that holds the monitors, or enable monitoring and add a monitor in the bound one (issue #824, see below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

`channel-workspace` (issue #824) evaluates the workspace named by every live channel heartbeat, not
only the one `doctor` diagnoses. A bound workspace is flagged when it has no enabled project, or no
monitor definitions. For the diagnosed workspace the definitions are those of the report (so `--dir`
applies), and a session with an active ephemeral monitor (007 §4) counts as having one; when the
daemon cannot answer, those declarations are read from the persisted store. For any other workspace
the definitions are those under its `.claude/monitors`. The check names the bound workspace, and says
when it is the home directory. It is **`fail`** when the channel is bound to the diagnosed workspace
and monitoring is not enabled there, or when it belongs to one of that workspace's active Claude lead
sessions but is bound elsewhere. Otherwise it is `warn` with a `Warning:` detail and exit 0: either
the diagnosed workspace is enabled and has no monitors yet, or the server may belong to an unrelated
project. Every flagged channel is reported, whatever the status. A heartbeat whose lease has lapsed
or whose writer process is gone is ignored. The check follows the transport and delivery checks and
does not change `deliverable` or the transport rows.

When no AgentMon hooks are installed and no active Codex lead or installed hook requires them, the
check is `warn` if the workspace shows Codex use (a `.codex/` directory, or a Codex session recorded
for this workspace) and `skip` otherwise. Both name `agentmonitors init --host codex`.

**Projects that are not enabled.** While `project-enabled` fails, `session start` registers nothing,
so no hint promises that a daemon starts automatically, and the daemon, session, pending-monitor and
delivery remediations say to enable monitoring first.

**Errored runs.** When the newest observation run errored after the last completed observation,
`last-observed` (and the source-health hint) use that run's time. The `errored` history rows that
report lost or retained work (§6, "Which history rows each stage reads") are not runs and do not
move it.

After the monitor checks, `codex-workspace-hooks` checks installation and trust for the hook source. A failed `codex-workspace-hooks` check yields a non-zero exit even when a delivery route is usable. Transport and delivery checks follow it.

The check identifies legacy PATH-based commands and, for entries identified as AgentMon's, a
missing or non-executable Node, a missing CLI entry, backslashes, and unsupported versions. It
does not count similarly shaped unmarked user commands. It checks the marked entry's package
identity; it applies the version floor only when the entry's real path differs from the CLI running
doctor. The running CLI itself proves support, including in an unreleased development build. It directs the
user to run `agentmonitors init --host codex` from the desired installation. A supported CLI entry
different from the one running doctor is reported as information; hook trust is still checked.
Invalid JSON in the selected hooks file or linked-worktree local hooks file is reported with the
error category, location when available, and a path-specific instruction to fix the JSON and rerun
doctor; it does not reproduce source excerpts. It is `fail` when
Codex setup is required by the same evidence used for a missing hook, and otherwise `skip` with
the fix in its detail. Valid JSON continues through schema validation.

Each `monitor:<id>` line embeds the per-monitor rollup (below).

A valid monitor with no observation history and no other finding is `idle` when no daemon is
running and no lead session is active: the detail starts `pending first observation (no daemon is running)` and the remediation
says nothing is wrong yet and how to get the first observation. A pending monitor
with zero-match globs or a shell-syntax argv is `warn` instead, with its detail prefixed by that
`Warning:` note. A running daemon that serves another workspace counts as none here, and the detail
says so. With this workspace's daemon running it is `fail`
(`never observed`), and likewise with an active lead session and no daemon. A pending monitor alone never makes `doctor` exit 1.

**Verdict and legend (text output, issue #841).** The report ends with three lines: a legend
explaining `✓` passed, `✗` failed, `◇` idle or pending, `○` skipped and `!` warning or delivery problem; the
`Summary:` counts; and one `Verdict:` line, which is the last line. `Verdict: ✗ Problems found: …`
names the failed checks and agrees with exit 1. Otherwise it starts `Verdict: ✓` and says, in this
order of precedence: nothing is being monitored because no daemon is running, or because the running one serves another workspace; nothing is being
delivered because no agent session is open; delivery is not active yet; or `Healthy: no checks
failed.` It adds `Review the warnings above.` only when a check has `warn` status; an environment
finding or a delivery problem line does not add it. JSON output has no verdict line.

Both forms of the line name, with a reason each, every valid monitor that may never fire (issue
#906): its `file-fingerprint` globs match no files, its `incoming-changes` paths draw a paths warning, its `command-poll` argv looks like shell syntax
(the same check as `validate`), or its source reports a problem with its latest run (such as a
failing command).

`daemon-reachable` names the workspace the answering daemon serves. When that is another
workspace, the daemon does not watch this one: the check says so and is `idle` with no active lead
session, `fail` with one (issue #903).

With an active lead, a later diagnosis connection failure makes `daemon-reachable` fail. With no
active lead, the delivery verdict is `idle` unless registry inspection or the final recipient
snapshot failed. In a Claude-only workspace with no transport record (only Claude leads are active,
monitoring is enabled, no readable transport record exists for the workspace, and there is no
blocking pipeline problem), the verdict stays `idle`.
The `heartbeat-newer-schema` advisory can be present without causing a nonzero exit.

**Errored observation.** A valid monitor whose latest source call errored is a `fail` check
showing that error, for any source. It reads the same history rows as `monitor explain`'s
Observation stage (§6). The `monitors-directory` count includes monitor files that fail to parse.

**Source health.** A valid monitor whose source reports a problem with its latest observation
([003 §2.9](./003-source-plugins.md#29-execution-reports-and-source-health-current)) never shows a
pass. A `failure` (a command that could not run) is a `fail` check. A `warning` (a command that
exited nonzero outside `exit-code` and still gave a result) is a `warn` check, glyph `!`, which does
not affect the exit code; `summary.warned`
counts these and is omitted when zero. Retry and dropped-observation failures take precedence.
The remediation names the `monitor test <path>` command and when the judged run happened: the
verdict comes from the last run's state, so after an edit it can be out of date until the next run.
Ephemeral monitors get no source health yet, so a failing ephemeral `command-poll` monitor does not
show here.

**Exit-code contract (issue #373, refined by #382).** `doctor` exits **0** when every check is `pass`,
`skip`, `idle`, or `warn`, and **non-zero** when any check is `fail`. `idle` is distinct from `fail`: it names
a check that legitimately does not apply right now, not a genuine problem, so an idle-only report
never forces a non-zero exit. `lead-session` is `idle` (never `fail`) whenever no agent session is
currently open for the workspace (e.g. right after the `setup-monitors` skill's manual-test recipe
tears down its throwaway daemon and session, §"Verify It Fires"); its `detail` text names this
explicitly — "expected when no agent session is currently open" — and its remediation is still shown,
since opening a session is still a useful next step for a user who wants one.

A `monitor:<id>` that would otherwise pass is `warn` with a `Warning:` detail when it is a
`file-fingerprint` monitor whose globs currently match no files (issue #837, the same check as
`validate`, resolved against the diagnosed workspace), an `incoming-changes` monitor with a paths
warning ([§3](#3-validate--validate-monitor-files), issue #909), or a `command-poll` monitor whose
argv looks like shell syntax. When such a monitor's line reports something else (a retry, a lost
observation, a source problem, `never observed`), the `Warning:` note still leads its detail and the
status is that finding's.

Advisory warnings have status `warn` and a `detail` that starts with `Warning:`. They name something
that may need attention but does not prove the diagnosed workspace's setup broken, so they never
force a non-zero exit: `suspended-session-activity` (a suspended session that has since been active),
and the warning forms of `channel-workspace`.

Any known serving daemon binary, database, or data root mismatch makes `doctor` exit **1** with
`ok: false` in JSON. A relevant hook or channel heartbeat with `cli-path-mismatch` or a known data
root mismatch also produces that result. These rules apply when the delivery verdict is idle and
when another route covers delivery.

`daemon-reachable` is more nuanced (issue #382 item 2): a down daemon is `idle` **only when no lead
session is registered for the workspace** — the same "nothing is actually open yet" state as above.
When a lead session IS registered but the daemon is unreachable, that combination means an agent
session is actively open with no daemon behind it — almost always a mid-session crash or a daemon
someone killed — so `daemon-reachable` is `fail` (non-zero exit) instead, and its `detail` names the
registered lead session rather than using the "expected when no agent session is currently open"
wording (which would be actively misleading in that case). Where the underlying connection error is
available, `detail` distinguishes a timeout from an absent or refused socket. Only the exit-code weight and status glyph
changed for the idle case (prior to issue #373, both checks were unconditionally classified `fail` and
forced a non-zero exit even when nothing was actually broken — issue #331 had fixed the wording but
not the exit code). A down daemon does not stop the rest of the diagnosis either way — the per-monitor
rollup is still produced (from the in-process fallback) and the line explicitly says the daemon is
down. Text and JSON summaries report a fourth `idle` count alongside `passed`/`failed`/`skipped`.

### Delivery transports (issue #425)

Both delivery transports (006 §3 hook-state, §4 channel, §5 `hook deliver`) can **silently diverge**
from the workspace they are supposed to serve, and the failure is always the same symptom — nothing
arrives — with completely different causes and fixes. `doctor` therefore prints a **Delivery
transports** section above the checks, built from the transport heartbeats each transport writes
(006 §12), and reports each cause **distinctly**; a generic "unhealthy" is explicitly not acceptable:

For a stale hook heartbeat matched to a Codex lead, the refresh advice names the Codex hook and
`agentmonitors hook deliver --host codex`.

For every active Codex lead, text and `codexDelivery` JSON report `route` as `app-server push`,
`hook fallback`, `nothing delivering`, or `unverified`, with `degraded`, a reason and remediation when push is
unavailable. A matching fresh hook heartbeat is required for fallback. A fallback remains deliverable;
it is degraded when push is down, while an idle verified thread using its hook is not degraded. Every active Claude and Codex lead needs a usable route for the delivery verdict to
pass. `deliveryWillReachThisSession` may also be `codex` or `mixed`. The existing exit contract applies.
Push is active-turn-only: a verified idle thread needs a fresh hook to have a usable route.
When workspace monitoring is disabled, hook invocations stop before contacting the daemon, so a
fresh earlier hook heartbeat does not establish a usable route. Independently verified push and
channel routes remain eligible; the project-enabled check still reports the disabled workspace.
Doctor also resolves the standard hook command's socket from current workspace state, independently
of its own daemon socket. A missing hook socket or one resolving to a different daemon disqualifies
the earlier heartbeat and identifies the socket and repair. Doctor cannot verify a separately supplied
hook `--socket` override from workspace state; when the standard hook's socket is missing, its route
explanation says so and identifies that override as unverified. Equivalent lexical socket paths such
as paths containing `./` are treated as the same binding, as for heartbeat matching.
An `unverified` per-lead route means the registry could not be inspected and no push was confirmed,
the diagnosis for that lead was not obtained, or the final recipient snapshot could not be obtained
while the daemon remained reachable. If a diagnosis connection fails, doctor still attempts the final
report: success removes any closed lead's failed diagnosis, while failure leaves recipients unverified.
Doctor refreshes its Codex push snapshot after delivery diagnoses and reports a failed registry
inspection separately from an empty registry, including its path, mode when known, and repair action.
When inspection fails, unobserved transport `configured`, `running`, and `healthy` JSON values are
`null`, and reach is `unverified` when no live push was independently confirmed.

Codex `hook deliver --debug` distinguishes a commit not sent from one sent without a reply; the latter
may already have claimed work. These diagnostics remain on stderr and do not change stdout or exit.

| Problem code                     | Means                                                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `daemon-unreachable`             | No daemon for this workspace: nothing can deliver, however healthy the transports                                           |
| `workspace-mismatch`             | This session's transport is bound to a **different workspace** than the monitors                                            |
| `socket-mismatch`                | Same workspace, but bound to a different (usually dead) daemon socket                                                       |
| `environment-mismatch`           | The transport resolved a different `HOME` / data root, so it reads a different db                                           |
| `cli-path-mismatch`              | The transport heartbeat reports a different CLI installation, even after resolving symlinks                                 |
| `reminders-suppressed`           | Transports are up but reminders are **muted** by `coalesced-until-ack` (002 §9.2/§9.3)                                      |
| `heartbeat-newer-schema`         | A newer heartbeat record is present, with unknown transport and workspace binding (advisory, 006 §12.9)                     |
| `heartbeat-stale`                | A transport registered but its lease lapsed — presumed killed without cleanup                                               |
| `hook-workspace-disabled`        | A hook heartbeat exists, but disabled workspace monitoring prevents hook delivery                                           |
| `hook-socket-unavailable`        | The current standard hook socket is missing or differs from the daemon doctor queried                                       |
| `registry-unverified`            | The registry could not be inspected; hook and channel evidence is unknown, not absent                                       |
| `channel-session-unmatched`      | A channel server is running for this workspace but serves no ACTIVE lead session here — somebody else's listener            |
| `channel-lead-uncovered`         | At least one OTHER active lead session has no matching channel heartbeat at all, even though this one does                  |
| `hook-lead-uncovered`            | At least one active lead session has no matching hook heartbeat at all, even though another active lead's does              |
| `version-skew`                   | Advisory: a long-lived transport is still serving an older CLI build than this one                                          |
| `channel-route-unproven`         | The channel server is running with an unproven route and is excluded from listening coverage for that session (006 §4.5.2). |
| `delivery-diagnosis-unavailable` | A suppression check failed, a lead became active after diagnosis, or the final recipient snapshot was unavailable           |

**`pipelineProblems[]` (issue #425 review, round 4).** Pipeline-wide problems appear in **two**
places in `--json`, deliberately: once in the top-level `pipelineProblems[]`, and again inside
`problems[]` of every **configured** transport. The duplication is what lets a consumer read either
one alone and still be correct — a caller inspecting a single transport sees why _that_ transport
cannot deliver, while a caller reading the verdict sees each pipeline problem exactly once.
`pipelineProblems[]` is the authoritative list: it is present even when NO transport is configured,
which is precisely the case where the per-transport copies do not exist and a muted or daemon-less
workspace would otherwise look merely idle. Text output renders them once, below the transport rows.

`daemon-unreachable`, `reminders-suppressed`, `delivery-diagnosis-unavailable`, and `registry-unverified` are
**pipeline-wide** — they block the hook and channel paths alike — so they are recorded on every
configured transport in `--json` but rendered **once**, at the verdict, rather than repeated per row
as if they were independent failures.

When the registry cannot be inspected, verified push remains visible per lead and in the reach
field, but the workspace verdict fails because hook and channel evidence is unverified.

**`delivery-diagnosis-unavailable` (issue #425 review, round 4).** `doctor` asks the daemon's
`hook.diagnose` RPC, per lead session, whether reminders are currently suppressed
(`reminders-suppressed` above). An operational failure during that check, such as a connection error,
produces a blocking `delivery-diagnosis-unavailable` finding. `deliverable` is false while the finding
is present. A daemon that cannot confirm scope instead causes the command to exit with a restart
message.

**A hold with untrustworthy `claimedEventIds` is also `delivery-diagnosis-unavailable` (issue #425
review, rounds 7–8).** `HookDeliveryHold.claimedEventIds` (round 6, above) is optional on the
`@agentmonitors/core` type, because a diagnosis crosses the daemon IPC boundary and can arrive from a
build that predates the field. A suppressing hold whose `claimedEventIds` is not a real, NON-EMPTY
array of non-empty strings is reported this way — never folded into `reminders-suppressed`'s scoped
ack command (which would render a malformed, blank `--event-ids  --socket ...` flag) and never as a
fallback to the unscoped, blanket `agentmonitors events ack --session <id>` the round-6 fix exists to
avoid. An empty array is untrustworthy here too (round 8): an `already-claimed`/`coalesced-until-ack`
hold necessarily claims at least one event, so `[]` can only come from a malformed or hand-built
value, not from a real suppression. See 006 §12.7.

`version-skew`, `channel-session-unmatched`, and
`heartbeat-newer-schema` are **advisory, non-blocking** codes. They are reported when present
and do not count against a transport's `healthy` field, its check status, or the overall
`deliverable` verdict. Text output shows the newer-format advisory once below the transport rows.
When the advisory is present, rows without readable records report unknown heartbeat evidence and
retain their route guidance.
When reach is `none` with an active lead, the delivery verdict likewise describes transport state
as unknown; blocking diagnoses and the reach and status remain unchanged.
`channel-lead-uncovered` is advisory only when fresh, correctly bound
hook heartbeats cover every session missing a channel heartbeat; without that
evidence, it remains blocking. `version-skew` was blocking through issue #373; it was made
informational because the hook transport's heartbeat legitimately carries the pre-upgrade CLI version
for up to its full 24h TTL after every release (it only refreshes on the next prompt) — treating it as
blocking made `doctor` exit non-zero for up to a day after every single upgrade, the exact cry-wolf
outcome issue #373 exists to prevent, and it directly contradicted the hook remediation's own "No
action needed" wording.

**Channel route (issue #535).** A running channel's row ends with a route token:
`route=confirmed(<ISO time of the last confirmed push>)` or `route=unproven(<evidence>)`, where the
evidence is `no-push-yet`, `no-transcript`, `unconfirmed-push`, `push-failed`, or `unreported` (a
channel server from a build that predates host confirmation). The channel counts as a listening
method only while its route is confirmed; otherwise the row carries `channel-route-unproven` and
the transport is not `healthy`. That code does **not** fail the `transport:channel` check, which
passes with the note `(route unproven, so not counted as listening)`: an
unproven route is the ordinary state of a session started without the development-channels flag.
If no other transport listens, the verdict is `via none` and `delivery-verdict` fails instead.
The delivery verdict reports hook reach from the hook route evidence for the active sessions.
The remediation for an unconfirmed or failed push names
`claude --dangerously-load-development-channels plugin:agentmonitors@agentmonitors`.
If a previously confirmed channel loses its transcript, the channel stops pushing and the
remediation calls for starting a new Claude Code session once the transcript is readable.

**Current: channel advisories preserve the delivery verdict.** A channel record whose session is no
longer active remains visible until its heartbeat expires. `channel-session-unmatched` changes neither
`healthy` nor the transport check status. It does not establish a listening route for another session.
Both channel codes remain in
`transports[].problems[]` and the text Delivery transports block, without additional JSON fields.

When `deliverable` is true, `delivery-verdict` passes. A known installation or data root mismatch
still fails the affected transport check. Other defects in an unused route remain visible in its
health and problem fields.
A channel serving another session with no matching hook route leaves delivery unavailable and exits 1.
Checks unrelated to delivery can independently cause exit 1. A workspace without an active session
has an idle delivery verdict and exits 0 when all other checks pass, skip, or stay idle.

Verified: `apps/cli/src/transport-health.ts` (`computeTransportHealth`, `buildTransport`),
`apps/cli/src/commands/doctor.ts` (`transportChecks`), `apps/cli/src/transport-health.test.ts`, and
`apps/cli/src/commands/transport-health.integration.test.ts` (channel session churn, hook coverage,
and the delivery-check invariant applied to every doctor scenario).

The section closes with a single `status:` line: `delivery to active sessions in this workspace → via
{hook | channel | both | none}`, plus whether it is deliverable **right now**. The verdict is
scoped to the workspace, not to the invoking session specifically — `doctor` has no per-session
attribution, only the workspace-wide picture the transport registry and lead session give it.
Deliverability and listening method are also deliberately two different answers: a transport whose
reminders are currently suppressed is still the listening _method_, but nothing will actually
arrive — reporting only the method is what let a real CI failure go undelivered while every surface
looked green.

**Exit code.** A known installation or data root mismatch always fails `transport:<name>` and
makes `doctor` exit 1. An active lead can also fail a transport check when registry inspection fails
or when a reported route defect leaves delivery unavailable through other routes. A workspace
without an active lead normally has `idle` or `skip` transport checks and an `idle` delivery verdict.
An active lead waiting for a first heartbeat has an `idle` transport check when evidence is
readable. Every `idle` transport check includes a concrete next step in `remediation`.

**Registry garbage collection.** The transport heartbeat registry (006 §12) is reaped opportunistically
on the **write path only** — never on read. `doctor` (and every other reader) only ever reads the
registry; a record found to be expired past its own declared TTL is reported accurately in that run's
verdict (`[heartbeat-stale]`) but is never removed as a side effect of being read. Reaping instead
happens on a subsequent transport heartbeat write (`writeTransportHeartbeat`, e.g. the
next `channel serve` poll or `hook deliver` invocation anywhere on the machine) — a live process
re-registering is the genuine reconciliation event; a bystander's read is not. Stale channel
records remain until their reaping grace expires (006 §12.8). Without cleanup, a
transport that dies without cleanup (SIGKILL, host crash — the exact case the TTL exists for) would
leave its record on disk forever, and every future `doctor` run in that workspace would report
`[heartbeat-stale]` permanently, including with no lead session ever open again — directly
contradicting the "no lead session → idle" contract above. Reaping on the READ path instead of the
write path was tried and reverted: it let `doctor` itself destroy the only evidence of the failure it
had just reported (a first run reports `[heartbeat-stale]` and exits 1; a second run, with nothing
recovered, would then find no record at all and report a clean idle/exit-0 verdict) — a dead transport
looked fixed purely because someone had looked at it, and it made `doctor` mutate state, contradicting
this section's own diagnoses-only contract.

### Per-monitor rollup

**Held notify work (current, #574).** Text additionally prints
`Held notify work <id>: <reason>` for each nonempty debounce or rollup batch,
including ids with missing, parse-failed, duplicated or otherwise rejected
definitions. JSON adds the top-level `heldNotifyWork` array (empty when nothing
is held), independent of the parsed `monitors` array. Each entry carries
`monitorId`, `strategy`, `observations`, `blockedByDefinition`, `releaseBarrier`, `reason`, and its
stored timing (`dueAt`/`overdue` for debounce; captured `window`/`timezone` for
rollup), matching explain's notify details above. Entries are ordered by monitor
id, then debounce before rollup. Each batch appears once, even for duplicate
definitions. The runtime's existing hold-discovery and scoped state queries
provide these entries; no separate diagnostic inventory is maintained.

**Malformed notify state (current).** `doctor` reports a failed `notify-state` check naming each
affected monitor and workspace. JSON includes `notifyStateErrors` with `monitorId`, `workspacePath`,
and `error` for each malformed row. Readable sibling holds remain in `heldNotifyWork`.
`monitor explain` reports a failure at the notify stage for the affected monitor. Both commands
leave the persisted rows intact (002 §3).

Malformed tags in workspace-visible events produce a failed `event-tags` check identifying the
events. JSON includes `eventTagErrors` with `eventId`, `monitorId`, `workspacePath`, and `error`.
The rest of the report remains available (002 §5).

Held work is accepted but not yet materialized; it is separate from events,
delivery counts, retries and dropped observations. An ordinary pacing hold does
not fail a health check or change the exit-code contract. A rejected definition
keeps its existing validation failure and the hold's reason names definition
repair as a prerequisite for release. Diagnosis never releases or edits a hold.
An active ephemeral declaration supplies its definition without a file. Both
commands use the barrier classification in 002 §10.7 and preserve the same reason
in text and JSON. Eligibility first applies tick's dormancy predicate, including
its recent-declaration exemption, then the active workspace/global declaration
query. A suspended owner gets `releaseBarrier: "owner-suspended"` (the work is kept and
releases after a resume). An inactive owner, including one already due for reaping, gets
`releaseBarrier: "owner-inactive"`: no future tick releases this work under that
owner, and no definition file exists to edit. An unavailable source gets
`"source-unavailable"` and asks to restore its registration. A cancelled/reaped
record with legacy or inconsistent held state gets `"declaration-retired"` and no future-release promise. These barriers
are distinct from `"definition-rejected"`, whose remedy remains file repair.

Cancellation, explicit session end and inactivity retirement replace accepted
holds with the durable disposition defined in 002 §6.4. Doctor JSON lists these
as top-level `heldNotifyDispositions` (empty when none exist), independently of
active declarations and `heldNotifyWork`. Text prints
`Notify disposition <id>: <disposition>; discarded <count> accepted observation(s) at <time>.`
The same receipt appears in `monitor explain <id>`'s notify stage. Both commands
retain this account after database reopen and never describe it as stranded work.

Verified: `apps/cli/src/commands/held-notify.integration.test.ts` — built doctor
and monitor explain commands in JSON and text with a cancelled, tick-admitted hold.

The other values are `"workspace-mismatch"` (inspect the declaring workspace),
`"declaration-invalid"` (restore source compatibility or declare a replacement,
which does not drain the original batch), `"retained-work"` (complete older
materialization retries), and `"capture-invalid"` (restore trusted captured data).
`"none"` means no current barrier was found; it preserves pacing and cadence and
does not promise a successful next tick. `blockedByDefinition` remains about
persistent definition health, including its unresolved source, and never serves
as a complete release-eligibility boolean. Retention and release policy are
unchanged. Core real-tick cases in `held-notify-report.test.ts` and CLI daemon
cases in `held-notify.integration.test.ts` verify matching reasons and JSON.

For each monitor, `doctor` reports: **id**, **source type**, **urgency**, **cadence** (the cron
expression and timezone for cron-driven monitors, else the observe interval), **last-observed** time (or `never`),
**next-due** time, **last-event** time (or `none`), and the **unread / claimed / acknowledged /
net-suppressed** delivery counts for the monitor's projections in lead sessions. It also reports
materialization retry rows as `retry-outbox=<pending>/<terminal>`; either count makes that monitor's check fail so a paused or
exhausted durable signal is not presented as healthy. Its remediation names the exact `monitor
explain <id>` command. While the outbox holds a terminal retry, the monitor is stopped (002 §2.7)
and the remediation also names both repairs for its oldest terminal retry, the one that pauses it:
``Once the cause is fixed, retry it with `agentmonitors monitor retry rearm -- <id> <retryId>`, or
give it up as a recorded loss with `agentmonitors monitor retry skip -- <id> <retryId>`.`` (each
carrying `--workspace` before `--` when it differs from the invoking directory; the repairs have no
`--dir`).
See `monitor retry` (§6). Explain lists bounded safe retry metadata (record id, status, attempts,
next/update times, and the control-stripped error) but never the captured envelope or payload.

When the poll interval of the daemon that answers makes a pull monitor run less often than its
interval, that monitor's **cadence** reads `every 5s (effective every 30s: daemon poll interval; fix
with daemon stop, then agentmonitors daemon run --detach --poll-ms 5000)` (the same command on every
such monitor), **next-due** follows the effective cadence, and JSON adds
`pollLimit: { intervalMs, pollMs, effectiveMs }`. With no daemon running there is no poll interval to report.

A monitor with an outstanding dropped observation (002 §2, "Admission outcomes when the outbox
cannot retain a suffix": its retry suffix could not be retained, a debounce or rollup hold
refused it because it cannot be serialized (002 §4.7), or an operator skipped its terminal retry
(§6 `monitor retry skip`), and nothing has superseded it yet) fails its
check even though `retry-outbox` shows `0/0`, since the drop has no retry record. This check
outranks the retry checks. Its detail is
`observation dropped (<count> outstanding; newest: <which> at <iso8601>): <error>` followed by the
rollup line. `<count>` covers every kind of drop; `<error>` is the newest drop's own error, which
ends in `Not retained for retry: <reason>` for an outbox drop, is the refusal message for a refused
one, and ends in `Retry skipped after <n> failed attempts[: <reason>].` for a skipped retry. `<which>` uses explain's wording (002 §10.7). The remediation
names `monitor explain [flags…] -- <id>` (carrying `--workspace`/`--dir` like the retained-work remediations) and
`monitor history [flags…] -- <id>` (carrying `--workspace` when it differs from the invoking directory; `monitor history` has no `--dir`), says the drop cannot be retried, and says
when the check clears: `A dropped observation cannot be retried. This check clears once a later
event of this monitor materializes for each dropped object key; a drop without an object key clears
once a later observation span of this monitor materializes an event and drops nothing.` That is
002 §2's supersession rule exactly: a quiet (`no-change`) tick, a debounce or rollup hold, an
observe failure, a span whose only failure was retained, events for other object keys, and a
daemon restart all leave the check failing. Doctor JSON carries the same data in
`monitors[].unretainedObservationLoss` (`null` when there is none). Socket clients revive
`recordedAt`, keep only the documented fields and normalize their text like retry errors.

A drop also stays a failure without one valid, unambiguous current definition. A removed,
parse-failed or duplicated id carries the loss in its `orphanedMonitorWork` entry as
`unretainedObservationLoss` (a duplicated id's monitor rows omit it, and their text rollup adds
`dropped-observation=orphaned`). A parsed but invalid definition keeps it on its monitor row,
whose check is a `skip`. Either way doctor adds a failing `dropped-observation:<id>` check, after
the per-monitor checks and with any `retry-outbox:<id>` check for that id, whose detail is the
`observation dropped (…): <error>` text above and whose remediation names
`monitor history [--workspace <path>] -- <id>` (with `--workspace` as above), says to repair the definition or reported
failure, and gives the same clearing rule.

An ephemeral monitor (`agentmonitors watch`, 007 §4) has no `MONITOR.md`, so it has no monitor row
and no definition to repair. While it is live, its drop and retained work are reported in
`ephemeralMonitorWork` and its `dropped-observation:<id>` / `retry-outbox:<id>` checks begin
`ephemeral monitor of session <sessionId>; ` and say it has no MONITOR.md definition; the drop
check keeps the clearing rule above. When the group carries `validationError` (its persisted
scope is now rejected by its source, so every tick skips it), both checks instead state that
reason and say no later event can clear the work, in text and JSON. They say that cancelling the
watch and declaring it again with a valid scope restores observation, but the new declaration gets
a new id, so this id's outstanding drop and retained work stay reported under its retired id and
the check keeps failing. After `watch cancel` or reaping it is a _retired_ ephemeral
monitor in `orphanedMonitorWork` (`monitorKind: "ephemeral"`): its checks begin
`retired ephemeral monitor; `, say it was cancelled or reaped, never had a definition and will not
observe again, and that the drop check therefore keeps failing (002 §2). No command clears it.
Retained-work remediation for either names `monitor explain [flags…] -- <id>` (its definition stage reports no
`MONITOR.md`, but it still lists the retained record IDs, in text and structured output) and
`monitor history [--workspace <path>] -- <id>`.

Verified: `apps/cli/src/retry-diagnostics.test.ts` (real ticks with a native fault; text and JSON
through the built CLI, kept failing after a tick of other object keys and cleared by a later
event for the dropped key; removed, unparseable and invalid definitions; and a real `daemon run`
socket after a quiet scheduled tick).

Otherwise the line carries an explicit `never observed` marker (the monitor has no observation
history; see the `monitor:<id>` check above for when that is pending rather than a failure) / `lead-session=none` marker (the workspace has no active lead session). The three delivery
states are distinct (000 AP): claiming a delivery never acknowledges it.

**Retained-work diagnostics (current):** doctor/explain expose workspace-scoped safe retry
metadata. Outboxes of live ephemeral monitors appear in `ephemeralMonitorWork`; other outboxes
without an unambiguous parsed definition appear in `orphanedMonitorWork`, including removed,
parse-failed and duplicate definitions and retired ephemeral monitors. Each outbox occurs once:
attached to one current monitor, under its live ephemeral monitor, or in an orphan group. Orphan
entries carry only `monitorId`, `monitorKind` (`persistent` or `ephemeral`),
`materializationRetries` (only while the outbox holds records) and `unretainedObservationLoss`
(only while one is outstanding, above), never an invented empty summary, source, urgency or
cadence. Ephemeral entries carry `monitorId`, `sessionId` and the same two optional fields.
Doctor text includes record IDs, status, attempts, deadlines, safe failure text and aggregate bytes
for both locations. Retained-work remediation names the exact `monitor explain` command, carrying
`--workspace`/`--dir` whenever doctor was given non-default values (a symlinked `--workspace` spelling is a distinct workspace and is carried). An orphan or invalid-definition outbox with pending/terminal work adds a failing
`retry-outbox:<id>` check independently of the original definition diagnostics. Its remediation
says retained work drains only while the monitor is ticked with a valid definition and, while the
outbox holds a terminal retry, names `monitor retry rearm` and `monitor retry skip` for the oldest
one, scoped as above; skipping is the way to clear terminal work whose monitor will not run again.
For a retired ephemeral monitor it instead says that its pending retries are still attempted when
due while a daemon ticks the workspace, that their events go to the declaring session only (to no
session once it has ended or expired), and that a terminal retry stops the drain until it is
re-armed or skipped ([002 §2.7](./002-runtime-delivery.md#27-retained-work-drains-before-newer-source-input-current)).
Parse and duplicate
errors remain visible even when no valid monitor row exists; doctor JSON includes `parseErrors`
and `duplicateIds` as well as the health checks.

Socket clients reconstruct created/updated/non-null next-attempt Dates in all retry summaries;
terminal next-attempt stays null. Unknown retry fields are excluded, and errors are C0/C1/DEL and
Unicode separator normalized and capped at 1,024 characters for old-daemon compatibility. This
is not arbitrary secret redaction. Older daemons may omit retry summaries and orphan groups:
doctor JSON defaults them to empty summaries/arrays. A monitor row's summary defaults to empty unless that
id's orphan group holds retained work (for example a duplicated id whose outbox is in an orphan group), in which
case the row claims no count: JSON omits the field and the text rollup says `retry-outbox=orphaned`. When the
group holds only a drop, the outbox is empty: the row shows `retry-outbox=0/0` and the text rollup adds
`dropped-observation=orphaned`. For an older daemon that reports no orphan groups at all, the empty default
applies; explain preserves the omitted optional field.
Text explain uses an existing top-level summary, including an explicitly empty one, in preference
to recognized materialization-stage details. If that optional field is omitted, it displays the
available stage retry records once without synthesizing the top-level field in JSON/TOON. Absent
summaries and unrelated stage details do not fabricate retry records.

Explain's local fallback preserves definition/scheduling failures with their retained work. A
valid definition with retry-only state is a persisted report with the no-daemon notice, not a
"no persisted state" remediation. Repeated diagnostic reads must not mutate retry state, observe,
materialize, deliver, or re-arm work. Remediation identifies the monitor and retained record IDs;
the only commands that change retained work are `monitor retry rearm` and `monitor retry skip`
(§6), and they apply only to a terminal retry. The runtime itself drains retained work before newer source
input ([002 §2.7](./002-runtime-delivery.md#27-retained-work-drains-before-newer-source-input-current)).

Verified: `apps/cli/src/retry-diagnostics.test.ts` uses a real owned JSONL socket and built CLI plus
legacy SQLite rows, including same-ID other-workspace exclusion, missing/invalid/duplicate
and retry-only reports, safe metadata shape, and unchanged durable state.

### Output

**Text format:** a workspace/monitors/daemon header, one line per check (with an indented `↳`
remediation on failures), and a closing `Summary: <n> passed, <n> failed, <n> skipped.` line.

**JSON format (`--format json`):** a stable machine-readable shape. Dates are ISO-8601 strings or
`null`; `ok` is `true` iff no check failed.

```json
{
  "ok": false,
  "generatedAt": "<iso8601>",
  "workspace": "<path>",
  "monitorsDir": "<path>",
  "daemon": { "running": false, "socketPath": "<path>" },
  "leadSession": false,
  "transports": [
    {
      "name": "hook|channel",
      "configured": true,
      "running": true,
      "healthy": false,
      "boundTo": {
        "workspacePath": "<path>",
        "socketPath": "<path>",
        "home": "<path>",
        "dataRoot": "<path>",
        "pid": 0,
        "cliPath": "<path>",
        "hostSessionId": "<string | absent>"
      },
      "version": "<string | null>",
      "lastDelivery": "<iso8601 | null>",
      "route": {
        "state": "confirmed | unproven",
        "evidence": "no-push-yet | no-transcript | unconfirmed-push | push-failed | confirmed-push | unreported",
        "lastConfirmedAt": "<iso8601 | absent>"
      },
      "problems": [
        {
          "code": "<problem code>",
          "detail": "<string>",
          "remediation": "<string>"
        }
      ]
    }
  ],
  "pipelineProblems": [
    {
      "code": "<problem code>",
      "detail": "<string>",
      "remediation": "<string>"
    }
  ],
  "deliveryWillReachThisSession": "hook|channel|both|codex|mixed|unverified|none",
  "deliverable": false,
  "verdict": "<string>",
  "remediation": ["<string>"],
  "checks": [
    {
      "name": "project-enabled",
      "status": "pass|fail|warn|skip|idle",
      "detail": "<string>",
      "remediation": "<string | null>"
    }
  ],
  "monitors": [
    {
      "id": "<string>",
      "sourceType": "<string>",
      "urgency": "low|normal|high",
      "valid": true,
      "validationError": "<string | null>",
      "warnings": ["<unknown-key advisory>"],
      "lastObservedAt": "<iso8601 | null>",
      "neverObserved": false,
      "nextDueAt": "<iso8601 | null>",
      "cadence": "<string>",
      "lastEventAt": "<iso8601 | null>",
      "delivery": { "unread": 0, "claimed": 0, "acknowledged": 0 },
      "materializationRetries": {
        "pending": 0,
        "terminal": 0,
        "bytes": 0,
        "records": []
      },
      "unretainedObservationLoss": {
        "count": 1,
        "recordedAt": "<iso8601>",
        "error": "<string>",
        "position": 300,
        "spanSize": 600,
        "objectKey": "<string, when recorded>",
        "title": "<string, when recorded>"
      }
    }
  ],
  "orphanedMonitorWork": [
    {
      "monitorId": "<string>",
      "monitorKind": "persistent | ephemeral",
      "materializationRetries": "<same shape as monitors[], present only while the outbox holds records>",
      "unretainedObservationLoss": "<same shape as monitors[], present only while outstanding>"
    }
  ],
  "ephemeralMonitorWork": [
    {
      "monitorId": "ephemeral:<sessionId>/<ulid>",
      "sessionId": "<string>",
      "materializationRetries": "<present only while the outbox holds records>",
      "unretainedObservationLoss": "<present only while outstanding>",
      "validationError": "<present only while the persisted scope is rejected by its source>"
    }
  ],
  "parseErrors": [],
  "duplicateIds": [],
  "summary": { "passed": 0, "failed": 0, "skipped": 0, "idle": 0 }
}
```

**Multi-session channel selection (issue #425 review, round 4).** The channel is session-scoped, so
`transports[]`'s channel entry is derived from **every** heartbeat matching an active lead session of
this workspace, not just the freshest one: with two leads — one healthy channel and one bound to the
wrong workspace — reporting only the freshest hid a live broken session behind a healthy sibling.
Problems from every matching record are unioned and prefixed with the host session id they belong to,
and the representative `boundTo`/`version` is the record with the MOST problems (ties broken by
freshness), so a broken session is never masked. A channel record for this workspace that matches no
active lead session is still reported (`configured: true`) but carries `channel-session-unmatched`
and can never count toward `deliveryWillReachThisSession`.

`checks[]` always appears in the fixed order above (`project-enabled`, `monitors-directory`,
`monitors-valid`, `daemon-reachable`, `lead-session`, one `monitor:<id>` per discovered monitor,
then `transport:hook`, `transport:channel`, `delivery-verdict`, followed by any failed daemon
provenance checks). `transports[]` is always exactly
two entries, `hook` then `channel`, present even when neither has reported in (`configured: false`)
— an absent key would be indistinguishable from a transport nobody checked. Each monitor's
`delivery` counts are all `0` when no lead-session projection is present and the daemon supplies
classified counts. Errors such as an unreadable store exit 1. JSON writes `{ "error": "...", "environment": { ... } }`
to stdout. Text writes the Environment section and `Error: …` to stderr.

---

## §16 `verify` — Prove a monitor delivers end-to-end

**Source:** `apps/cli/src/commands/verify.ts` (+ `verify-budget.ts`, `verify-report.ts`)
**Status:** Fully implemented (spawns and supervises an isolated daemon; falls back to the workspace daemon under a flag).

### Purpose

Answers "does this monitor actually deliver, right now?" in **one command**. It replaces the manual
Phase-5 "prove it" recipe (a custom `--socket`, a scratch `AGENTMONITORS_DB`, a backgrounded daemon
with `trap` cleanup, hand-built hook JSON payloads, two poll loops with two different budgets, and
two session-id concepts) — the single most concentrated DX liability across four usability studies
(issue #399). `verify` runs that whole recipe internally and prints one clean **PASS** (with the
delivered `additionalContext` as a proof artifact) or **FAIL** (naming the stage that failed). This
command is the canonical way to run that proof; the getting-started "Prove it, right now" walkthrough
(`apps/website/src/pages/docs/getting-started.md`) documents the same pipeline as a manual,
host-agnostic socket-level fallback that mirrors what `verify` automates.

**Verb/placement.** `verify` is a **top-level** command, a sibling of `doctor` — not a `monitor`
subcommand. `monitor test`/`history`/`explain` are read-only inspectors that never mutate state or
boot a daemon; `verify` is an **active, stateful end-to-end proof** that boots a daemon, registers a
session, triggers a real change, and confirms delivery. Modeling it as a `monitor` inspector would
wrongly attract future read-only-inspector behavior; its true kin is the workspace-level `doctor`.

### Usage

```
agentmonitors verify [monitor] [--dir <path>] [--workspace <path>]
                      [--manual | --trigger-cmd <shell>]
                      [--use-workspace-daemon] [--timeout-ms <ms>] [--format <text|json>]
```

| Flag                     | Default                        | Description                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[monitor]`              | the sole monitor, if exactly 1 | Monitor id to verify. Omitting it with 0 or >1 monitors is a setup error naming the choices.                                                                                                                                                                                                                                                      |
| `--dir <path>`           | `<workspace>/.claude/monitors` | Directory containing monitor definitions.                                                                                                                                                                                                                                                                                                         |
| `--workspace <path>`     | current working dir            | Workspace path; resolved to an absolute path (same as `doctor`).                                                                                                                                                                                                                                                                                  |
| `--manual`               | off (auto-trigger)             | Skip the auto-trigger; prompt the operator to make the change and watch for it (for sources `verify` can't fabricate a change for). **Blocks and does not read stdin** — see "Trigger modes". Mutually exclusive with `--trigger-cmd`.                                                                                                            |
| `--trigger-cmd <shell>`  | off (auto-trigger)             | **Decoupled trigger.** After baseline, `verify` runs this shell command itself (via the OS default shell — `/bin/sh -c` on POSIX — `cwd` = the workspace) to cause the watched change, then observes/materializes/delivers. One self-contained, non-interactive run for a source `verify` can't auto-trigger. Mutually exclusive with `--manual`. |
| `--use-workspace-daemon` | off (isolated)                 | Run against the workspace's real daemon/db (booting a detached one if needed) and **leave it running**, so a follow-up `doctor` reflects the delivery. Requires an enabled workspace.                                                                                                                                                             |
| `--timeout-ms <ms>`      | derived (see Budget)           | Override the **post-trigger** detection budget, a whole number from `1` to `2147483647` inclusive in milliseconds (matches the `--poll-ms` / `--reap-after-ms` unit-suffixed convention).                                                                                                                                                         |
| `--format <format>`      | `text`                         | Output format: `text`, `json`.                                                                                                                                                                                                                                                                                                                    |

### Trigger modes

`verify` produces the observable change in exactly one of three ways, resolved from the flags:

- **`auto`** (default) — `verify` fabricates the change (file-fingerprint scratch file / restored
  edit; step 5 below). Only file-fingerprint can be auto-triggered.
- **`command`** (`--trigger-cmd '<shell>'`) — `verify` runs the operator's shell command itself,
  after baseline, to cause the change. This makes a **non-auto-triggerable** source
  (`command-poll`, `api-poll`, `schedule`, `incoming-changes`) verifiable in a **single,
  self-contained, non-interactive invocation** — the case an agent harness that runs one shell
  command per tool call (call-and-return) cannot drive with `--manual`, since `--manual` blocks and
  has no stdin for a second interleaved command. The command runs through a shell with `cwd` = the
  workspace (so e.g. `--trigger-cmd 'touch new-file.txt'` lands where the monitor watches). Its
  effects are **not reverted** (an arbitrary command has no known inverse — unlike the fabricated
  auto-trigger scratch file); pick a command whose residue is acceptable. A non-zero exit is a
  **`setup`** failure on the `trigger` stage (fix the command, not the monitor), distinct from a
  `no-change` verdict (the command ran but changed nothing the monitor observes).
- **`manual`** (`--manual`) — `verify` **blocks** for the detect budget while the operator makes the
  change out-of-band, then watches for it. It is **not** an interactive stdin prompt (no readline):
  a human switches windows and edits a file; a persistent-shell agent backgrounds the run and makes
  the change in a separate step. A call-and-return agent that runs `--manual` in the foreground has
  no way to make the change while it blocks, so it should use `--trigger-cmd` instead (the
  `budget-exceeded` FAIL message says as much).

`--manual` and `--trigger-cmd` are mutually exclusive; passing both is a setup error.

### What it does

1. **Resolve** the monitor and confirm its `watch.type` source is registered.
   - **Require an enabled workspace (issue #852).** In a workspace that is not enabled (no
     `enabled: true` in `.claude/agentmonitors.local.md`, read as `hook deliver` reads it), real
     delivery is silent, so `verify` **MUST** fail at once, in every trigger mode, without booting a
     daemon or writing a file. The report has one failed `enabled` stage, a `setup` failure that names
     `agentmonitors init --enable-only`, and exit code `1`.
2. **Boot a daemon.** By default an **isolated** daemon on a temp socket + db, spawned as a
   _supervised child_ (piped stderr, reaping disabled) so `verify` can both fully tear it down and
   observe a crash with the daemon's own error (issue #398). `--use-workspace-daemon` reuses (or
   detaches-boots) the workspace daemon instead and never tears it down.
3. **Register** a throwaway lead session (closed on exit).
4. **Baseline.** Wait for the monitor's first observation to land (no event on the first tick).
   **Globs that match no files (issue #905).** When the monitor is `file-fingerprint` and its
   `watch.globs`, after `watch.ignore` and `watch.cwd` and resolved against the workspace, match no
   existing file before `verify` creates anything, `verify` **MUST** still run, and **MUST** report a
   warning saying the globs matched none of the project's files (see "Output"). If `verify` then
   created a file to trigger the monitor, the warning **MUST** say that file was created only for the
   test. The warning changes neither the verdict nor the exit code.

5. **Trigger.** For file-fingerprint, the auto-trigger writes either a **scratch file** matching a
   pattern glob or, when every glob is a literal single file, the watched file itself: **created** if
   it did not exist (removed on exit), or a brief, restored-on-exit **edit** of its bytes if it
   already existed. The synthetic scratch file and the literal-created file differ only at cleanup
   (step 9): the scratch path is a synthetic key no real object shares, while the literal-created
   file is a **real** watched path.
   - **Choosing the path (issue #839).** Before anything is booted, `verify` **MUST** check the path
     it will write against `watch.globs` and `watch.ignore`, with the matcher `file-fingerprint`
     uses: it must match some glob and no ignore pattern. A scratch candidate takes a pattern's
     static directory prefix (segments before the first wildcard segment) and its filename segment,
     with the first `*` replaced by `agentmonitors-verify-<token>` and the other literal text kept
     (`*.config.ts` → `agentmonitors-verify-<token>.config.ts`, `foo-*.md` →
     `foo-agentmonitors-verify-<token>.md`, `src/**` → `src/agentmonitors-verify-<token>`). Brace
     alternatives are each tried, and so is each pattern glob in turn.
   - **No derivable path.** If no candidate passes (a filename segment with no `*`, such as
     `file-?.md` or `data-*/report.md`; a wildcard directory the static prefix cannot satisfy; or an
     ignore list covering every candidate), `verify` **MUST** fail at once with a `setup` failure on
     the `trigger` stage, without booting a daemon or waiting, and point to `--trigger-cmd` and
     `--manual`. A monitor with no `watch.globs` fails the same way. A list mixing patterns and
     literal paths tries only the patterns, and the failure names the patterns it tried.
   - **Stated up front.** Before booting, `verify` prints to stderr the absolute path it will write
     and remove (or, for an existing literal file, edit and restore).

   For a source `verify` can't fabricate a change for, `--trigger-cmd '<shell>'` has `verify` run
   the change itself (the **command** trigger mode above), and `--manual` blocks and watches for an
   out-of-band change instead. The scratch file / edit is reverted on exit **and** on SIGINT/SIGTERM;
   a `--trigger-cmd`'s effects are not (an arbitrary command has no known inverse).

6. **Observe.** Correlate observation recording with two history identity boundaries from the
   same live daemon. The newest baseline record is captured **before** starting the trigger (or
   prompting in manual mode). A newly recorded `triggered` row beyond that identity is success,
   including a row persisted while a long trigger command is still running. Do not compare its
   second-rounded `createdAt` against a millisecond trigger time: a real new row can share the
   baseline's persisted timestamp. Previously recorded rows remain excluded even in that same second.

   The completion snapshot is a separate boundary for **negative** evidence. A command's idle
   observations before it returns cannot establish that its final change did nothing. After this
   boundary, `no-files-matched` is a fail-fast, and **two distinct** `no-change` records are required
   for a no-change verdict. Rereading one retained row never counts twice. The two-row rule guards
   against one stale scan already in flight at the trigger; manual mode never fails fast on either
   negative outcome. Timeout budgets still begin when the trigger command returns (or manual mode
   starts); changing evidence boundaries does not extend an explicit `--timeout-ms`.

   A newly recorded `suppressed` row means the change is settling in a debounce/throttle window
   (002 §9.2/§9.3). Remember this evidence even after that row leaves the bounded history window;
   no-change rows cannot overrule it. The eventual visible `triggered` flush wins immediately.
   Consecutive bounded history windows must overlap at the last seen identity before absence can
   support a negative verdict. If a long command, retention, or missing history breaks that chain,
   an unseen success or suppression may have been lost: refuse negative verdicts and wait for
   visible positive evidence or `budget-exceeded`. Do not silently treat truncated history as no change.

   Identity order is the existing monotonic observation-ID order within the same daemon writer,
   not a persisted sequence across process restarts or arbitrary concurrent writers. Recording
   after the boundary does not claim causal attribution of an arbitrary external source change to
   the trigger. No new source protocol, timestamp precision or runtime scheduling rule is introduced.
   Confirming two distinct rows takes roughly two full monitor poll intervals, so the default
   observe deadline remains at least `2 × interval + margin`. An explicit timeout remains the
   operator's cap and is never stretched to fit the discriminator.

   That observe-stage extension can let a **real** `triggered` row land after the single-interval
   `detect` deadline the rest of the phase was sized against — e.g. a 20s-interval monitor with a
   backgrounded trigger whose real change lands ~30s in: a real change observed at ~40s inside the
   45s extended window, when the un-extended detect deadline was only 25s (issue #442 round 20).
   Materialize and deliver (steps 7–8 below) therefore do not reuse that already-possibly-expired
   `detect` deadline outright: `verify` re-grants them a fresh deadline of `max(detect deadline,
observe's actual resolution time + postObserveBudgetMs)` — the same settle + high-claim-settle +
   margin remainder `detectMs` already earmarked for these two stages, just measured from when observe
   actually finished rather than from the original trigger time. Like the observe extension itself,
   this re-grant applies only to the **default** derived budget; an explicit `--timeout-ms` keeps the
   detect deadline as the hard total cap for materialize/deliver too.

7. **Materialize.** Confirm an unread event exists for the session.
8. **Deliver.** Claim via the **real `hook deliver` path** — for `high` urgency at
   `turn-interruptible` (previewing settled high events and packing them under the 4000-char cap
   exactly as `hook deliver` does), otherwise the `post-compact` recap — and render the same
   `additionalContext` a hook would inject.
   - **What an ordinary turn delivers (issue #852).** When the proof is the `post-compact` recap
     (`normal`/`low`), `verify` **MUST** first make one `turn-interruptible` claim
     (`UserPromptSubmit`) for its session and report the result: for `normal`, the generic
     pending-changes reminder; for `low`, nothing. An empty result is reported, not a failure. The
     claim may use at most half of the deliver stage's remaining time; if it times out or errors,
     the run continues, the `deliver` detail says the sample was not captured and
     `ordinaryTurnContext` is `null`.
9. **Clean up.** In every mode `verify` **MUST** remove its throwaway session's hook-state directory
   (`.agentmonitors/sessions/agentmonitors-verify-<token>/`) after ending the session, plus
   `.agentmonitors/sessions/` and `.agentmonitors/` if this run created them and they are empty. It
   also removes, if empty, any directory it created for the scratch file. It **MUST** keep the
   session's hook-state directory unless ending the session succeeded and the reply's status is
   `dormant`. Under
   `--use-workspace-daemon`, a daemon that does not report `keepsRemovedHookState` on `ping` (002 §8)
   predates that guarantee and its ticks would fail on a missing directory, so `verify` **MUST**
   leave the session's hook-state directory in place.

   In the default isolated mode the throwaway daemon +
   db are torn down, so verify's trigger file leaves no events. Under `--use-workspace-daemon` the
   daemon **persists**, so the trigger file's teardown deletion would otherwise be observed as a real
   change and delivered to a later session as a spurious `File deleted: …` ahead of the user's real
   change (issue #407). Verify erases its own events using one of **two mechanisms with deliberately
   non-overlapping safe domains** (issue #418), chosen by whether the trigger's object key is
   synthetic or a real watched path:
   - **Synthetic scratch key → durable exact ownership (the non-blocking path, issues #414/#562).**
     For a scratch file (basename `<prefix>agentmonitors-verify-<token><suffix>`, a path no real
     monitored object ever shares, whose `<token>` is the run's random identity), verify **registers ownership of that
     exact key with the daemon before creating the file** (`verifyArtifacts.register`, 002 §2.8).
     The registration names the run, its throwaway verify session, the workspace and the monitor
     being verified. A registration the daemon refuses aborts the run with a `setup` failure before
     any file is created. During the proof the scratch file's events flow normally. At cleanup,
     verify **first** asks the daemon for cleanup (`verifyArtifacts.requestCleanup`), which retracts
     the events already materialized for that key, and **then** deletes the file. From then on the
     daemon drops every observation of that exact key for that monitor and workspace, both on arrival
     and when held work flushes, with **no expiry**: the deletion, and any later report of it after
     a delay, restart or config repair, never reaches a later session. It does **not** wait for the
     deletion to re-materialize (the #407 approach cost a whole extra interval + settle cycle and
     ran ~2× as long as plain `verify`).

     **Against a daemon that predates ownership** (it answers the registration as an unsupported
     request), verify falls back to the legacy cleanup: it deletes the file and, in one non-blocking
     call, retracts the delivered create event and installs a **durable, self-expiring
     _object-event suppression_** (a tombstone, `events.suppressObject`) whose TTL is derived from the
     monitor's detect budget (`detect + interval + settle`, min 60s). That fallback is finite-window
     protection only: a scratch deletion recovered after the tombstone expires can still reach a
     later session. If the daemon also predates `events.suppressObject`, verify retracts by id.

     Such a daemon accepts only a scratch basename of the form
     `agentmonitors-verify-<token>` plus an optional extension. If the glob's literal text gives the
     name any other shape (for example `foo-agentmonitors-verify-<token>.md`), verify **MUST** fail
     with a `setup` failure before creating the file and say to restart the daemon (issue #839). A
     daemon that has ownership but refuses such a name gets the same restart advice appended to its
     refusal.

   - **Real watched path → id-scoped retraction (issue #407).** For a **literal single-file glob whose
     file verify created** (a real monitored path), a by-key tombstone would be unsafe: a later
     genuine event at that same path within the TTL window would be swept, silently losing the user's
     real change. So verify instead **waits** for its own create + delete to materialize and retracts
     **only those exact observed event ids** — bounding the deletion to verify's two events and never
     a real event that merely shares the path. This pays one poll interval, but only for this rare
     literal-created case. A literal file that **pre-existed** (verify only edits and restores it) is
     never erased at all — those events reference real user content.

   To keep this a defect-resistant invariant, neither by-key entry point accepts a real path:
   ownership registration (`AgentMonitorRuntime.registerVerifyArtifact`, `verifyArtifacts.register`)
   requires a scratch key whose token is the run's identity, and the legacy tombstone
   (`AgentMonitorRuntime.suppressObjectEvents`, `events.suppressObject`) **rejects a non-synthetic
   object key outright**. In every mechanism, retracting an event also drops the per-recipient cursor
   its projection seeded, scoped to the sessions that actually received it (never another session's
   baseline for the same path).

   **Interruption cleanup (issues #414/#562).** On `SIGINT`/`SIGTERM` (e.g. a command/CI timeout)
   verify's signal handler reverts the file and then runs the same object-appropriate cleanup
   best-effort: it requests cleanup of the owned artifact (or tombstones / id-retracts on the
   fallback paths) and ends the throwaway verify session before exiting. On an uncatchable kill
   (`SIGKILL`/crash) the ownership record already exists, because it was registered before the file
   was created. Closing the owner session, or the daemon reaping it as stale (002 §6.2), gives the
   artifact cleanup authority, retracts any events already materialized for its key and filters every
   later observation of it, whether or not an event was ever projected. A crash between ending the
   session and recording that authority is repaired on the next tick. Until the owner is reaped, a
   killed run's artifact is still in its proof phase and its events remain visible. Ownership
   records are retained without expiry (002 §2.8), so no restart, delay or config repair restores a
   cleaned-up artifact's events.

   **Guarantee.** For a run that registered its artifact, no event from the verified monitor for
   the scratch key reaches a later lead session once cleanup authority is in effect (002 §2.8).
   Sibling monitors that happen to watch the scratch path are not covered: their events for it are
   neither filtered nor retracted. Legitimate work in the same
   held batches, a foreign workspace with the same monitor and key, and real watched paths are
   unaffected; real watched paths keep their exact-event-id cleanup. A scratch-looking path verify
   did not register (for example, one left by an older client killed mid-run) carries no cleanup
   authority and is treated as ordinary work.

If the daemon exits at any point, `verify` fails fast with a **`daemon-died`** verdict and prints the
daemon's captured output — never an ambiguous empty result.

### Budget (interval-aware)

The interval monitor's poll budget uses its authored interval or the source's default interval,
plus the notify **settle** (`debounce`'s `settle-for`; 0
for `throttle`; and, for `high` urgency with **no** explicit `notify` block, the runtime's default
15s debounce settle — 002 §9, issue #406) plus, for `high` urgency, the **15s claim-settle** window
(002 §9.1), plus a margin of `max(5s, 25% of interval)`. Two phases are budgeted separately —
**baseline** (`interval + margin`) and **detect** (`interval + settle + high-claim-settle +
margin`). Elapsed/ETA progress is printed to **stderr** so the operator is never left staring at
empty output. For interval monitors, `--timeout-ms` overrides the detect-phase budget.

With `--use-workspace-daemon`, `verify` requests timing from the attached daemon over `verify.timing`.
The reply resolves the monitor against the daemon's own sources and monitor directory, and includes
the daemon's configured `--poll-ms`. Each acquisition in the budget includes one wake interval, and
the materialization budget allows another wake to release a settled notification. For example, a
30-second monitor with a 120-second wake interval budgets up to 150 seconds per acquisition before
margin. For each phase, the earlier budget based on authored timing and a five-minute default
sets a minimum. The baseline, trigger, observe, materialization, delivery, and scratch cleanup
each use the larger of their daemon-derived and earlier allowances. If timing is unavailable,
the earlier budget applies. Isolated runs use the CLI's bundled source defaults.

Cron monitors require `--timeout-ms`. This value budgets each phase independently. Allow time
for a matching window in both baseline and detection, including notify and claim settling.

`noChangeConfirmMs` covers two observation intervals and their known wake delays, plus margin.
The observe stage uses this budget to confirm `no-change` with two distinct rows
(issue #442 round 19, step 6 above). With the **default** derived budget, `verify` extends the
observe stage's own deadline to at least
`noChangeConfirmMs` — past the single-interval `detect` deadline the rest of the phase (materialize,
deliver) was originally sized against — so a genuine no-change verdict has time to gather its second
confirming row instead of racing the shorter deadline into a spurious `budget-exceeded`. An explicit
`--timeout-ms` is **never** extended this way: it is the operator's stated cap, so a value shorter
than one interval still fails fast with `budget-exceeded`. The budget uses the same source cadence
and notify defaults as the runtime tick, through `resolveMonitorCadenceForSource`,
`defaultNotifyConfigForUrgency`, and `schedulingDefaults` in `@agentmonitors/core`.

`postObserveBudgetMs` adds notify settle, high-urgency claim settle, the known wake interval, and
margin. This budget starts when observe succeeds, which gives materialization and delivery time
to finish even when the observation arrives after the `detect` deadline (issue #442 round 20,
step 6 above). The derived polling budget sums `baselineMs`, the effective observe window, and
`postObserveBudgetMs`. An explicit `--timeout-ms` remains the cap throughout the post-trigger phases.

### Output

**Text (default):** a per-stage checklist (`daemon`, `session`, `baseline`, `trigger`, `observe`,
`materialize`, `deliver`), then a `PASS` line, a `Proved:` line naming the lifecycle proved, and the
delivered `additionalContext`, or a `FAIL`
line naming the failing stage (and, for `daemon-died`, the daemon's own output). Progress lines go to
stderr; the report goes to stdout.

Each warning about the monitor is printed as a `Warning: <warning>` line before the `PASS` or `FAIL`
line.

On a pass, the delivered text **MUST** be labelled as a sample from the ended throwaway session
whose commands are not to be run (it names that session and, by default, a daemon already torn
down). For `normal`/`low` urgency the report **MUST** also show what an ordinary turn
(`UserPromptSubmit`) delivered, or say that it delivered nothing, before the recap (issue #852).

The report ends with the workspace's channel route (issue #535, 006 §4.5.2), read from live
channel heartbeats. It reports `not running`, `unproven`, or `confirmed`. An unreadable registry,
an unreadable channel file, or a newer heartbeat format (§15) yields `unavailable` unless a readable
heartbeat proves confirmation. This line makes no claim about hook installation or delivery. On a **PASS**
it adds ` This pass does not by itself prove the channel route.` The verification exercises its
own delivery session.

**JSON (`--format json`):** a stable machine shape.

```json
{
  "ok": true,
  "monitorId": "docs-watch",
  "stages": [
    {
      "name": "deliver",
      "status": "pass|fail|pending|skip",
      "detail": "<string>"
    }
  ],
  "failure": {
    "kind": "no-change|no-files-matched|budget-exceeded|daemon-died|delivery-empty|setup",
    "message": "<string>"
  },
  "warnings": [{ "id": "<string>", "warning": "<string>" }],
  "additionalContext": "<string | null>",
  "provenLifecycle": "turn-interruptible|post-compact|null",
  "ordinaryTurnContext": "<string | null>",
  "sampleNotice": "<string | null>",
  "daemonStderr": "<string | null>",
  "elapsedMs": 3200,
  "channelRoute": "unavailable|not-running|unproven|confirmed|null"
}
```

`failure` is `null` on success; `additionalContext` is the delivered proof on success and `null` on
failure. `provenLifecycle` names the lifecycle that proof was claimed at. `ordinaryTurnContext` is
what `UserPromptSubmit` delivered (equal to `additionalContext` for a `turn-interruptible` proof;
`null` if nothing or if the sample was not captured). `sampleNotice` accompanies a non-null `additionalContext` and says not to run
the commands in either delivered field. All three are `null` on failure. `channelRoute` is the workspace's channel route as above; it never affects `ok` or the exit
code.

If a zero-match monitor's run ends in an error that produces no report, the warning **MUST** still be
given: a `Warning: <warning>` line on stderr before `Error: <message>`, or a `warnings` array beside
`error` in the JSON object.

### Exit codes

`0` on **PASS**; `1` on any genuine **FAIL** (`no-change`, `no-files-matched`, `budget-exceeded`,
`daemon-died`, `delivery-empty`) or setup error (monitor not found/ambiguous, unknown source, boot
failure). A non-zero exit therefore always means the setup does **not** currently deliver.

### Non-goals

`verify` does not change runtime notify/debounce timing, and does not remove the manual recipe (kept
as a debug/host-agnostic appendix in the getting-started docs). It is not a substitute for `doctor`'s
static health checks — it proves the _dynamic_ delivery path the checks can't exercise.

---

## §17 Exit codes & diagnostics

### General conventions

| Condition                                                           | Exit code                                                                      | Output target                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- |
| Success                                                             | `0`                                                                            | —                                                   |
| Validation/argument error                                           | `1` (via `process.exitCode = 1`)                                               | stderr (text) or stdout (JSON `{ "error": "..." }`) |
| Nine manual socket commands: connection failed before request write | `1`, or `0` when a session/event command used the persisted store (issue #802) | stderr                                              |
| Nine manual socket commands: request written, no reply              | `3`                                                                            | stderr                                              |
| Unknown source / parse failure                                      | `1`                                                                            | stderr or JSON error                                |
| Placeholder command invoked                                         | `1`                                                                            | stderr                                              |

### Error output routing

The usual `reportError()` (`apps/cli/src/output.ts`) routing for commands that support `--format json` is:

- **JSON mode:** writes `{ "error": "<message>" }` to **stdout** (so JSON consumers get a consistent channel) and sets `process.exitCode = 1`.
- **Text mode:** writes `Error: <message>` to **stderr** and sets `process.exitCode = 1`.

For manual socket commands (`session open|close|list`, `events ack|list`, `hook claim`, and
`watch declare|cancel|list`), transport failures always use stderr text, even with `--format json`.
Before a request is written, `hook claim` and `watch declare|cancel|list` keep the existing
workspace-daemon remediation (exit 1); `session open|close|list` and `events ack|list` instead use
the workspace's persisted store, unless a guard in "In-process vs. socket commands" refuses it, in
which case they also exit 1 (issue #802).
After a request is written, a timeout, socket error or close without a reply exits 3:

Mutations print the following message. Action labels are `Session open`, `Session close`,
`Events ack`, `Hook claim`, `Watch declare`, and `Watch cancel`.

```text
<Action> outcome unknown: the daemon received the request but no reply arrived (<cause>). It may already have been applied, or may still be applied. Check with `<check command>` before running it again.
```

Reads print:

```text
Request to the AgentMon daemon at <socket> got no reply (<cause>); the daemon is running but did not answer.
```

The socket is the resolved target of the request, even if workspace coordination changes before
the failure is reported.

The inspection commands are `agentmonitors session list` for session mutations,
`agentmonitors events list --session <id> --unread` for acknowledgment,
`agentmonitors events list --session <id>` for claiming, and `agentmonitors watch list --session <id>` for
watch mutations. Each includes `--socket <path>` for the endpoint contacted by the mutation.
An absolute socket path stays as given. For a relative socket path, the check uses an absolute
spelling if it fits the Unix socket length limit. Otherwise, it first changes to the original
working directory and uses the original relative path.
These diagnostics never report that no daemon is running and never retry the request.

`monitor retry` also exits 3 for an unknown outcome, routing text errors to stderr and JSON
errors to stdout, with its scoped inspection commands (§6). Unanswered `monitor explain` and
`doctor` requests exit 1; in JSON mode their error appears on stdout.

### Commands that use `process.exitCode` (not `process.exit`)

Errors set `process.exitCode` (1 for failures, 3 for the unknown outcomes above) rather than calling `process.exit()`. This allows in-flight async operations and Node.js cleanup handlers to complete before the process terminates.

### Daemon socket timeout

`callDaemon()` defaults to a **2 000 ms timeout**. The `daemonAvailable()` ping uses a **500 ms timeout**. On timeout, the error message is: `Timed out waiting for AgentMon daemon at <socketPath>`.

### Commands with no error handling on `--format json`

`events ack` reports errors as text on stderr.

---

## §18 `post` — Send a message

**Status:** Current. Routes through the local daemon socket.

```text
agentmonitors post --session <id> [--socket <path>] [--key <string>] [--workspace <path>] [--require-ack]
                   [--resurface-after-ms <ms>] [--max-resurfaces <count>] <body>
```

Use `session list` to find the recipient's active lead session ID. The body must contain text
and is limited to 16,384 UTF-16 code units. On a successful reply, the command exits 0 and prints
the committed event ID to stdout. If the subsequent hook-state refresh fails, the same success
output and exit code apply, and stderr carries a warning. The core API and post IPC success result
include the event ID and an optional `hookStateRefreshError` string for that failure. A refresh warning requires
no repost. Command errors are reported on stderr with a nonzero exit code.

- `--key <string>` accepts a nonempty request key and defaults to a fresh key for each invocation.
  Reuse a key within the same workspace to recover the original ID. For example, repeating
  `agentmonitors post --session <id> --key release-check 'Check the release'` returns the same ID.
  The recipient, text and effective acknowledgement policy must match the original request.
  A conflicting reuse fails with a nonzero exit.
- `--workspace <path>` pins the request key to an exact registered workspace path. Use
  `--workspace ''` for the global scope. The default is the recipient's workspace at lookup time.
- `--require-ack` enables scheduled resurfacing.
- `--resurface-after-ms` accepts integers from 1 through 2,147,483,647 and defaults to 300,000.
- `--max-resurfaces` accepts integers from 0 through 100 and defaults to 2.

If the connection fails after sending the request, including a reply timeout, the command
retries once with the same key, workspace, and daemon endpoint. If it still cannot confirm the
result, it exits nonzero and prints the key, workspace, and socket on stderr. Retry the command
with those values to recover the ID. The CLI uses `messages.postScoped`, which requires a daemon
that supports workspace-pinned posts. The compiled CLI integration tests withhold a reply past
the IPC timeout and verify that moving the recipient to another workspace cannot duplicate the post.

Both timing options require `--require-ack`; without it the command exits 1 with an error naming the
option (_current_). Use `events list --session <id>` to inspect a post's
state and `events ack --session <id> --event-ids <event-id>` to acknowledge it. Use the same
`--socket` option for each command when targeting an explicit daemon. See
[002 §7.2](./002-runtime-delivery.md#72-direct-posts-and-required-acknowledgement-current) for the
delivery and acknowledgement lifecycle.

## Appendix A — Command inventory

| Command    | Subcommand | Transport                                                     | Status                                                                   |
| ---------- | ---------- | ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `init`     | —          | in-process                                                    | Fully implemented (bootstrap + scaffold)                                 |
| `validate` | —          | in-process                                                    | Fully implemented (full schema)                                          |
| `scan`     | —          | in-process                                                    | Fully implemented                                                        |
| `monitor`  | `test`     | in-process                                                    | Fully implemented                                                        |
| `monitor`  | `history`  | socket (with in-process fallback)                             | Fully implemented                                                        |
| `monitor`  | `explain`  | socket (with in-process fallback)                             | Fully implemented                                                        |
| `source`   | `list`     | in-process                                                    | Fully implemented                                                        |
| `source`   | `search`   | —                                                             | Placeholder / not implemented (NP3)                                      |
| `source`   | `install`  | —                                                             | Placeholder / not implemented (NP3)                                      |
| `source`   | `update`   | —                                                             | Placeholder / not implemented (NP3)                                      |
| `source`   | `remove`   | —                                                             | Placeholder / not implemented (NP3)                                      |
| `schema`   | `generate` | in-process                                                    | Fully implemented                                                        |
| `daemon`   | `once`     | in-process                                                    | Fully implemented                                                        |
| `daemon`   | `run`      | creates socket server                                         | Fully implemented (`--reap-after-ms` added)                              |
| `daemon`   | `status`   | socket (with in-process fallback)                             | Fully implemented                                                        |
| `daemon`   | `stop`     | socket                                                        | Fully implemented                                                        |
| `doctor`   | —          | socket (with in-process fallback)                             | Fully implemented                                                        |
| `verify`   | —          | supervised isolated daemon (or workspace daemon under a flag) | Fully implemented (§16)                                                  |
| `session`  | `open`     | socket                                                        | Fully implemented                                                        |
| `session`  | `close`    | socket                                                        | Fully implemented                                                        |
| `session`  | `list`     | socket                                                        | Fully implemented                                                        |
| `session`  | `start`    | in-process + socket (lazy boot)                               | Fully implemented                                                        |
| `session`  | `end`      | socket                                                        | Fully implemented                                                        |
| `post`     | —          | socket                                                        | Fully implemented                                                        |
| `events`   | `list`     | socket                                                        | Fully implemented                                                        |
| `events`   | `ack`      | socket                                                        | Fully implemented                                                        |
| `hook`     | `claim`    | socket                                                        | Fully implemented                                                        |
| `hook`     | `deliver`  | socket (always exits 0)                                       | Fully implemented                                                        |
| `channel`  | `serve`    | stdio MCP server + socket                                     | Two-way (push + `agentmon_ack`)                                          |
| `snapshot` | —          | daemon (read-only)                                            | **Target** (§14.1, [007 §3.1](./007-agent-facing-interaction.md))        |
| `diff`     | —          | daemon (read-only)                                            | **Target** (§14.2, [007 §3.2](./007-agent-facing-interaction.md))        |
| `summary`  | —          | daemon (read-only)                                            | **Target** (§14.3, [007 §3.3](./007-agent-facing-interaction.md))        |
| `watch`    | (declare)  | daemon (declaration-only)                                     | Fully implemented (§14.4, [007 §4](./007-agent-facing-interaction.md))   |
| `watch`    | `list`     | daemon (read-only)                                            | Fully implemented (§14.4, [007 §4](./007-agent-facing-interaction.md))   |
| `watch`    | `cancel`   | daemon                                                        | Fully implemented (§14.4, [007 §4.4](./007-agent-facing-interaction.md)) |
| `inspect`  | —          | daemon (read-only)                                            | **Target** (§14.5, [007 §5](./007-agent-facing-interaction.md))          |

### Daemon request admission errors

Socket-backed commands obey [002 §10.4](./002-runtime-delivery.md#104-ipc-wire-protocol):
at most 1 MiB before the newline, 1,000 entries per array or record, 10,000 total
values, and depth 32. Callers issuing bulk requests must keep each request within
these budgets. The wire response carries `INPUT_LIMIT_EXCEEDED`; the CLI surfaces
the daemon's error as an application error, not an unavailable-daemon fallback.
The rejected request performs no runtime operation, and other sessions remain usable.
