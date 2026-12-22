---
title: Build a Host Integration
description: What a custom agent host calls and when — the hook event to delivery lifecycle table, stdin payload fields, output shapes, session ids, delivery states and expected timings.
---

# Build a Host Integration

Use this page to connect an agent host that AgentMon has no plugin for. Claude Code users don't
need it: the plugin does all of this. For Codex, see
[Codex workspace hooks](/docs/agent-integration#codex-workspace-hooks).

Your host runs CLI commands at points in its own lifecycle and adds what they print to the agent's
context.

## The four calls

Run these from an enabled workspace (`agentmonitors init --enable-only` turns monitoring on).

| When your host…                  | Run                             | Stdin |
| -------------------------------- | ------------------------------- | ----- |
| starts, resumes or compacts a session | `agentmonitors session start`   | hook payload |
| is about to send the agent a turn, or has just run a tool | `agentmonitors hook deliver` | hook payload |
| finishes a turn and goes idle    | `agentmonitors hook claim --session <agentmon-id> --lifecycle turn-idle` | none |
| ends the session                 | `agentmonitors session end`     | hook payload |

```bash
payload() { printf '{"session_id":"my-host-1","cwd":"%s","hook_event_name":"%s"}' "$PWD" "$1"; }

payload SessionStart     | agentmonitors session start
payload UserPromptSubmit | agentmonitors hook deliver
payload SessionEnd       | agentmonitors session end
```

`session start` starts the workspace daemon if none is running, registers the session, records the
daemon's socket in `.claude/agentmonitors.local.md`, and prints the recap if there is one.
`hook deliver` needs that recorded socket, or `--socket <path>`.

The idle call is the only one that delivers `low` urgency during a session. Skip it and `low`
events reach the agent only in a recap.

## Lifecycle mapping

`hook deliver` picks the delivery lifecycle from `hook_event_name`:

| `hook_event_name`  | Lifecycle            | What can be delivered |
| ------------------ | -------------------- | --------------------- |
| `SessionStart`     | `post-compact`       | A recap of unread events, up to 10 |
| `UserPromptSubmit` | `turn-interruptible` | Settled `high` events in full; a reminder for `normal` |
| `PostToolUse`      | `turn-interruptible` | Same |
| `PreToolUse`       | none with the default host; `turn-interruptible` with `--host codex` | With `--host codex`, same as above |
| `Stop` and any other name | none          | Nothing. Without `--host codex`, one warning line goes to stderr |

- **`SessionStart` `source`** (`startup`, `resume`, `compact`, …) is not read. Every
  `SessionStart` maps to `post-compact`. A new session has nothing to recap.
- **Use `session start` for `SessionStart`.** It already prints the recap, and a second command
  cannot read the same stdin.
- **`turn-idle` has no event name.** Use `hook claim --lifecycle turn-idle`. Without `--host
  codex`, `hook deliver --lifecycle <lifecycle>` also overrides the mapping, for any event name.
  The output echoes your `hook_event_name`, so your host must accept context at that point. Always
  send it, even with `--lifecycle`: if it is missing, the output carries `"hookEventName":""`.
- With `--host codex`, `--lifecycle` cannot make an unmapped event deliver.

## Stdin payload fields

One JSON object on stdin. Other fields are ignored.

| Command | `session_id` | `cwd` | `hook_event_name` | `transcript_path` |
| ------- | ------------ | ----- | ----------------- | ----------------- |
| `session start` | required | workspace | not read | optional, Claude Code only |
| `hook deliver` | required | workspace | required unless `--lifecycle` | optional, Claude Code only |
| `session end` | required | workspace | not read | not read |
| `hook session-start --host codex` | required | workspace | must be `SessionStart` | not read |
| `hook session-end --host codex` | required | workspace | must be `SessionEnd` | not read |
| `hook pre-compact`, `hook post-compact` | not read | not read | not read | not read |
| `hook claim` | takes no stdin | | | |

If `cwd` is absent, the workspace is `$CLAUDE_PROJECT_DIR` (not for Codex), then the current
directory. A missing `session_id` or unreadable JSON prints nothing on stdout and exits `0`. So
does a disabled workspace, except that `session start` prints a notice when the workspace has
monitors. `hook pre-compact` and `hook post-compact` print nothing.

## Output of `session start` and `hook deliver`

Nothing when there is nothing to deliver. Otherwise one line of JSON:

```json
{"continue":true,"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"AgentMon: monitored changes are pending — …"}}
```

Add `additionalContext` to the agent's context. It is at most 4000 characters and includes the
command that acknowledges what it shows.

- If `hook deliver` can't reach or restart the daemon, `additionalContext` says so instead. This
  notice is sent once per outage per session. Later calls during the same outage print nothing on
  stdout (the notice goes to stderr), so empty output does not prove that nothing is pending.
- With `--host codex` the envelope has `hookSpecificOutput` only, without `continue`.
- `hook deliver --format text` prints `additionalContext` alone (not with `--host codex`).
- `hook deliver` always exits `0`. Add `--debug` to see on stderr why nothing was delivered.

## Output of `hook claim`

`hook claim` claims what it returns, so pass the result to the agent. It prints `null` when nothing
is due. The default format is `json`:

```json
{
  "sessionId": "01MAE6BRNFBH5RVB6MP5R5VQNE",
  "lifecycle": "turn-idle",
  "mode": "delivery",
  "urgency": "low",
  "unreadCounts": { "low": 1, "normal": 1, "high": 1, "total": 3 },
  "message": "Monitored changes are pending.",
  "events": []
}
```

| Field | Meaning |
| ----- | ------- |
| `mode` | `delivery`, or `recap` at `post-compact` |
| `urgency` | Highest band delivered; absent on a recap |
| `message` | A ready-made summary or reminder |
| `events` | Empty for a `normal` or `low` reminder. For `high` and recaps, one object per event with `eventId`, `monitorId`, `title`, `summary`, `objectDetail`, `urgency`, `createdAt`, `body` (the monitor's instructions) and, when there is one, `diffText` |
| `unreadCounts` | Unread events for the session, by urgency |
| `coalescedReminder`, `coalescedNormalCount` | Present when a `normal` reminder was combined with a `high` delivery. Show the reminder as well as `events` |

`--format text` prints only `message`, or `No pending delivery.` For `high` events that omits the
monitor's instructions, so use JSON when your host needs them. A claim carries no acknowledge
command; add your own.

## The two session ids

| Id | Who chooses it | Where it goes |
| -- | -------------- | ------------- |
| Host session id | Your host | `session_id` in hook payloads; `session open --host-session-id` |
| AgentMon session id | AgentMon | `--session` on `hook claim`, `events list`, `events ack`, `post` and `watch` |

To get the AgentMon id for your host id, run `agentmonitors session list --format json` and match
`hostSessionId`. Each delivery from `hook deliver` also names it in its acknowledge command.
Sessions registered by `session start` or `session open` are read by `hook deliver` without
`--host`; Codex sessions need `--host codex`.

## Delivery states

Each session tracks every event separately. `events list --format json` reports `deliveryState`:

| `deliveryState` | Meaning |
| --------------- | ------- |
| `unread` | Not delivered yet, or its claim expired |
| `claimed` | Delivered, waiting for acknowledgement |
| `acknowledged` | Acknowledged with `events ack` |

Delivering never acknowledges. `events list --unread` returns both `unread` and `claimed` events.
An unacknowledged monitor claim expires after 30 minutes by default, and the event is delivered
again.

Messages sent with `post` also carry `messageState`. The text format of `events list` shows it in
place of `deliveryState`.

| `messageState` | Meaning |
| -------------- | ------- |
| `pending` | Not delivered yet |
| `delivered` | Delivered once |
| `resurfaced` | Offered again because `--require-ack` was set and no acknowledgement arrived |
| `needs-attention` | Still unacknowledged after all the re-offers |
| `acked` | Acknowledged |

## Expected timings

| Step | Timing |
| ---- | ------ |
| Baseline | A change-detecting source's first observation records the starting point and reports nothing. Make test changes after it; `monitor history <id>` shows when it happened |
| Check interval | Per monitor: 30 s for `file-fingerprint`, `command-poll` and `incoming-changes`; 5 min for `api-poll` and `schedule`, unless the monitor sets one |
| Daemon loop | 1 s for a daemon started by `session start` or a hook; 30 s for `daemon run` without `--poll-ms` |
| `high` settle | 15 s by default after the change is observed |
| `normal`, `low` | No settle |
| Delivery | At your host's next call. These commands never push to your host |
| Idle daemon | Stops after 5 min with no active session; a later hook starts it again |

So with a daemon started by a hook and a 30 s interval, expect a `high` change to be deliverable
within about 50 s, and a `normal` one within about 35 s.

## Related

- [Agent integration & delivery](/docs/agent-integration)
- [CLI reference](/docs/cli-reference)
- [Spec 006 — Agent Integration](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/006-agent-integration.md)
  and [spec 002 §9 — Delivery lifecycles](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/002-runtime-delivery.md#9-delivery-lifecycles)
