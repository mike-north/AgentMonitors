# Host probe (generalized binding-probe harness)

## Claude Code inbox socket diagnostic

`claude-inbox.mjs` starts isolated Claude Code sessions and uses their own SessionStart hook to
identify the target socket. It does not accept a socket address from the command line. The peer
cases ask a second session to use `SendMessage`; the external cases send a single plain-text line,
optionally preceded by the documented auth line. A successful connection is not proof of delivery.
The authenticated case is separate because Claude Code may use the token for own-child verification.

Run from this directory on macOS or Linux with a working Claude login and network access. Each
scenario appends a redacted JSON line to the named file; choose a **new, nonexistent** sightings
filename for each complete run. The examples below use `../../scratch/claude-inbox-538.jsonl`.
Do not copy a token-bearing temporary SessionStart file into the results. The tool removes that
file even with `--keep`; without `--keep` it removes both temporary project directories as well.

```sh
npx vitest run --config vitest.config.ts
INBOX_SOCKET_TESTS=1 npx vitest run --config vitest.config.ts
node claude-inbox.mjs peer-idle ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-idle ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-busy ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-busy ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-busy ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-subagent ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-subagent ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-subagent ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-gone ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs peer-unguarded ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs external-idle ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs external-idle ../../scratch/claude-inbox-538.jsonl --auth
node claude-inbox.mjs external-busy ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs external-held ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs external-gone ../../scratch/claude-inbox-538.jsonl
node claude-inbox.mjs summarize ../../scratch/claude-inbox-538.jsonl ../../scratch/claude-inbox-538.json
```

Each successful scenario appends exactly one record with the source SHA-256, platform, validated
host version, model, launch configuration, token presence and length, transport and observed
marker/tool outcomes. A nonzero exit may indicate a startup, ownership, timing or sender barrier,
cleanup failure, interruption, or output filesystem error: do not
interpret missing evidence as rejection or a held message. The summary rejects mixed or missing
versions. Inspect the JSONL for private data before sharing it. These are experiments, not a
supported delivery implementation. The subagent case requires a visible child Bash tool event;
if the host does not expose that event, the scenario stops without claiming a subagent was running.
Peer records include structured facts from the correlated `SendMessage` result; they contain no
receipt text. A sender result is not independent proof of receiver delivery.
Busy and subagent cases wait up to 120 seconds for the in-flight turn to end, then observe for a
marker for up to 60 seconds after that end. Observation ends on a marker, deadline, or target loss.
The observation status distinguishes a marker, timeout,
and an unavailable target. Marker events include elapsed milliseconds from the observed peer
`SendMessage` tool call or flushed external socket write; the tool-call
timestamp is not a socket-level delivery timestamp. Idle observation lasts at most 25 seconds and
ends on a marker, deadline, or target loss. Its statuses are `marker-observed`, `idle-timeout`,
and `target-unavailable`; a stream failure refuses the trial.
The probe records genuine inbound user frames separately from other marker-bearing frames.
`input-seen-no-reply` means an inbound user frame was observed without an
assistant marker reply; `no-receiver-evidence` means neither was observed. A frame sighting alone
does not establish that the model read it, and missing stream evidence does not prove non-delivery.
Unrecognized frame labels are recorded as `other`. Managed settings may still apply and are not
detected by this probe. The independent process tries only a plain text message line; its framing
is not documented. An absent inbound frame does not prove non-delivery. A gone path is checked
for absence before use, but a later rebinding race remains possible: in the tested host the
socket's directory was mode 0700 and owned by the user, so only a process running as the same
user could bind the former path in that interval, the same trust boundary as the handoff. The flags `--tools` and
`--no-session-persistence` follow the installed Claude Code 2.1.333 `claude --help` description.
The sender launch grants no independent preapproval for SendMessage; managed settings may still
apply. The `peer-unguarded` control configures the hook to deny and records `denied`, `executed`,
`conflict`, or `inconclusive`; an `executed` result means the peer route is not confined on that
host version. On Claude Code 2.1.333, the sender call was denied and the idle observation timed
out without a receiver marker in 1/1 trial configured with a denying hook. The record does not establish that the hook ran, or what
happens if the host skips it.
The guard reads the parent process's current stream-health verdict before authorizing a send.
There remains a window between that read and the host's send in which a stream may fail; this
probe cannot close that window.
The `ok` verdict has a one-second monotonic lease and is renewed while authorization is active.
If both replacement and removal fail during revocation, the stale verdict can remain valid until
that lease expires; after expiry the guard denies it.
During cleanup, an exit code equal to 128 plus a signal sent by the probe is treated as a handled
cleanup signal. A host that independently exits with that exact code during cleanup cannot be
distinguished from a host handling the signal.
Handoff protection assumes the private 0700 directory cannot be modified by other OS users and
detects accidental marker replacement during a live run. It does not authenticate against
untrusted code running as the same user.

### Claude Code 2.1.333 findings

The [summary](results/claude-code-2.1.333-inbox-socket.json) and its
[15 sightings](results/claude-code-2.1.333-inbox-socket-sightings.jsonl) record a manually run
macOS experiment using Claude Code 2.1.333 and Haiku. All records identify harness SHA-256
`e5b2a42a2d396c234a35fe19c8b70a03506e9ef163ca71362cd241385fac0fec`, matching the harness
that produced these records. They record the configured and observed tool inventories, permission mode,
and inbound value; managed settings could still apply and are not detected.

1. **Interface — documented:** [Message another session](https://code.claude.com/docs/en/cross-session-messaging#message-another-session)
   describes `SendMessage` for peer messaging. [The session's inbox socket](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket)
   documents the socket and optional macOS/Linux auth line, including a script posting to its
   own session. It does not specify the external message-line wire format. **Observed:** four
   independent-process plain-line connections produced no receiver marker or reply bytes
   (`external-idle` 2/2, `external-busy` 1/1, `external-held` 1/1). These outcomes do not
   establish which other formats the host accepts.
2. **Destination — observed:** `peer-idle` produced a lead marker reply in 2/2 trials (about
   1.1–1.3 seconds after the observed send call). In
   `peer-subagent`, all 3/3 trials recorded a lead Agent request, a child Bash request, and the
   lead request still pending when the sender result arrived. The lead replied after that tool
   result in 3/3 (about 21.5–23.0 seconds after the observed send call). Tool requests do not independently prove that the
   child process was executing at the send instant. These trials do not demonstrate direct
   delivery to a subagent. The init inventory named the tool `Task`, while its observed
   tool-use name was `Agent` (3/3).
3. **Timing — documented:** [Message delivery](https://code.claude.com/docs/en/cross-session-messaging#message-delivery)
   describes delivery between tool calls during an active turn and a new turn when idle.
   **Observed:** `peer-idle` recorded `marker-observed` in 2/2 trials. In `peer-busy`, the Bash request was
   pending when the sender result arrived in 3/3; 2/3 produced a lead reply after its tool
   result (about 20.1–21.5 seconds after the observed send call). The other trial reached the
   marker deadline after the turn completed, with a queued-unread sender receipt. The original
   turn completed in all three busy and all three subagent trials. The
   trials do not demonstrate interruption of a running tool.
4. **Receipts — observed:** successful peer sends reported a queued, unread message in 8/8
   trials (`peer-idle` 2/2, `peer-busy` 3/3, `peer-subagent` 3/3); this sender result is not a
   read acknowledgement. Receiver replies are separate observations. No peer trial recorded a
   `receiver-input` event; seven marker-bearing result frames followed replies and are recorded
   separately, as is one marker-bearing system frame. All four connected external trials returned
   zero reply bytes. Each of the nine guarded peer trials recorded one allow with health `ok`.
   An absent receiver
   marker does not distinguish non-delivery from a message that was not echoed.
5. **Exit and version — observed:** `peer-gone` reported sender failure with `ENOENT` in 1/1
   trial; `external-gone` failed to connect with `ENOENT` and made no write in 1/1. No trial
   observed `ECONNREFUSED`. Each record pins the host version and harness source hash; repeat runs
   can reveal version-dependent behavior without making an undocumented format stable.

**Variance across earlier harness revisions:** these counts come from earlier harness revisions, and their rows are not part of the current results files. `peer-subagent` lead replies
ranged from 1/3 to 3/3 and `peer-busy` from 2/3 to 3/3 per three-trial run. The committed run
shows 3/3 and 2/3. The earlier `peer-subagent` results were 2/3, 1/3, 3/3, 3/3, and 1/3;
`peer-busy` was 3/3 or 2/3 in every run. This variance means replies during or after subagent
and tool work are not reliable within the observation window.

**Independent process — observed:** in `external-idle` without auth (1/1), `external-idle`
with auth (1/1), `external-busy` (1/1), and `external-held` (1/1), the local write flushed,
the observation deadline expired without reply bytes, and no receiver marker was observed. A
receiver observation reached `idle-timeout` in the 2/2 idle and 1/1 held trials, and
`marker-timeout` in the 1/1 busy trial. A flushed write is local transport evidence, not proof of
delivery. The `external-held` target used
`bypassPermissions` with no explicit inbound value; this trial cannot distinguish holding from
an unrecognized or dropped line, and does not establish which inbound setting actually applied.
**Documented:** [Control inbound messages](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages)
describes hold, accept, refuse, and permission-mode defaults when no explicit value applies;
[The session's inbox socket](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket)
describes own-child verification and the token's platform-dependent role. The authenticated case
therefore cannot be assumed equivalent to an unverified sender.

**Recommendation:** the tested independent-process plain-line route has not established delivery,
so these observations do not support adopting it for AgentMon delivery. Further evaluation would
need a documented external message format and evidence of receipt; the peer observations do not
establish an independent-process route.

Idle trials had a 25-second observation window. Busy and subagent trials waited for the original
turn, then observed until a marker, target loss, or the deadline 60 seconds after the turn ended.
Managed settings remain undetected; the probe
tries only a plain message line; and an absent gone socket can be rebound after the check. These
observations apply to the tested host, configuration, and windows.

Generalizes [`experiments/channel-probe`](../channel-probe/README.md) into a reusable, per-host
diagnostic required by [`docs/specs/006-agent-integration.md`](../../docs/specs/006-agent-integration.md)
§11.6: before a host's cells in the §11.3 adapter matrix move from _(probe)_ to _current_, a probe run
must pin the **session-identity signal**, the **workspace-binding signal**, and **which lifecycle hook
points fired** — and commit the artifact as evidence.

This is not product code. It is a diagnostic tool that records what a host session actually gives it,
honestly — including absences.

## What it records

Run inside a target host session, `probe.mjs` has two "sighting" sources:

- **`record-hook`** — a lifecycle-hook command (wired into the host's hook config, one entry per
  event you want to observe). Reads the hook's stdin JSON payload and records whatever
  session-identity (`session_id`) and workspace (`cwd`) fields it finds — or their absence.
- **`record-mcp`** — a spawned stdio MCP server (the "richer, additive transport" analogue, §11.1
  dimension 6). Records its environment (filtered to identity/workspace-shaped keys) and attempts
  `roots/list`.

`summarize` reduces the JSONL sightings from both sources into one matrix-cell JSON artifact:
`host`, `surface`, `hostVersion`, `sessionIdentitySignal`, `workspaceBindingSignal`,
`lifecycleHookPointsFired`, and `richerTransport`.

## Setup

```bash
cd experiments/host-probe
npm install            # pulls @modelcontextprotocol/sdk + vitest (standalone npm project,
                        # not part of the pnpm workspace — same pattern as channel-probe)
```

## Run the automated suite (safe, no live host needed)

```bash
npx vitest run --config vitest.config.ts
```

This covers the harness's own parsing/reduction logic against the documented stdin contract
(006 §5.0) and MCP env contract (§4.4) with synthetic-but-spec-accurate payloads, plus an
integration layer that spawns the real `probe.mjs` binary and pipes real stdin JSON into it — the
same way a host hook actually invokes a command. It does **not** require a live Claude Code (or
other host) session; that part is the manual runbook below.

## Runbook: probing a live host session

### 1. Scaffold a throwaway project

Create a temp directory with the host's hook config wired to `record-hook`, and (if the host
supports MCP servers) an MCP config wired to `record-mcp`. Both commands accept `--out <path>` for
the shared JSONL artifact file; point every entry at the same path so `summarize` sees everything.

Claude Code example (`.claude/settings.json` + `.mcp.json` in the throwaway project):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/experiments/host-probe/probe.mjs record-hook --out /tmp/probe-artifact.jsonl"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/experiments/host-probe/probe.mjs record-hook --out /tmp/probe-artifact.jsonl"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/experiments/host-probe/probe.mjs record-hook --out /tmp/probe-artifact.jsonl"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/experiments/host-probe/probe.mjs record-hook --out /tmp/probe-artifact.jsonl"
          }
        ]
      }
    ],
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/experiments/host-probe/probe.mjs record-hook --out /tmp/probe-artifact.jsonl"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/experiments/host-probe/probe.mjs record-hook --out /tmp/probe-artifact.jsonl"
          }
        ]
      }
    ]
  }
}
```

```json
{
  "mcpServers": {
    "agentmon-host-probe": {
      "command": "node",
      "args": [
        "/abs/path/to/experiments/host-probe/probe.mjs",
        "record-mcp",
        "--out",
        "/tmp/probe-artifact.jsonl"
      ]
    }
  }
}
```

For a **new** host (Codex, Cursor), swap in that host's own hook-config file format and
lifecycle-hook names (§11.1 dimension 1) — the `record-hook` command itself is host-agnostic; it
just reads whatever JSON it is given on stdin and records which fields are present. If the host has
no MCP-server (or MCP-server-equivalent) mechanism, skip `record-mcp` entirely — `summarize` reports
`richerTransport.attempted: false` honestly rather than guessing.

### 2. Drive a real session

```bash
cd /tmp/probe-project
claude -p "call the agentmon-host-probe MCP server's probe tool, then run: echo probe-ok" \
  --dangerously-skip-permissions --setting-sources project \
  --mcp-config .mcp.json --strict-mcp-config
```

Adjust for the target host's own non-interactive/print mode. The goal is just to exercise a normal
turn (prompt → tool call → stop) so every wired hook fires at least once.

### 3. Summarize

```bash
node probe.mjs summarize \
  --in /tmp/probe-artifact.jsonl \
  --host <host-id> --surface <cli|desktop> --host-version "<exact version string>" \
  --note "<anything a reader needs to interpret this run honestly — caveats, what wasn't exercised>" \
  --out results/<host-id>-<surface>-baseline.json
```

Also copy the raw `--in` JSONL next to the summary (`results/<host-id>-<surface>-baseline-sightings.jsonl`)
so a reader can see the individual sightings the summary was reduced from, not just the reduction.

### 4. Commit the artifact as evidence

Commit both files under `experiments/host-probe/results/`. The §11.3 matrix's _(probe)_ cells for
that host/surface reference these artifacts as the pinning evidence required by §11.6. **Always
record absences honestly** — a signal that was not observed (env var unset, hook never fired,
`roots/list` unsupported) is real, useful data; do not omit it or infer a value that was not
actually seen.

## Known limitations of this baseline pattern

- `record-mcp`'s channel-push notification (the richer-transport push itself, distinct from the
  MCP-server env/roots signals) may be silently dropped if the host's channel/push feature is
  research-preview-gated or off — see [`results/claude-code-cli-baseline.json`](./results/claude-code-cli-baseline.json)'s
  `notes` for exactly what could/couldn't be independently reconfirmed on the run that produced it.
- A short, single-turn `-p`/print-mode session cannot exercise idle- or compaction-triggered
  lifecycle hooks (Claude's `TeammateIdle`/`PreCompact`/`PostCompact`); a fuller probe needs a
  longer-lived or `--resume`d session. Note this explicitly in the artifact's `notes` rather than
  silently reporting those hook points as unfired-and-therefore-absent.

## Teardown

Throwaway. `experiments/host-probe/` itself is committed (per spec 006 §11.6, this harness and its
committed artifacts are the required evidence), but any scratch project directories created under
step 1 above are not — delete them when done.

## Artifact hygiene

Before committing a probe artifact, redact identifying values: replace the home directory in any
absolute path with `/Users/<user>` (or `<HOME>`) and each session UUID with a stable placeholder
(`<session-1>`, `<session-2>`, …; keep the mapping consistent within one probe run). The matrix
evidence needs key presence, mechanisms, and hook shapes — never real ids or personal paths.

## Read-only Codex owner diagnostic

`codex-owner.mjs` checks an **existing, explicitly supplied App Server control socket**. Use only
an endpoint documented/exposed by the host owner. It does not search the filesystem, inspect
private desktop IPC, launch an App Server, or load a persisted thread. A supported endpoint for
an existing desktop chat has not been established; do not infer one from a successful synthetic
socket test or a separate CLI App Server.

```bash
node codex-owner.mjs --socket /absolute/path/to/control.sock --thread EXISTING_THREAD_ID
# Optional total deadline, including connection and pagination (default 5000, maximum 60000ms):
node codex-owner.mjs --socket /absolute/path/to/control.sock --thread EXISTING_THREAD_ID --timeout-ms 10000
```

The command initializes the JSON-line connection, reads `initialize.userAgent` for the server's
self-reported version, checks `thread/loaded/list` (including pagination), reads identity and
workspace with `thread/read` and `includeTurns: false`, then rechecks loaded ownership. Its only
client messages are `initialize`, `initialized`, `thread/loaded/list`, and `thread/read`. It never
starts/resumes/forks a thread, starts/steers/interrupts a turn, sends observations, or grants
approvals. Peer requests, missing/unloaded identities, malformed metadata, connection errors,
timeouts, repeated cursors, over 100 pages, or over 1 MiB total response bytes cause refusal
(exit 1). Server error bodies and conversation previews are not printed or retained.
The final success check includes errors observed after the last valid response but before evidence
is returned, including other complete frames in the same parsing turn. The connection then closes;
this bounded snapshot does not wait for or certify future, unobserved peer activity.

Success (exit 0) reports `owner-observed`, identity/workspace signals, version, and observed read
methods. This is a point-in-time claim by the supplied server, **not an ownership lease**, an
independent authentication of that server, or proof that another client can safely deliver to it.
`surface` and `deliveryCapability` remain `unverified`; no lifecycle hook was exercised. This
partial diagnostic does not satisfy all of §11.6 or unblock the #316 adapter on its own.

Output contains the requested thread id and workspace path for local diagnosis. Apply the
artifact-hygiene substitutions above before committing real output; do not include conversation
history, source-message bodies, or private socket paths. Automated fixtures are synthetic and
must never be relabeled as live Codex evidence.
