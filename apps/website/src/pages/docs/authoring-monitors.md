---
title: Authoring Monitors
description: The complete guide to writing MONITOR.md files — the watch model, all bundled sources, urgency, and notify strategies.
---

# Authoring Monitors

## The monitor file

A monitor lives in one of two forms:

```
.claude/monitors/<monitor-id>.md          # flat form — id = filename without .md
.claude/monitors/<monitor-id>/MONITOR.md  # folder form — id = folder name
```

Both forms are equivalent. The folder form (what `agentmonitors init` scaffolds) lets you
keep related assets alongside the monitor. Either way, the **identity is the name** —
a stable machine identifier, not a frontmatter field.

## Frontmatter structure

```yaml
---
name: Human-readable display name  # optional; identity comes from the directory/filename
watch:                              # required — what to observe
  type: <source-type>              # discriminated union tag — always explicit
  # ... source-specific config ...
urgency: high                       # optional — high | normal | low (default: normal)
notify:                             # optional — delivery timing
  strategy: debounce
  settle-for: 5m
---
```

The minimal valid monitor is just a `watch:` block and a body — everything else (`urgency`, `name`,
`notify`, `shape`, `payload`, `baseline-strategy`, `tags`) is optional and reveals itself only when a
specific need calls for it. An omitted `urgency` defaults to `normal`.

> **Want the change itself delivered _during_ a session?** Set `urgency: high`. With the standard
> Claude Code plugin, `high` events arrive with their content at the next turn boundary (after a 15 s
> settle window). The default `normal` delivers only a generic reminder at the turn boundary, and
> `low` delivers the same reminder once the agent is idle (see [Urgency](#urgency)). For "tell me when
> X changes so I can react now", `high` is the right choice — this is the one field worth setting even
> though it's optional.

## The body: handling instructions

The Markdown body after the frontmatter is delivered verbatim to the agent when the monitor
fires. Write it as a prompt fragment that tells the agent what to do with the signal:

```markdown
---
watch:
  type: file-fingerprint
  globs: ['tsconfig.json', 'package.json']
---

Config files changed. Check whether the change affects build output or
dependencies. Run `pnpm check` to verify type checking still passes. If
package.json dependencies changed, run `pnpm install`.
```

The runtime carries the body through unchanged — it never acts on it. All judgment is
yours, executed by the agent.

## Enable and verify delivery

Authoring a monitor only defines the signal. To verify that any source can reach the agent, enable
the project and run the same hook commands the Claude Code plugin runs.

Create `.claude/agentmonitors.local.md` in the project root:

```markdown
---
enabled: true
---
```

Then validate and start a session from that same root:

```bash
agentmonitors validate .claude/monitors
printf '{"session_id":"verify-1","cwd":"%s","hook_event_name":"SessionStart"}' "$PWD" \
  | agentmonitors session start
```

Make the watched thing change, wait for the source interval and any settle window, then ask the hook
for pending delivery:

```bash
printf '{"session_id":"verify-1","cwd":"%s","hook_event_name":"UserPromptSubmit"}' "$PWD" \
  | agentmonitors hook deliver
```

This `UserPromptSubmit` payload verifies the normal turn-interruptible path. If you are verifying a
`low`-urgency monitor, use the idle lifecycle override instead:

```bash
printf '{"session_id":"verify-1","cwd":"%s","hook_event_name":"UserPromptSubmit"}' "$PWD" \
  | agentmonitors hook deliver --lifecycle turn-idle
```

`hook deliver` reads the enabled project from `.claude/agentmonitors.local.md`; it is not a generic
"talk to any hand-started daemon" command. If the project is not enabled in that local file, the hook
exits successfully and prints nothing.

## Bundled observation sources

### `file-fingerprint`

Watches local files for content changes using SHA-256 hashing over globs.

```yaml
watch:
  type: file-fingerprint
  globs:
    - 'src/**/*.ts'
    - '*.config.js'
  ignore:
    - 'src/generated/**'
  cwd: /path/to/project   # optional — defaults to the workspace/config root
```

Uses a **baseline-then-detect** pattern: the first observation establishes the baseline;
subsequent observations diff against it. A single isolated run cannot detect change.

When `cwd` is omitted, relative `globs` match files under the workspace/config root — the project
directory containing `.claude`. A relative `cwd` resolves against that same root; an absolute `cwd`
is used as-is.

Use `ignore` for files your fired action writes back into the project. For example, if you watch
`'**/*.txt'` and the action records `notified-2026-06-29.txt`, add
`ignore: ['**/notified-*.txt']` so the monitor does not detect its own output and re-fire. Ignored
paths are excluded from both the baseline and later change detection.

### `api-poll`

Polls an HTTP endpoint and detects response changes.

After writing an `api-poll` monitor, use the [enable and verify delivery](#enable-and-verify-delivery)
recipe to confirm that endpoint changes reach the agent.

Watching a web page needs **no** `change-detection` block — the strategy is inferred from the
response `Content-Type`:

```yaml
watch:
  type: api-poll
  url: 'https://example.com/page'
  interval: 5m                 # optional — polling interval (e.g. 5m, 30s, 1h)
```

The full set of options:

```yaml
watch:
  type: api-poll
  url: 'https://api.example.com/status'
  method: GET                  # optional — defaults to GET
  interval: 5m                 # optional — polling interval (e.g. 5m, 30s, 1h)
  change-detection:            # optional — inferred from Content-Type when omitted:
    strategy: json-diff        # set ONLY to override · text-diff for HTML/plain · json-diff for JSON · status-code for status-only
  auth:                        # optional
    type: bearer
    token-env: API_TOKEN       # reads from environment variable
  headers:                     # optional
    Accept: application/json
```

**Change detection strategies:**

| Strategy | Behaviour | Use for |
|---|---|---|
| `text-diff` | Compares raw response body text | HTML pages, plain-text status pages — the right choice for watching a web page |
| `json-diff` | Parses JSON and compares semantically (ignores key order and whitespace) | JSON APIs |
| `status-code` | Only detects changes in HTTP status code | Watching whether an endpoint goes up/down (e.g. 200 → 503) |

**`change-detection` is optional.** When you omit it, the strategy is **inferred from the response
`Content-Type`**: a JSON media type (`application/json` or any `+json` suffix) uses `json-diff`;
everything else — HTML, plain text, or a missing/unknown `Content-Type` — uses `text-diff`. So the
common "tell me when this web page changed" case is zero-config.

For status pages, prefer the machine-readable status endpoint when one exists. Rendered HTML often
contains per-request timestamps, CSRF tokens, nonces, or build metadata; raw `text-diff` sees those
as changes and can fire every poll even when the actual service status is unchanged.

```yaml
watch:
  type: api-poll
  url: 'https://status.example.com/api/v2/status.json'
  interval: 5m
```

Many Statuspage-backed sites expose `/api/v2/status.json`, which is designed to be stable until the
reported status changes. If a site only exposes rendered HTML, consider pairing the monitor with a
`notify.strategy: debounce` window and expect more noise.

**An explicit `strategy` always wins** — it is used verbatim with no inference or override. So an
explicit `json-diff` against an HTML page stays `json-diff` (and `agentmonitors monitor test` warns
that the body does not parse as JSON, steering you to `text-diff`); an explicit `text-diff` against a
JSON body stays `text-diff`.

A non-2xx response (e.g. a `401` from a missing/invalid token, or a `500` error page) is treated as
an **errored** observation for `text-diff`/`json-diff` — the monitor does **not** baseline on the
error body, and `monitor test` / `monitor history` surface the status — so a broken auth/URL is not
silently masked. (`status-code` is the exception: there the status itself is the watched signal, so a
non-2xx is a legitimate change, not an error.)

**Auth types:**

- **Bearer token:** `type: bearer` with `token` (inline) or `token-env` (env var name)
- **Basic auth:** `type: basic` with `username` and `password` fields

### `command-poll`

Runs a local command on an interval and detects when its output changes — the local-process
sibling of `api-poll`. Use it to watch anything a CLI can report: `git status`, `kubectl get`,
build tooling, a health-check script.

After writing a `command-poll` monitor, use the
[enable and verify delivery](#enable-and-verify-delivery) recipe to confirm that command-output
changes reach the agent.

```yaml
watch:
  type: command-poll
  command:                       # argv array, run directly (no shell)
    - git
    - status
    - --porcelain
  interval: 5m                   # optional — polling interval
  change-detection:              # optional
    strategy: text-diff          # text-diff (default) | json-diff | exit-code
  cwd: /path/to/repo             # optional
  timeout: 30s                   # optional — wall-clock limit
```

`command` is an **argv array**, spawned directly with no shell — what you write is exactly what
runs, with no word-splitting, globbing, or injection surface. To use a **pipeline or other shell
operators**, spawn a shell explicitly in argv form:

```yaml
watch:
  type: command-poll
  command: ['sh', '-c', 'git status -sb | grep ahead']   # the supported pipeline idiom
  change-detection:
    strategy: json-diff          # use json-diff when the command emits JSON, e.g. curl | jq
```

Use `strategy: json-diff` when the output is JSON (compares semantically, ignoring key order and
whitespace); `text-diff` (the default) for plain text; `exit-code` to fire only when the exit code
changes.

#### Watch an upstream branch

To watch remote commits before they have been fetched locally, query the remote directly:

```yaml
watch:
  type: command-poll
  command:
    - git
    - ls-remote
    - origin
    - refs/heads/main
  interval: 5m
  change-detection:
    strategy: text-diff
```

`git ls-remote origin refs/heads/<branch>` asks the remote for the branch tip without mutating local
refs. By contrast, `git status`, `git status -sb`, and `git rev-parse origin/main` only inspect local
state; they can stay stale until a fetch or pull updates local refs. Use `incoming-changes` when you
want to react after the local commit graph advances through a pull, merge, fast-forward, or local
commit.

Set cadence in a top-level block alongside `watch`. Use `cadence.interval` for a duration or
`cadence.cron` for a five-field schedule with optional `cadence.timezone` (default `UTC`). This is
the one documented placement for `cron` and `timezone`.
When the monitor omits cadence, the source supplies the default interval. `file-fingerprint`,
`command-poll`, and `incoming-changes` check every 30 seconds, and `api-poll` every five minutes.
A `schedule` monitor needs a cron (in `cadence.cron` or `watch.cron`) or an explicit interval; a
bare one is rejected. Existing `watch.interval` settings and legacy `schedule` definitions still
work: `watch.cron` and `watch.timezone` on a `schedule` monitor are still accepted, and if a monitor
also has a `cadence` block, `cadence` wins. When you move a legacy `watch.cron` into `cadence`,
check any stepped range: `cadence` counts steps from the start of the range, so `10-50/15` fires at
minutes 10, 25 and 40 instead of 15, 30 and 45.

### `schedule`

Fires on a cron schedule — no change-detection, purely time-driven.

```yaml
watch:
  type: schedule
  label: Daily standup reminder # optional — custom display title
cadence:
  cron: '0 9 * * 1-5'          # weekdays at 9 AM
  timezone: America/New_York    # optional — defaults to UTC
```

### `incoming-changes`

Fires when the tracked git ref moves and the content under the specified paths differs: a pull,
merge or fast-forward, your own commit, a `git reset`, or (when `branch` is omitted) a checkout.
Unlike `file-fingerprint`, uncommitted edits do not fire it. It does not filter out your own
changes; each event lists the latest observed commit range, with subjects and the author names
recorded in the commits.

```yaml
watch:
  type: incoming-changes
  paths:
    - 'docs/specs/**'
  branch: main                  # optional — defaults to HEAD (whatever is checked out)
```

- `paths` are Git pathspecs relative to `cwd`; start one with `:/` for the repository root.
- `branch` takes any revision naming a commit: a local branch, a remote-tracking branch such as
  `origin/main` (which moves only when you fetch), a tag or a SHA.
- `cwd` defaults to the directory the observing process (the daemon, or `monitor test`) was started
  in, normally the project root.

`validate`, `monitor test` and `doctor` warn when `paths` matches no tracked file.

`incoming-changes` is not a remote-ahead detector. It observes the local git graph after the branch
in this workspace advances. If you need to know that a remote branch has new commits before a fetch
or pull, use the [`command-poll` upstream branch recipe](#watch-an-upstream-branch).

## Urgency

`urgency` controls how — and how urgently — the runtime surfaces the signal to the agent. It is
**optional and defaults to `normal`**; set it explicitly when you want to interrupt the current
session (`high`) or stay quietest (`low`).

| Value | Delivery behaviour (standard Claude Code plugin) |
|---|---|
| `high` | Surfaced **during the session**, at the next turn boundary, after a 15 s settle window. Choose this for "tell me when X changes so I can react now." |
| `normal` | Surfaced **during the session**, at the next turn boundary, as one generic reminder per batch of new changes ("Monitored changes are pending.") with no per-event detail. Choose this for background changes the agent should know about but needn't act on immediately. |
| `low` | The same reminder, but only once the agent is idle — quietest. |

```yaml
urgency: high   # or normal, or low
```

`urgency` also accepts an **escalation band** `lo..hi` (e.g. `normal..high`) — the low bound is the
default level and the high bound is the ceiling a source's per-observation salience may escalate to
(for example, `file-fingerprint` raises a file *deletion* to `high`). A bare level like `normal` is
just the degenerate band `normal..normal`. Bands are an advanced control; reach for one only when you
want a source to be able to raise urgency on its own.

> **Why this matters for the simplest case.** If you want the agent to see *what* changed the moment
> a file or command output changes, use `urgency: high`: only `high` injects the event content into
> the running turn. A `normal` or `low` change produces a reminder, and the agent reads the details
> with `agentmonitors events list`. Unread events are also replayed in the recap after a context
> compaction.

## `wake-on-delivery`

`wake-on-delivery` is an optional boolean that defaults to `false`. Setting it to `true`
permits a supported delivery transport to start an idle session's turn to deliver the
monitor's events. `wake-on-delivery` has no effect on Codex 0.172.0. Idle Codex delivery
goes through hooks.

## Notify strategies

The `notify:` block controls delivery timing. Omit it for immediate delivery.

### Debounce

Wait for a quiet period before notifying. Good for rapid-fire events like file saves:

```yaml
notify:
  strategy: debounce
  settle-for: 5m    # wait 5 minutes of quiet before notifying
```

### Throttle

Notify immediately on first event, then suppress for a cooldown:

```yaml
notify:
  strategy: throttle
  suppress-for: 30m   # notify once, then discard changes for 30 minutes
```

**Changes seen during the cooldown are discarded.** They are not queued, and no catch-up event is
sent when the cooldown ends, even if the final state differs from the one you were told about. For
example, after a notification for `2`, changes to `3` and `4` inside the window are never delivered;
a later change to `5` arrives as `2 -> 5`. `monitor explain` reports how many observations were
discarded. Use `debounce` or `rollup` if you need them.

### Rollup

Accumulate everything since the last window and deliver it as a single digest on a schedule —
delivery time is the constraint, not change time. Good for a daily summary instead of per-change
pings:

```yaml
notify:
  strategy: rollup
  window: '0 9 * * 1-5'          # cron — when the digest is delivered (weekdays at 9 AM)
  timezone: America/Los_Angeles   # optional — defaults to UTC
```

Pair `rollup` with a relaxed `cadence.interval` (e.g. `1h`) — there is no benefit to polling every
30 s when delivery is once a day.

## Progressive disclosure

The design rule: simple stays simple, power reveals only when a real need calls for it. Reach for
each field in this order, and only when its specific friction shows up:

1. **Start minimal** — `watch:` (what to observe) and a body (what to do). This is enough for the
   great majority of monitors. Add `urgency: high` here too if you want the change itself
   delivered mid-session (the default `normal` sends only a generic reminder).
2. **`notify:`** — when a monitor fires too often. Add `debounce` to wait for quiet, `throttle` to
   cap frequency, or `rollup` to batch into a scheduled digest. (See [Notify strategies](#notify-strategies).)
3. **`shape:`** — when the agent shouldn't have to recompute facts from raw data. Declare derived
   facts (e.g. `past-due`, `urgent`) so the diff is over meaning, not noise.
4. **`payload:`** — when the recipient needs a specific delivery form (`structured` JSON for a
   computing agent, `prose` for a human-readable digest) rather than the default text.
5. **`baseline-strategy:`** — when an agent rejoining after a gap needs the full play-by-play
   (`incremental`) instead of the default net diff (`net`).

Each step is independent; you never need a later one to use an earlier one. Start at step 1 and stop
as soon as the monitor does what you want.

See the [use cases](/docs/use-cases) page for real patterns across this spectrum.

## Validate

```bash
agentmonitors validate .claude/monitors
```

## Generate a JSON Schema for editor autocompletion

```bash
agentmonitors schema generate -o monitor-schema.json
```

Point your editor at the generated file to get inline validation and autocomplete while
authoring monitors.
