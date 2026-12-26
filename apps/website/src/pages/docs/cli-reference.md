---
title: CLI Reference
description: Every agentmonitors command — synopsis, key flags, an example, and output-format notes. Verified against the built CLI's --help output.
---

# CLI Reference

The binary is `agentmonitors` ("Durable observation and event delivery for AI agents"). This page
is a quick-scan reference card — synopsis, key flags, and a runnable example per command. It is
not the contract: for full behavior, exit codes, and JSON shapes see
[spec 005 — CLI Reference](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/005-cli-reference.md)
(this page was built from that spec's current revision). New to the CLI? Start with
[Getting Started](/docs/getting-started).

Every command also has its own `--help`, which always reflects the installed version:

```bash
agentmonitors <command> --help
```

## Output formats (`--format`)

Structured-output commands (`events list`, `scan`, `monitor history`, `monitor explain`, and
`source list`) support three values:

| Value  | Description                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------ |
| `toon` | Compact TOON encoding, optimized for agent context windows.                                      |
| `json` | `JSON.stringify(value, null, 2)` — stable, byte-for-byte unchanged for existing JSON consumers.   |
| `text` | Human-readable columnar/plain text for interactive terminal use.                                 |

When `--format` is omitted on those commands, the CLI auto-detects: an agentic TUI (Claude Code,
Gemini CLI, etc.) gets `toon`; an interactive human terminal gets `text`. An explicit
`--format` always wins. Commands with a fixed `text`/`json` pair (no `toon`) default to `text`
unless noted otherwise below.

## Transport: in-process vs. daemon socket

Some commands run entirely in-process against the filesystem and/or local SQLite database
(`init`, `validate`, `scan`, `monitor test`, `source list`, `schema generate`,
`daemon once`, `doctor`). Others round-trip the daemon over a Unix domain socket
(`daemon run/status/stop`, `session *`, `events *`, `hook *`, `post`, `watch *`). `monitor history` and
`monitor explain` are socket-first but fall back to reading persisted state in-process when no
daemon is reachable. See
[Where the socket and database live](#where-the-socket-and-database-live) for how a command finds
the daemon, and [Troubleshooting](/docs/troubleshooting) ("Which session ID do I use") for the
session-id distinction.

## Where the socket and database live

In a workspace with monitoring enabled (`.claude/agentmonitors.local.md` has `enabled: true`), each
workspace has its own daemon:

| File     | Default location                                                  |
| -------- | ----------------------------------------------------------------- |
| Socket   | `~/.local/share/agentmonitors/workspaces/<hash>/agentmonitors.sock` |
| Database | `~/.local/share/agentmonitors/workspaces/<hash>/inbox.db`           |

`<hash>` is derived from the workspace path. `agentmonitors doctor` prints the socket and database
it selected, and `agentmonitors daemon status` prints the socket.

Outside an enabled workspace, the defaults are `~/.local/share/agentmonitors/agentmonitors.sock` and
`~/.local/share/agentmonitors/inbox.db`. With `AGENTMONITORS_DB` set, this default socket sits in
the database's directory.

**Long socket paths.** Unix sockets limit path length. A socket path longer than 100 characters is
replaced by `/tmp/agentmonitors-<uid>/agentmonitors-<hash>.sock`, in a directory only your user can
open. A path given with `--socket` prints a warning when it is replaced.

**Overrides**, highest priority first:

| What     | Overrides                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------------- |
| Socket   | `--socket <path>`, then `AGENTMONITORS_SOCKET`, then `socket:` in `.claude/agentmonitors.local.md`      |
| Database | `AGENTMONITORS_DB`, then `db:` in `.claude/agentmonitors.local.md` (enabled workspaces only)            |

`XDG_DATA_HOME` replaces `~/.local/share` in the per-workspace locations. It does not move the
default database used outside an enabled workspace.

Two commands order the socket differently. `session start`/`end` prefer the workspace's `socket:`
value, so hook-driven sessions and manual commands reach the same daemon. `channel serve` uses an
enabled workspace's socket ahead of `AGENTMONITORS_SOCKET`.

---

## `init` — bootstrap the project, or scaffold a monitor

```bash
agentmonitors init [name] [options]
```

With no `[name]`, `init` runs the **bootstrap** form: enables the project, fixes `.gitignore`,
optionally scaffolds a first monitor, validates it, and prints next steps. With `[name]`, it runs
the **scaffold** form: creates one `MONITOR.md`.

| Flag                | Default            | Description                                                              |
| ------------------- | ------------------ | ------------------------------------------------------------------------ |
| `[name]`            | —                  | Monitor name (kebab-case). Omit to bootstrap the whole project instead.  |
| `--dir <dir>`       | `.claude/monitors` | Base directory for monitors                                              |
| `--host <host>`     | —                  | Install workspace hooks for this host: `codex`                           |
| `--type <type>`     | `file-fingerprint` | `file-fingerprint`, `api-poll`, `command-poll`, `schedule`, `incoming-changes`, or the presets `pr-review` (PRs awaiting your review) and `my-prs` (changes on your own PRs) |
| `--enable-only`     | —                  | Bootstrap only: enable the project and fix `.gitignore`, then stop       |
| `--yes`             | —                  | Bootstrap non-interactively: accept defaults, scaffold a starter monitor |
| `--name <name>`     | from `[name]`      | Scaffold only: the frontmatter `name:`                                   |
| `--urgency <level>` | the type's default | Scaffold only: `low`, `normal`, `high`                                   |
| `--glob <pattern>`  | —                  | Scaffold only, repeatable: `watch.globs` (`file-fingerprint`) or `watch.paths` (`incoming-changes`) |
| `--command <token>` | —                  | Scaffold only, repeatable: `watch.command` for `command-poll`, one argv token per flag |

No `--format` flag — output is always human-readable text.

```bash
agentmonitors init --yes           # one-shot project bootstrap, no prompts
agentmonitors init my-monitor      # scaffold a single file-fingerprint monitor
agentmonitors init src --glob 'src/**/*.ts' --urgency high --name 'Source files'
agentmonitors init status --type command-poll --command git --command status
```

## `validate` — validate `MONITOR.md` files

```bash
agentmonitors validate [path] [options]
```

| Flag                 | Default            | Description                          |
| --------------------- | ------------------ | ------------------------------------- |
| `[path]`               | `.claude/monitors` | Directory to validate                 |
| `--format <format>`   | `text`              | `text`, `json`                        |

```bash
agentmonitors validate .claude/monitors --format json
```

Checks every monitor's `watch` config against its source's full JSON Schema and rejects duplicate
monitor IDs. Exits `1` if any monitor is invalid.

## `scan` — discover and summarize monitors

```bash
agentmonitors scan [dir] [options]
```

| Flag                 | Default            | Description                          |
| --------------------- | ------------------ | ------------------------------------- |
| `[dir]`                | `.claude/monitors` | Directory to scan                     |
| `--format <format>`   | auto-detect         | `toon`, `json`, `text`                |

```bash
agentmonitors scan .claude/monitors
```

Lists the monitors and applies the same definition checks as `validate`, including the source name
and the `watch` schema. Exits `1` when a file fails those checks or two monitors share an id, and
when the directory is missing or is not a directory. Otherwise exits `0`, including with zero
monitors.

---

## `monitor` — test and diagnose a single monitor

### `monitor test` — dry-run an observation source

```bash
agentmonitors monitor test <path> [options]
```

| Flag                 | Default | Description                        |
| --------------------- | ------- | ------------------------------------ |
| `<path>`               | —        | Path to a single `MONITOR.md` file  |
| `--format <format>`   | `text`   | `text`, `json`                      |

```bash
agentmonitors monitor test .claude/monitors/watch-src/MONITOR.md
```

Runs a live observation cycle without writing to the database. For stateful sources, automatically
runs a second observation after 100 ms to demonstrate change detection. In-process, no daemon
required.

For a `schedule` monitor with a cron it also prints the cron, timezone, next fire time and whether
it is due now, and reports no observation when it is not due (`--ignore-schedule` runs the source
anyway as a preview).

### `monitor history` — observation audit trail

```bash
agentmonitors monitor history [monitorId] [--socket <path>] [--limit <n>] [--format <toon|text|json>]
```

| Flag              | Default        | Description                    |
| ------------------ | -------------- | -------------------------------- |
| `[monitorId]`       | —               | Filter to a single monitor id  |
| `--limit <n>`      | `50`            | Maximum rows (newest first)     |
| `--format`         | auto-detect     | `toon`, `text`, `json`          |

```bash
agentmonitors monitor history watch-src --limit 10
```

Each row reports one of `triggered`, `suppressed`, `no-change`, `no-files-matched`, `errored`, or
`rebaselined`. Socket-first with an in-process fallback to persisted state when no daemon is
reachable — the text output is prefixed with a "No daemon running" banner in that case.

### `monitor explain` — pipeline diagnosis

```bash
agentmonitors monitor explain <monitorId> [--dir <path>] [--workspace <path>] [--socket <path>] [--history-limit <n>] [--event-limit <n>] [--format <toon|text|json>]
```

| Flag                  | Default             | Description                              |
| ----------------------- | ------------------- | ------------------------------------------ |
| `<monitorId>`            | —                    | Monitor id to diagnose                    |
| `--dir <path>`          | `.claude/monitors`   | Directory containing monitor definitions  |
| `--workspace <path>`    | current working dir | Workspace path used for session projection |
| `--history-limit <n>`   | `10`                 | Observation history rows included         |
| `--event-limit <n>`     | `10`                 | Materialized event rows included          |
| `--format`              | auto-detect          | `toon`, `text`, `json`                    |

```bash
agentmonitors monitor explain watch-src --format text
```

Answers "why didn't my monitor fire?" by walking six pipeline stages (definition → scheduling →
observation → notify → materialization → delivery) and naming the one where the signal actually
stopped. See [Troubleshooting](/docs/troubleshooting) ("My monitor never fires") for a worked
example. Socket-first with the same no-daemon in-process fallback as `monitor history`.

---

## `source` — manage observation source plugins

### `source list`

```bash
agentmonitors source list [--format <format>]
```

| Flag                 | Default     | Description             |
| --------------------- | ----------- | -------------------------- |
| `--format <format>`  | auto-detect | `toon`, `json`, `text`   |

```bash
agentmonitors source list --format json
```

Lists the sources registered by `registerCoreSources()`: `file-fingerprint`, `api-poll`,
`command-poll`, `schedule`, `incoming-changes`.

### `source search` / `install` / `update` / `remove` — not yet implemented

```bash
agentmonitors source search [query]
agentmonitors source install <name>
agentmonitors source update [name]
agentmonitors source remove <name>
```

These are placeholders: each prints a `[not yet implemented]` message to stderr and exits `1`.
`source search` and `source install` additionally name the manual workaround
(`pnpm add --prefix ~/.config/agentmonitors <package-name>`); `update` and `remove` do not.

---

## `schema` — JSON Schema management

### `schema generate`

```bash
agentmonitors schema generate [-o <file>]
```

| Flag                  | Default | Description                                    |
| ----------------------- | ------- | ------------------------------------------------- |
| `-o, --output <file>`  | —        | Write schema to file; omit to print to stdout    |

```bash
agentmonitors schema generate -o monitor.schema.json
```

Generates a combined JSON Schema from every registered source, pretty-printed. No `--format` flag.

---

## `daemon` — runtime loop management

### `daemon once` — single in-process tick

```bash
agentmonitors daemon once [monitorsDir] [options]
```

| Flag                  | Default            | Description                             |
| ----------------------- | ------------------- | ------------------------------------------ |
| `[monitorsDir]`          | `.claude/monitors`  | Directory containing `MONITOR.md` files  |
| `--workspace <path>`    | `process.cwd()`      | Workspace path for session projection    |
| `--format <format>`    | `text`               | `text`, `json`                           |
| `--force`               | off                  | Check every monitor even if not due, and release held debounce batches (for testing) |

```bash
agentmonitors daemon once .claude/monitors
```

Runs `createRuntime().tick()` directly — **no socket is contacted**, even though it lives under
`daemon`. Useful in CI or scripts where a long-running daemon isn't wanted.

### `daemon run` — continuous loop

```bash
agentmonitors daemon run [monitorsDir] [options]
```

| Flag                    | Default            | Description                                                                |
| ------------------------- | ------------------- | ------------------------------------------------------------------------------ |
| `[monitorsDir]`            | `.claude/monitors`  | Directory containing `MONITOR.md` files                                    |
| `--workspace <path>`      | `process.cwd()`      | Workspace path for session projection                                        |
| `--poll-ms <ms>`          | `30000`              | Loop-wake cadence; per-monitor observation is still gated by its own schedule |
| `--socket <path>`         | resolved default     | Unix domain socket path                                                       |
| `--reap-after-ms <ms>`    | `300000`             | Idle interval in whole milliseconds from `0` to `2,147,483,647` inclusive. `0` disables idle reaping. |
| `--detach`                | off                 | Run in the background and return, printing pid, socket and log path        |
| `--log <path>`            | `daemon.log` in the workspace data directory | With `--detach`, append daemon output here |

```bash
agentmonitors daemon run --poll-ms 5000
agentmonitors daemon run --detach --reap-after-ms 0   # stays up with no session open
```

Starts a Unix socket server and polls `runtime.tick()`. Refuses to start if another daemon is
already listening on the resolved socket. `SIGINT`/`SIGTERM` trigger a graceful stop. To keep a
daemon running under systemd or launchd, see [Persistent daemon](/docs/persistent-daemon).

An active session or an attached channel resets the idle interval. Even after the last session
closes, a channel that keeps refreshing its heartbeat keeps the daemon running. If that heartbeat
is removed, any protection already granted still applies. With idle reaping enabled, the daemon
stops on the first successful reap check after both the required idle interval and any channel
protection deadline have elapsed. That deadline includes 40 seconds of grace after the heartbeat
lease, which is capped at 90 seconds. Until a session registers, the required idle interval is
at least 10 seconds.

### `daemon status`

```bash
agentmonitors daemon status [options]
```

| Flag                  | Default          | Description                          |
| ----------------------- | ----------------- | ---------------------------------------- |
| `--socket <path>`      | resolved default   | Unix domain socket path                |
| `--format <format>`    | `text`             | `text`, `json`                        |

```bash
agentmonitors daemon status --format json
```

Queries via the socket when reachable; otherwise falls back to reading the local database
in-process.

### `daemon stop`

```bash
agentmonitors daemon stop [--socket <path>]
```

```bash
agentmonitors daemon stop
```

Sends a `stop` message over the socket. No `--format` flag.

---

## `doctor` — unified workspace health check

```bash
agentmonitors doctor [--dir <path>] [--workspace <path>] [--socket <path>] [--format <text|json>]
```

| Flag                  | Default                        | Description                                                |
| ----------------------- | ------------------------------- | ------------------------------------------------------------ |
| `--dir <path>`          | `<workspace>/.claude/monitors`  | Directory containing monitor definitions                    |
| `--workspace <path>`   | current working dir             | Workspace to diagnose                                       |
| `--socket <path>`      | resolved default                 | Only used for the `daemon-reachable` ping                    |
| `--format <format>`    | `text`                           | `text`, `json`                                               |

```bash
agentmonitors doctor --format json
```

Answers "is my monitoring working, and if not, where?" in one command: `project-enabled` →
`monitors-directory` → `monitors-valid` → `daemon-reachable` → `lead-session` → one
`monitor:<id>` rollup line per discovered monitor. Diagnoses only — never mutates state, and
never needs a running daemon (it reads the persisted store directly; the socket is used only for
the reachability ping). Exits `0` only when every check passes.

---

## `verify` — prove a monitor delivers end-to-end

```bash
agentmonitors verify [monitor] [--dir <path>] [--workspace <path>]
                     [--manual | --trigger-cmd <shell>]
                     [--use-workspace-daemon] [--timeout-ms <ms>] [--format <text|json>]
```

| Flag                     | Default                        | Description                                                       |
| ------------------------ | ------------------------------ | ----------------------------------------------------------------- |
| `[monitor]`              | the only monitor, if exactly 1 | Monitor id to verify                                              |
| `--dir <path>`           | `<workspace>/.claude/monitors` | Directory containing monitor definitions                          |
| `--workspace <path>`     | current working dir            | Workspace path                                                    |
| `--manual`               | off                            | Wait while you make the change yourself (does not read stdin)     |
| `--trigger-cmd <shell>`  | off                            | Run this command to cause the change; its effects are not undone  |
| `--use-workspace-daemon` | off                            | Use the workspace daemon and leave it running                     |
| `--timeout-ms <ms>`      | derived from the monitor       | Detection budget after the trigger                                |
| `--format <format>`      | `text`                         | `text`, `json`                                                    |

```bash
agentmonitors verify config-watch
```

Boots a temporary daemon, registers a throwaway session, causes a change, and confirms that it is
delivered. Only `file-fingerprint` monitors can be triggered automatically; for other sources use
`--trigger-cmd` or `--manual`. Because the daemon is isolated by default, your workspace's own
history is unchanged. Prints **PASS** with the delivered text, or **FAIL** naming the stage that
failed, and exits non-zero on failure.

---

## `session` — manage agent sessions

All subcommands route through the daemon socket except `start`/`end`, which lazy-boot the daemon.

### `session open`

```bash
agentmonitors session open --host-session-id <id> [options]
```

| Flag                       | Default          | Description                          |
| ---------------------------- | ----------------- | ---------------------------------------- |
| `--host-session-id <id>`    | required           | Host session id from the integrating runtime |
| `--workspace <path>`        | `process.cwd()`    | Workspace path for the session          |
| `--socket <path>`           | resolved default    | Unix domain socket path                 |
| `--agent-identity <id>`     | —                   | Explicit AgentMon agent identity        |
| `--hook-state-path <path>`  | —                   | Override hook-state file path           |
| `--role <role>`             | `lead`              | `lead`, `subagent`                      |
| `--format <format>`         | `text`              | `text`, `json`, `id`                    |

```bash
agentmonitors session open --host-session-id claude-abc123
```

`--format id` prints just the bare session id — no JSON parsing needed to pull it out of a
verification script.

### `session close`

```bash
agentmonitors session close <sessionId> [options]
```

```bash
agentmonitors session close 01hz3k9x2pabcdefg
```

### `session list`

```bash
agentmonitors session list [options]
```

```bash
agentmonitors session list --format text
```

### `session start` — lazy-boot daemon and register session

```bash
agentmonitors session start
```

No flags. Designed to run as a Claude Code **`SessionStart`** hook: reads its context from the
**hook JSON payload on stdin** (`session_id`, `cwd`) — there is no `CLAUDE_CODE_SESSION_ID`
environment variable. Boots the daemon if none is listening, opens a session, and — on a
compact-resume with unread events — emits the recap `SessionStart` hook JSON.

```bash
printf '{"session_id":"claude-abc123","cwd":"%s","hook_event_name":"SessionStart"}' "$PWD" \
  | agentmonitors session start
```

### `session end` — deregister session

```bash
agentmonitors session end
```

No flags; same stdin hook payload as `session start`. Designed as a **`SessionEnd`** hook
(`hook_event_name: "SessionEnd"`).

```bash
printf '{"session_id":"claude-abc123","cwd":"%s"}' "$PWD" | agentmonitors session end
```

---

## `events` — query or acknowledge runtime events

Use `events list` to read what the workspace's monitors found. Use
`events list --session <id> --unread` and `events ack --session <id>` to review and acknowledge a
session's pending deliveries. Get the session ID from `agentmonitors session list`.
After upgrading, rows from the retired `InboxService` API are available in SQLite with
`SELECT * FROM legacy_inbox_items;`.

### `events list`

```bash
agentmonitors events list [--session <id>] [options]
```

Without `--session`, lists every event the workspace's monitors have produced, newest first. This is
read-only and needs no agent session, so a cron job, shell user or CI step can see what
`daemon once` found. It shows and changes no delivery state (unread, claimed, acknowledged), because
that is per session.

With `--session <id>`, lists the events projected into that session, with its delivery state.

Both work with or without a running daemon.

| Flag                  | Default            | Description                                              |
| --------------------- | ------------------ | -------------------------------------------------------- |
| `--session <id>`      | —                  | AgentMon session id; lists that session's events         |
| `--workspace <path>`  | current directory  | Workspace to read (`$CLAUDE_PROJECT_DIR` wins if set)    |
| `--socket <path>`     | resolved default   | Unix domain socket path                                  |
| `--monitor <id>`      | —                  | Filter by monitor id                                     |
| `--urgency <urgency>` | —                  | `low`, `normal`, `high`                                  |
| `--tag <tag>`         | `[]`               | Repeatable — `--tag foo --tag bar`                       |
| `--scope <pairs>`     | —                  | `key=value,key2=value2`                                  |
| `--since <iso>`       | —                  | Only events created after this ISO-8601 date or time     |
| `--limit <n>`         | —                  | Only the newest `n` events                               |
| `--unread`            | —                  | Only unread events (needs `--session`)                   |
| `--since-baseline`    | —                  | Only events since the session baseline (needs `--session`) |
| `--format <format>`   | auto-detect        | `toon`, `json`, `text`, `id`                             |

```bash
# What did my monitors find?
agentmonitors daemon once
agentmonitors events list --since 2026-01-01 --limit 20

# What does this session still have to handle?
agentmonitors events list --session 01hz3k9x2pabcdefg --unread
```

### `events ack`

```bash
agentmonitors events ack --session <id> [options]
```

| Flag                  | Default          | Description                                       |
| ----------------------- | ----------------- | ---------------------------------------------------- |
| `--session <id>`       | required            | AgentMon session id                                |
| `--socket <path>`      | resolved default     | Unix domain socket path                             |
| `--workspace <path>`   | `$CLAUDE_PROJECT_DIR`, else current dir | Workspace whose daemon or persisted store holds the session |
| `--event-ids <ids>`    | —                    | Comma-separated event ids; omit to ack all unread   |

```bash
agentmonitors events ack --session 01hz3k9x2pabcdefg
```

No `--format` flag — errors always go to stderr.

Omitting `--event-ids` acknowledges every unread event for the session **except** any still
leased by in-flight delivery pushes (for example, channel messages that are still being
surfaced) — those rows are left unread so they can still be redelivered, and each becomes
eligible for a future no-`--event-ids` ack once its push resolves.

---

## `hook` — claim hook-delivery payloads

### `hook claim`

```bash
agentmonitors hook claim --session <id> --lifecycle <lifecycle> [options]
```

| Flag                       | Default          | Description                                                 |
| ------------------------------ | ----------------- | ----------------------------------------------------------------- |
| `--session <id>`              | required            | AgentMon session id                                              |
| `--lifecycle <lifecycle>`     | required            | `turn-interruptible`, `turn-idle`, `post-compact`               |
| `--socket <path>`             | resolved default     | Unix domain socket path                                          |
| `--format <format>`           | **`json`**           | `text`, `json` — the only command whose default is `json`       |

```bash
agentmonitors hook claim --session 01hz3k9x2pabcdefg --lifecycle turn-interruptible
```

### `hook deliver`

```bash
agentmonitors hook deliver [--lifecycle <lifecycle>] [--format <format>] [--socket <path>] [--debug]
```

| Flag                       | Default            | Description                                                                |
| ------------------------------ | -------------------- | -------------------------------------------------------------------------------- |
| `--host <host>`               | `claude`               | `claude` or `codex`                                                                 |
| `--lifecycle <lifecycle>`     | derived from payload   | Optional override: `turn-interruptible`, `turn-idle`, `post-compact`            |
| `--format <format>`           | hook wire JSON         | `json` emits compact Claude Code hook JSON; `text` emits only `additionalContext` |
| `--socket <path>`             | from `.local.md`       | Override daemon socket path                                                     |
| `--debug`                     | `false`                | Write a step-by-step diagnosis to **stderr**; stdout is byte-identical to a non-`--debug` run |

```bash
printf '{"session_id":"claude-abc123","cwd":"%s","hook_event_name":"UserPromptSubmit"}' "$PWD" \
  | agentmonitors hook deliver
```

Designed to run as a Claude Code lifecycle hook. Reads the hook payload as JSON on **stdin**
(never env vars). **Always exits 0** — an internal error is swallowed rather than blocking the
agent's turn. See [Troubleshooting](/docs/troubleshooting) ("It fired but my agent wasn't told")
for how to interpret its output.

**Diagnosing empty output:** run the same payload with `--debug` appended. Empty stdout + exit 0
means either nothing is pending or the invocation is misconfigured — indistinguishable without
`--debug`, which writes the difference to stderr (session resolution, workspace/socket state,
pending-event counts by urgency, and *why* anything isn't deliverable yet: `settle-window`,
`no-new-work`, `reserved-in-flight`, or `deferred-by-cap`). Stdout never changes:

```bash
printf '{"session_id":"claude-abc123","cwd":"%s","hook_event_name":"UserPromptSubmit"}' "$PWD" \
  | agentmonitors hook deliver --debug
```

---

### `hook session-start` / `session-end` / `pre-compact` / `post-compact`

```bash
agentmonitors hook session-start [--host <claude|codex>]
```

The other commands the Codex hooks run. `session-start` and `session-end` take the same stdin
payload as `session start` and `session end`; `pre-compact` and `post-compact` print nothing. See
[Build a host integration](/docs/build-a-host-integration) for payloads and output shapes.

---

## `channel` — Claude Code channel server

### `channel serve`

```bash
agentmonitors channel serve [--socket <path>] [--poll-ms <ms>] [--host-session-id <id>] [--workspace <path>]
```

| Flag                       | Default                    | Description                                |
| ------------------------------ | ---------------------------- | ------------------------------------------------ |
| `--socket <path>`             | resolved default               | Daemon Unix domain socket path                   |
| `--poll-ms <ms>`              | `3000`                         | Delivery poll interval in milliseconds           |
| `--host-session-id <id>`      | `$CLAUDE_CODE_SESSION_ID`      | Host session id                                  |
| `--workspace <path>`          | `$CLAUDE_PROJECT_DIR`          | Workspace path                                   |

```bash
agentmonitors channel serve
```

Runs AgentMon as an MCP server over stdio, pushing pending turn-interruptible deliveries into the
session and exposing an `agentmon_ack` tool. No `--format` flag — the stdio channel is the
transport; stdout carries only the MCP JSON-RPC frames (no human-readable output). Intended to be spawned by Claude Code via a channel
plugin, not run by hand. See
[Agent integration & delivery](/docs/agent-integration) for the hooks-only vs. MCP tradeoffs.

---

## `post` — send a message to a session

```bash
agentmonitors post --session <id> [options] <body>
```

| Flag                        | Default                 | Description                                                                 |
| --------------------------- | ----------------------- | --------------------------------------------------------------------------- |
| `--session <id>`            | required                | Recipient's AgentMon session id (see `session list`)                        |
| `--key <string>`            | generated               | Request key; reusing it in the same workspace returns the original event id |
| `--socket <path>`           | resolved default        | Daemon Unix domain socket path                                              |
| `--workspace <path>`        | recipient's workspace   | Registered workspace that scopes the key (`''` for global scope)            |
| `--require-ack`             | off                     | Offer the message again until acknowledged or the budget is spent           |
| `--resurface-after-ms <ms>` | `300000`                | Time between a delivery and the next offer (needs `--require-ack`)          |
| `--max-resurfaces <count>`  | `2`                     | Re-offers (0–100) before `needs-attention` (needs `--require-ack`)          |

```bash
agentmonitors post --session <session-id> 'Check the release notes before tagging.'
```

Prints the event id. The daemon must be running and the recipient must be an active lead session.
The message is delivered at the next turn boundary or in a post-compaction recap. Inspect it with
`events list` and acknowledge it with `events ack`.

---

## `watch` — declare a session-scoped monitor

An ephemeral monitor runs on the same pipeline as a `MONITOR.md` monitor, delivers only to the
declaring session, and is removed when that session ends.

### `watch declare`

```bash
agentmonitors watch declare <source> --session <id> --scope <spec> [options]
```

`declare` is the default, so `agentmonitors watch <source> ...` is equivalent.

| Flag                    | Default          | Description                                                        |
| ----------------------- | ---------------- | ------------------------------------------------------------------ |
| `--session <id>`        | required         | Declaring AgentMon session id (a lead session)                     |
| `--scope <spec>`        | required         | The source's `watch` config: `key=value,...` or a JSON object      |
| `--urgency <band>`      | `normal`         | Urgency level or band, e.g. `high` or `normal..high`               |
| `--instruction <text>`  | —                | Handling guidance delivered when the monitor fires                 |
| `--display-name <name>` | —                | Human-readable name                                                |
| `--socket <path>`       | resolved default | Daemon Unix domain socket path                                     |
| `--format <format>`     | `text`           | `text` or `json`                                                   |

```bash
agentmonitors watch declare file-fingerprint --session <session-id> \
  --scope '{"globs":["docs/**/*.md"]}' --instruction 'Tell me when the docs change.'
```

Use the JSON form for lists and nested values. There is no separate cadence flag.

### `watch list`

```bash
agentmonitors watch list --session <id> [--socket <path>] [--format text|json]
```

Lists the session's active ephemeral monitors.

### `watch cancel`

```bash
agentmonitors watch cancel <ephemeralId> --session <id> [--socket <path>] [--format text|json]
```

Removes an ephemeral monitor immediately. Only the declaring session can cancel it.

---

## Planned: agent-facing verbs (not yet shipped)

Spec 005 §14 also defines `snapshot`, `diff`, `summary`, and `inspect`, which would let an agent
read stored snapshots, diffs, and signal state. **These four do not exist in the CLI today.** See
[005-cli-reference.md](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/005-cli-reference.md)
§14 and [spec 007](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/007-agent-facing-interaction.md)
for the target contract.

---

## Exit codes

| Condition                           | Exit code | Output target                                        |
| -------------------------------------- | ----------- | -------------------------------------------------------- |
| Success                               | `0`          | —                                                        |
| Validation/argument error             | `1`          | stderr (text) or stdout (`{ "error": "..." }` in JSON) |
| Daemon socket unavailable / timeout   | `1`          | stderr                                                   |
| Unknown source / parse failure        | `1`          | stderr or JSON error                                     |
| Placeholder command invoked           | `1`          | stderr                                                   |

`hook deliver` is the one exception — it **always** exits `0` so a delivery-check failure can
never block a Claude Code tool call. All other commands set `process.exitCode = 1` rather than
calling `process.exit(1)`, so in-flight async work and cleanup handlers still complete. The daemon
socket timeout is 2000 ms (`callDaemon()`); the reachability ping (`doctor`'s
`daemon-reachable` check, `daemon status`) uses 500 ms.

## Next steps

- [Getting Started](/docs/getting-started) — install, scaffold, validate, and run your first tick
- [Troubleshooting](/docs/troubleshooting) — symptom-first fixes when a monitor doesn't fire or
  doesn't notify
- [Agent integration & delivery](/docs/agent-integration) — how hooks and the optional MCP channel
  deliver into a session
- [Authoring monitors](/docs/authoring-monitors) — all sources, urgency levels, notify strategies
