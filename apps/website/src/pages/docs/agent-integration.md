---
title: Agent Integration & Delivery
description: How a durable event actually reaches an agent session — hooks, the optional MCP channel, urgency timing, and running fully without MCP in restricted environments.
---

# Agent Integration & Delivery

[Core Concepts](/docs/concepts) covers how a monitor becomes a durable event. This page covers the
**last hop**: how that already-materialized event gets in front of an agent — the delivery
_transports_, exactly when each urgency level is surfaced, what the Claude Code plugin wires up
automatically, and — importantly for restricted corporate environments — that none of it requires
an MCP server.

## How delivery reaches a session

Once a monitor fires, the runtime turns the observation into a durable `monitor_events` row and
**projects** it into every matching **lead** session for that workspace (subagent sessions are
tracked but don't receive automatic deliveries). From there, delivery happens at one of three
**lifecycle points** — moments in the agent's turn where a transport can hand it pending work:

```
event materialized ──▶ projected into lead session(s) ──▶ delivery lifecycle point
                                                                 │
                                            ┌────────────────────┴────────────────────┐
                                            ▼                                          ▼
                                   hook-state transport                     MCP channel (optional)
                                   — the default, always available          — additive, never required
```

| Delivery lifecycle    | Fires at                                          |
| ---------------------- | -------------------------------------------------- |
| `turn-interruptible`   | Mid-session, at the next prompt/tool-use boundary |
| `turn-idle`            | After the current agent turn finishes             |
| `post-compact`         | Session start, as a recap of unread events        |

The plugin's hooks and the Codex hooks don't call `turn-idle`, so through hooks `low` events reach
the agent only in a recap. A host of your own can call it: see
[Build a host integration](/docs/build-a-host-integration).

Claiming a delivery marks the underlying events **claimed** — it does not **acknowledge** them.
Acknowledgement (`agentmonitors events ack --session <id>`, or the MCP `agentmon_ack` tool) is
always a separate, explicit step, so a claimed-but-unhandled event stays discoverable.

_Governing spec: [`docs/specs/002-runtime-delivery.md`](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/002-runtime-delivery.md)
§6 (session projection), §7 (unread/claimed/acknowledged), §9 (delivery lifecycles)._

## Urgency: what's surfaced, and when

`urgency` (set in a monitor's frontmatter — see [Authoring monitors](/docs/authoring-monitors))
decides which lifecycle a monitor's events surface at, and how much detail is included:

| Urgency   | Surfaces at            | Timing                                                              | What's included                                             |
| --------- | ----------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| `high`    | `turn-interruptible`   | After a **15 s settle window** — not instant                          | The concrete events: titles, summaries, and full body text  |
| `normal`  | `turn-interruptible`   | **Coalesced**: one reminder per batch of new events | A reminder only — no per-event detail — naming the exact action to take next: on the hook transport, running `agentmonitors events list` and then `events ack` with the ids you handled; on the channel transport, listing the unread events and then calling the `agentmon_ack` tool with their ids |
| `low`     | `turn-idle`            | **Coalesced**: one reminder per batch of new events | The same reminder as `normal` — no per-event detail |

Regardless of urgency, **every unread event is recapped at `post-compact`** (session start, after
a context compaction) with up to the 10 most recent events shown in full — titles, summaries, and
body text. This is the safety net: nothing that settles while an agent is away goes unseen forever.

The reminder-vs-detail split for `normal`/`low` matters in practice: each batch of new `normal`
(or `low`) events produces one coalesced reminder, self-sufficient and naming the exact next action
for its transport. A change that arrives after that reminder produces a new one at the next eligible
lifecycle, whether or not the earlier events were acknowledged. With no new events, nothing is
repeated until an unacknowledged claim expires (below). The agent still has to go look — `agentmonitors events list --session <id> --unread` on
the hook transport — to see what changed; the reminder never carries per-event detail. Only `high`
urgency injects the actual event content directly into the turn.

**Every delivery needs an explicit ack.** Claiming a delivery (a reminder, a `high` delivery, or a
recap) marks its events **claimed**, not **acknowledged**. They stay unread until you run
`agentmonitors events ack` (or call the `agentmon_ack` tool). A claim that is not acknowledged
expires after 30 minutes by default, after which the events are pending and delivered again.
`high` and recap deliveries carry their own acknowledge instruction naming the exact ids they just
showed you (e.g. `agentmonitors events ack --session <id> --event-ids <id1>,<id2>`).

_Governing spec: 002 §7.1 (claim expiry), §9.1 (high), §9.2 (normal), §9.3 (low), §9.4 (recap)._

## What the Claude Code plugin automates (hooks)

Installing the `agentmonitors` Claude Code plugin wires the CLI into three lifecycle hooks — this
is the **hook-state transport**, the portable default that has no dependency beyond Claude Code's
own hook mechanism:

| Hook event         | Command                       | Purpose                                                          |
| ------------------- | ------------------------------ | ------------------------------------------------------------------ |
| `SessionStart`      | `agentmonitors session start` | Boots the per-workspace daemon, registers the session, and surfaces the `post-compact` recap |
| `UserPromptSubmit`  | `agentmonitors hook deliver`  | The primary mid-session delivery point (`turn-interruptible`)    |
| `SessionEnd`        | `agentmonitors session end`   | Deregisters the session so an idle daemon can reap itself         |

Each command is guarded so an environment without the `agentmonitors` binary on `PATH` degrades to
a silent no-op (with a one-time onboarding hint on `SessionStart`) rather than a visible error on
every prompt.

_Governing spec: [`docs/specs/006-agent-integration.md`](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/006-agent-integration.md)
§3 (hook-state transport), §5 (the `hook deliver` wire contract), §5.6 (plugin activation packaging)._

## Codex workspace hooks

Run `agentmonitors init --host codex` in the workspace. It merges the hooks into
`.codex/hooks.json` and enables monitoring. Accept the folder-trust prompt in the Codex TUI for
the workspace and approve the hooks so Codex can load them. Run `agentmonitors doctor` to check
installation and trust. The `hooks` feature is enabled by default in Codex 0.172.0; if disabled in
configuration, enable it.

For a linked worktree, run `agentmonitors init --host codex` in the main checkout first. In the worktree, create `.codex`, then run `agentmonitors init --enable-only` there. Accept folder trust and approve the hooks in Codex for the worktree.

Use `init --host codex` rather than writing the hooks by hand, where you can.
For manual wiring in an ordinary checkout, run `agentmonitors init --enable-only` there, then merge
the following into `.codex/hooks.json`, preserving any existing groups. This is the form `init`
writes: replace both paths with the absolute paths of your `node` binary and the CLI's
`dist/index.cjs`, and keep the trailing comment, which marks the hook as AgentMon's. For a linked
worktree, put the hooks in the main checkout and follow the worktree steps above.

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "'/abs/path/to/node' '/abs/path/to/@agentmonitors/cli/dist/index.cjs' hook session-start --host codex # agentmonitors:codex-hook:v1" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "'/abs/path/to/node' '/abs/path/to/@agentmonitors/cli/dist/index.cjs' hook deliver --host codex # agentmonitors:codex-hook:v1" }] }],
    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "'/abs/path/to/node' '/abs/path/to/@agentmonitors/cli/dist/index.cjs' hook deliver --host codex # agentmonitors:codex-hook:v1" }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "'/abs/path/to/node' '/abs/path/to/@agentmonitors/cli/dist/index.cjs' hook deliver --host codex # agentmonitors:codex-hook:v1" }] }],
    "PreCompact": [{ "hooks": [{ "type": "command", "command": "'/abs/path/to/node' '/abs/path/to/@agentmonitors/cli/dist/index.cjs' hook pre-compact --host codex # agentmonitors:codex-hook:v1" }] }],
    "PostCompact": [{ "hooks": [{ "type": "command", "command": "'/abs/path/to/node' '/abs/path/to/@agentmonitors/cli/dist/index.cjs' hook post-compact --host codex # agentmonitors:codex-hook:v1" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "'/abs/path/to/node' '/abs/path/to/@agentmonitors/cli/dist/index.cjs' hook session-end --host codex # agentmonitors:codex-hook:v1" }] }]
  }
}
```

Bare `agentmonitors hook … --host codex` commands are a legacy form. They depend on the host's
`PATH`, and `agentmonitors doctor` reports them as failed. Run `agentmonitors init --host codex` to
replace them.

A `codex --remote unix://<shared socket>` TUI can use the shared app-server when its binding is
verified. The CLI TUI also receives hook delivery. Idle delivery uses hooks, and
`wake-on-delivery` has no effect on Codex 0.172.0. Desktop hook delivery remains unverified.

If Daybreak is enabled and a remote TUI cannot confirm support from the connected server, use
`codex --remote unix://<codex-control-socket> -c daybreak=false`, where the socket is the Codex
app-server control socket. In the observed run, this override did not select an embedded server.

### Check your setup without Codex

You can check most of the setup from a terminal. In the workspace:

```bash
agentmonitors init --host codex
agentmonitors init codex-check --glob codex-check.txt --urgency high
echo one > codex-check.txt

payload() { printf '{"session_id":"codex-check","cwd":"%s","hook_event_name":"%s"}' "$PWD" "$1"; }

payload SessionStart | agentmonitors hook session-start --host codex
sleep 10   # the daemon starts and records the baseline
agentmonitors session list
echo two >> codex-check.txt
sleep 60   # 30 s check interval, then the 15 s settle for high urgency
payload UserPromptSubmit | agentmonitors hook deliver --host codex
payload SessionEnd | agentmonitors hook session-end --host codex
```

Success is one line of JSON from `hook deliver`, naming the file:

```json
{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"AgentMon: monitored changes are pending — …"}}
```

If it prints nothing, add `--debug` to the `hook deliver` command. `session-start` can return
before the daemon is up, so `session list` may take a few seconds to show the session. Delete the
`codex-check` monitor and file when you are done.

| Checked from the CLI | Needs the Codex TUI |
| -------------------- | ------------------- |
| The hook commands register a session, deliver and end it, given a payload like the one above | Codex actually running the hooks and sending that payload |
| `agentmonitors doctor` reads the installed hooks, and the folder trust and hook approvals recorded in Codex's `config.toml` | Accepting folder trust and approving each hook |
| `agentmonitors verify <monitor>` proves the monitor detects a change and delivers it | That the delivered context reaches the model |

`verify` does not exercise Codex: it registers a Claude Code session of its own and never runs
`.codex/hooks.json`. Until you accept folder trust, `doctor` reports `codex-workspace-hooks` as
failed.

### Why monitors live under `.claude/`

`.claude/monitors/` and `.claude/agentmonitors.local.md` are AgentMon's project paths for every
host. The Codex hooks read the same enable file and monitors as Claude Code, so one set of monitors
serves both. You don't need Claude Code installed, and there is no `.codex/monitors/`.

### Should you commit `.codex/hooks.json`?

No, not the AgentMon entries. `init --host codex` writes the absolute paths of your `node` binary
and CLI install, which differ between machines. When `init` creates `.codex/hooks.json`, it also adds the file to `.gitignore`; if the file already existed, add it yourself. Have
each developer run `agentmonitors init --host codex`. If your team already
commits that file for its own hooks, leave the AgentMon entries out of the commit. Bare
`agentmonitors …` commands are not a portable substitute: `doctor` reports them as failed.

Do commit `.claude/monitors/`.

## What the optional MCP channel adds

The plugin also ships an MCP server (`agentmonitors channel serve`, wired via the plugin's
`.mcp.json`) that pushes the same deliveries into the session as `<channel>` tags, and exposes an
`agentmon_ack` tool so the agent can acknowledge events without leaving the conversation.

**The channel changes the surface, not the semantics.** It consumes the exact same
`DeliveryClaim` the hook path would have surfaced, at the same urgency and lifecycle timing, and
marks the same rows claimed. The one genuinely new capability is the **in-session acknowledgement
affordance** — calling a tool instead of running a CLI command. Nothing about *what* is delivered
or *when* changes.

The channel is also **research-preview and gated**: it requires Claude Code v2.1.80+, and on
Team/Enterprise plans an admin must enable channels and allowlist the server. This is exactly why
it's built as an addition, never a dependency — see the next section.

_Governing spec: 006 §4 (channel mechanism, notification schema, the `agentmon_ack` tool), §6
(availability & the additive-only invariant)._

## Restricted environments: operating without MCP

**MCP is never required.** This is a spec invariant (006 §6, "NP-CH"), not an incidental gap:
every capability — delivery, acknowledgement, and status — is reachable through hooks and the CLI
over the same daemon connection the channel itself uses. A hooks-only deployment is a fully
supported, first-class configuration, not a degraded fallback.

**What to do differently: usually nothing.** The hook-state transport (`SessionStart` /
`UserPromptSubmit` / `SessionEnd`, above) works standalone. If your environment specifically blocks
unblessed MCP servers, remove or block the plugin's `.mcp.json` (e.g. via your Claude Code MCP
server allowlist/denylist) and keep the `hooks/hooks.json` half installed — every other capability
is unaffected.

The only thing that actually changes is which surface you use for the in-session acknowledgement
tool call:

| Capability                         | With the MCP channel enabled                         | Hooks-only (CLI equivalent)                                          |
| ----------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| Mid-session delivery                | `<channel source="agentmonitors" ...>` push          | `agentmonitors hook deliver` (already wired to `UserPromptSubmit`)     |
| Acknowledge events                  | `agentmon_ack({ event_ids: [...] })` tool call         | `agentmonitors events ack --session <id> --event-ids <id1>,<id2>`       |
| Acknowledge everything unread<sup>†</sup> | `agentmon_ack({})` (omit `event_ids`)            | `agentmonitors events ack --session <id>` (omit `--event-ids`)         |
| Inspect what's pending              | Reading the rendered `<channel>` tag                  | `agentmonitors events list --session <id> --unread`                     |

<sup>†</sup> Omitting `event_ids`/`--event-ids` acknowledges every unread event **except** any
rows currently leased by an in-flight delivery push (for example, a channel message still being
surfaced) — those rows are left unread until the push resolves. See the CLI reference's
[`events ack`](/docs/cli-reference#events-ack) exception for details.

`--event-ids` takes a **comma-separated** list, e.g. `--event-ids 01J...A,01J...B` — it is split on
`,` (and each id trimmed), so space-separated ids (`--event-ids 01J...A 01J...B`) are **not**
recognized as two ids.

Both columns drive the **identical daemon IPC calls** (`hook.claim`, `events.ack`) — the channel is
a thin push/ack front-end over the same connection the CLI uses, so there is no capability gap, only
a different surface.

Copy-runnable, once a session is registered (see
[Notify your agent when a file changes](/docs/notify-when-a-file-changes) for how to register one):

```bash
# find the session id
agentmonitors session list --format json

# see what's pending, without touching MCP
agentmonitors events list --session <session-id> --unread

# acknowledge everything unread
agentmonitors events ack --session <session-id>

# confirm it cleared
agentmonitors events list --session <session-id> --unread
```

_Governing spec: 006 §2 (the transport seam — every transport drives the same daemon IPC, never
re-deriving delivery decisions), §6 (availability & fallback, NP-CH)._

## Host support today

| Host                        | Authoring, validation, daemon, CLI (`events`, `hook`, `session`) | Automatic in-session delivery (hooks / channel) |
| ---------------------------- | -------------------------------------------------------------------- | -------------------------------------------------- |
| **Claude Code** (CLI/desktop) | Shipped                                                              | **Shipped** — this page                            |
| **Codex** (CLI TUI)          | Works today                                                           | Workspace hooks; shared-server push for active turns in a `--remote` TUI |
| **Codex Desktop**            | Not yet verified                                                      | Hook delivery requires separate validation        |

AgentMonitors' core — `MONITOR.md` authoring, `agentmonitors validate`, the daemon, and the
`events`/`hook`/`session` CLI surface — has no Claude-specific dependency, so you can author and
verify monitors under any host today. What's host-specific is the **adapter** that maps a host's
own lifecycle events to AgentMon's delivery lifecycles (and, optionally, a native push surface like
the Claude Code channel). Claude Code and Codex CLI adapters are implemented.

_Governing spec: 006 §11 (the multi-host adapter matrix, current and target; see §11.1 for the contract
every future host adapter must satisfy)._

## Learn more

- [Build a host integration](/docs/build-a-host-integration) — payload fields, output shapes and
  timings for connecting your own host
- [Notify your agent when a file changes](/docs/notify-when-a-file-changes) — the end-to-end
  walkthrough that registers a session and drives the exact hook payloads described above
- [Authoring monitors](/docs/authoring-monitors) — the `urgency` field and everything else in
  frontmatter
- [Core Concepts](/docs/concepts) — how an observation becomes a durable event in the first place
