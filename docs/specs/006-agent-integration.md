# 006 — Agent Integration & Delivery Transports

> **Status:** Draft
> **Depends on:** [000-principles.md](./000-principles.md), [002-runtime-delivery.md](./002-runtime-delivery.md)
> **Covers:** the adapter seam, the delivery-transport abstraction, the hook-state transport
> (current), the Claude Code **channel** transport (target), workspace/session binding,
> cross-transport deduplication, the availability/fallback contract, and the **multi-host adapter
> matrix** (target, §11) — what a Codex or Cursor adapter must provide alongside the existing Claude
> Code adapter, and which parts of this document are Claude-specific vs host-generic

---

## 1. Overview

This document specifies how AgentMon surfaces its already-materialized deliveries into a host
agent's session, and how that surface can be served by more than one **transport**. The runtime
(see [002](./002-runtime-delivery.md)) decides _what_ is worth delivering and tracks its lifecycle
(unread/claimed/acknowledged). This document is about the _last hop_: getting a `DeliveryClaim`
in front of the agent.

### Why a transport abstraction?

Today there is exactly one delivery surface — a per-session `hook-state.json` consumed by Claude
Code hooks ([002 §8, §11](./002-runtime-delivery.md)). Claude Code's **channels** feature offers a
second, richer surface: an MCP server that pushes events straight into the session's context. The
two are not competitors; they are two **transports** for the same durable deliveries. Modeling them
behind one seam keeps delivery semantics identical regardless of which surface a given environment
can use (PP4, AP1, AP6).

### Principles satisfied

| Section                                 | Principles         |
| --------------------------------------- | ------------------ |
| Transport seam & contract               | PP4, AP1, AP3, AP6 |
| Hook-state transport (current)          | PP4, AP1, BP2      |
| Channel transport (target)              | PP4, BP2, NP-CH    |
| Availability & fallback                 | PP7, NP-CH         |
| Multi-host adapter matrix (§11, target) | PP4, AP3, AP6, NP5 |

> **NP-CH (non-property, this doc):** AgentMon does **not** require Claude Code channels. Channels
> are a research-preview, version-gated, org-gated MCP surface (see §5). A transport that may be
> unavailable in restricted environments **MUST** be additive, never a dependency.

## 2. The Transport Seam

The current seam is the `AgentRuntimeAdapter` (`libs/core/src/adapter/types.ts`), which today encodes
one transport: it maps lifecycle events to hook names (`hookEventMap`), derives a
`hook-state.json` path, and materializes hook state. Verified: `libs/core/src/adapter/claude.ts`
(`claudeCodeAdapter`).

A **delivery transport** is the generalization. Every transport **MUST**:

- consume the same `DeliveryClaim` / `DeliveryEventSummary` the runtime already produces
  (`libs/core/src/runtime/types.ts`); it **MUST NOT** re-derive what is worth delivering;
- preserve urgency and lifecycle semantics ([002 §9](./002-runtime-delivery.md)) — high surfaces at
  `turn-interruptible` after the settle window, normal/low coalesce;
- mark surfaced rows **claimed**, and **MUST NOT** acknowledge them (BP2). Acknowledgement remains a
  separate, explicit act (SP4);
- respect projection — only **lead** sessions receive deliveries
  ([002 §6](./002-runtime-delivery.md)).

The channel runs out of process as an MCP server backed by the daemon's existing IPC
([002 §10](./002-runtime-delivery.md)). Its CLI delivery driver (§2.2) takes that IPC client as
an input. The runtime remains responsible for which session rows are eligible and how they are
claimed.

### 2.1 The Interpret adapter is upstream of transports, not a transport

> **Status: current** (G14, Refs #178). Marks the boundary an Interpret-stage AI-tool invocation
> crosses, now implemented behind the `InterpretAdapter` interface
> (`libs/core/src/adapter/interpret.ts`, concrete `createClaudeInterpretAdapter`). Formalizes
> the resolved decision from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S4, resolved §S5 item 3; ledger row **C45**); the runtime contract is
> [002 §1.1.8](./002-runtime-delivery.md#118-interpret-a-cheap-agentic-digest-via-the-users-own-ai-tool).

The optional **Interpret** stage ([002 §1.1.8](./002-runtime-delivery.md#118-interpret-a-cheap-agentic-digest-via-the-users-own-ai-tool))
invokes the **user's own installed AI tool** (e.g. `claude -p …`) to produce the `prose`-form digest
and apply the agentic significance gate. That invocation is **host-specific** and **MUST** live behind
an adapter boundary, exactly as hook names live behind the `claudeCodeAdapter` — and **never** in the
runtime core (the host-agnostic-core invariant, [002 §11.1](./002-runtime-delivery.md#111-the-agentruntimeadapter-contract),
AP3).

Crucially, this is **not** a delivery transport. A delivery transport (§2 above) **surfaces** an
already-produced `DeliveryClaim` into a session and **MUST NOT** re-derive what is worth delivering;
the Interpret adapter sits **upstream** of that — it helps **produce** the packet's `prose` content
(and may suppress it) **before** any transport surfaces it. The two boundaries do not overlap:
Interpret runs after Diff and before Deliver ([002 §1.1.1](./002-runtime-delivery.md#111-the-locked-stage-order));
a transport runs at Deliver. Because Agent Monitors **ships no model and holds no credentials**, the
Interpret adapter inherits the user's existing data-governance and egress posture by construction —
the same trust principle stated in [002 §1.1.8](./002-runtime-delivery.md#118-interpret-a-cheap-agentic-digest-via-the-users-own-ai-tool).

Verified: `libs/core/src/adapter/interpret.ts` — the `InterpretAdapter` interface and the concrete
`createClaudeInterpretAdapter` shell-out; `libs/core/src/runtime/service.ts` — `runInterpret` invokes
the adapter upstream of any transport (after Diff, before Deliver), never re-derived at Deliver.

### 2.2 Delivery driver (_current for channel_)

The CLI delivery driver (`apps/cli/src/delivery-core.ts`) owns reservation sizing, rendering and
sanitization through a shared render policy, direct-post preparation, and settlement. The adapter
declares its supported lifecycles, content limit and measurement unit, and whether it accepts
direct posts. Its `surface` operation receives the rendered payload and reports `confirmed`,
`unconfirmed`, or `failed`.

For an unsupported lifecycle the driver returns `idle` without previewing or reserving. The
reservation client MUST apply the same direct-post eligibility to preview and reservation so a
post that the adapter cannot surface stays available to a route that accepts it. The runtime
applies this eligibility to the previewed unread counts and before deciding whether high work
is pending and whether a normal reminder is due. For example, a route without direct-post support can lease a fitting high
monitor update or a standalone normal reminder while a post is pending. The channel uses the
established 20,000 UTF-16-code-unit content limit and accepts direct posts.

For a strict-cap `turn-interruptible` renderer, the driver MUST size whole events before
reserving and request only the selected event IDs ([002 §10.5](./002-runtime-delivery.md#105-exposed-socket-commands)).
For example, with a 20-byte cap, an 80-byte update ahead of a 2-byte update remains available
to other routes while the 2-byte update is leased and delivered. If no previewed event fits,
the driver returns `idle`. Renderers that support single-event truncation use the existing
ordered count limit and unread recovery marker (§5.5).

The driver MUST render and measure a standalone reminder before requesting its lease, including
on routes that support truncating a single event. For example, a 30-byte normal reminder stays
available to other routes when the driver polls with a 20-byte cap. The reservation request
identifies the approved reminder claim, including its unread counts. A changed reminder, a
delivery that replaces the approved reminder, or a newly due unmeasured reminder stays unleased.
If more high-priority work settles after the lease, the driver includes the pending-work marker
when the rendered reminder still fits. Otherwise it uses the measured reminder.

The channel's sizing preview records session activity when no claim is available
([002 §6.2](./002-runtime-delivery.md#62-inactivity-retirement-for-unverifiable-sessions-current)). When a running daemon
rejects the selected-preview request as unsupported, the channel writes a compatibility
diagnostic to stderr and uses the legacy preview and bounded reservation calls for that binding.

The driver uses the §5.5 sizing and recheck loop, then renders the accepted reservation.
It checks coverage and the content limit before preparing any offers. It prepares rendered
direct posts before calling `surface`, as required by §4.5.1. Only `confirmed` authorizes commit.
A failed or unconfirmed surface releases the reservation and leaves monitor work eligible for
another route. A failed release leaves the lease to expire. Prepared posts follow the existing
offer and unread-history rules in §4.5.1. A confirmed surface yields `surfaced` after commit or
`surfaced-uncommitted` if the lease has already lapsed. Commit errors propagate with an uncertain
result. For the channel, a missing confirmation source yields
`no-confirmation-source` before the driver starts (§4.5.2).

Verified by `apps/cli/src/delivery-core.test.ts`, `apps/cli/src/delivery-core.integration.test.ts`,
and the channel cycle and daemon integration tests
referenced in §4.5.2.

## 3. Hook-State Transport (Current)

The hook-state transport is the portable default and is fully specified in
[002 §8 (Hook State)](./002-runtime-delivery.md) and [002 §11 (Adapters)](./002-runtime-delivery.md).
Summary of its contract here: per-session `hook-state.json` is refreshed each tick; Claude Code hooks
read it at lifecycle points and surface reminders/claims. It binds at **session** granularity
(keyed by `(adapter, hostSessionId)`), so its unread/claimed accounting is exact per session.

This transport has **no external availability requirement** beyond the host's hook mechanism and is
the baseline every environment can use.

## 4. Channel Transport (Target)

> **Status: implemented.** The one-way push (§4.1), the two-way `agentmon_ack` tool (§4.3), and
> plugin packaging (the channel MCP now ships inside the `agentmonitors` activation plugin at
> [`agent-plugins/agentmonitors/.mcp.json`](../../agent-plugins/agentmonitors/.mcp.json) — a
> `.mcp.json` that runs `agentmonitors channel serve`, alongside the lifecycle hooks; see §5.6) all
> ship. `DeliveryEventSummary` now also carries `body` (the raw
> monitor instructions — see [002 §9.1](./002-runtime-delivery.md)), available to transports that
> want to surface the body alongside the title/summary. Remaining is an end-to-end **manual UAT**
> (channels are research-preview, so not CI-able) and optional fuller meta (§4.2 `object_key`). The
> UAT recipe lives at [`docs/uat/channel-transport.md`](../uat/channel-transport.md) — run it before
> treating this transport as regression-safe, and record the run there.
> See [roadmap.md](./roadmap.md) (G7, shipped).

A channel is an MCP server Claude Code spawns over stdio that pushes events into the session as
`<channel …>` tags. AgentMon ships a channel server that bridges the daemon's deliveries onto that
surface. (Channel mechanism reference:
<https://code.claude.com/docs/en/channels-reference.md>.)

### 4.1 Mechanism

> **Status: implemented** as the `agentmonitors channel serve` command
> (`apps/cli/src/commands/channel.ts`, [005 §13](./005-cli-reference.md)). It resolves its session
> via `CLAUDE_CODE_SESSION_ID` (§4.4), polls `claimDelivery('turn-interruptible')` over the daemon
> socket, and pushes each returned claim. (The two-way ack tool is §4.3; packaging is the
> `agentmonitors` activation plugin — §5.6.)

The AgentMon channel server:

- declares the channel capability: `capabilities.experimental['claude/channel'] = {}`;
- connects to the AgentMon daemon over its existing Unix-socket IPC
  ([002 §10](./002-runtime-delivery.md)) — it is a thin MCP front-end over the same surface that
  `hook claim` / `events` already use, not new core logic;
- surfaces each settled `DeliveryClaim` with **reserve → commit/release**
  semantics (§4.5.1), so a rejected or disconnected push never permanently
  consumes the delivery;
- resolves that socket with a precedence deliberately **different** from
  `resolveManualDaemonSocketPath` (issue #335, used by the manually-typed `session`/`events`/`hook`/
  `daemon` commands): an explicit `--socket` still wins outright, but an **enabled** workspace's
  persisted-or-derived per-workspace socket now wins over `AGENTMONITORS_SOCKET` — not just over the
  bare global default (issue #358) — because `channel serve` is spawned automatically (like a hook,
  with no flags) and a stale env var left over from a different workspace must never cross-connect
  it to that other workspace's daemon (a session-isolation break) or a dead socket. Only a
  not-enabled workspace falls back to `AGENTMONITORS_SOCKET`, then the global default. This mirrors
  the isolation guarantee `hook deliver` already enforces (§5.0/[005 §12](./005-cli-reference.md))
  by refusing to fall back past an enabled workspace's own socket;
- pushes each settled `DeliveryClaim` for its bound session as a `notifications/claude/channel`
  event.

### 4.2 Notification field schema

The runtime's existing `DeliveryClaim` renders into the channel notification's two params. Field
conventions follow the bundled reference channels (snake_case identifier keys, string-only values,
multi-values flattened):

- **`content`** (string): the rendered delivery — see the content contract in §4.2.1. AgentMon
  authored/observed text is **untrusted** (see §4.6).
- **`meta`** (`Record<string,string>`): routing/context attributes. Keys **MUST** be identifiers
  (`[A-Za-z0-9_]`); hyphens are silently dropped by the host, so kebab fields are converted:

  | meta key      | value                                                 | notes                                                                                                                                                                                                                                                                                                                               |
  | ------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `monitor_id`  | the monitor's ID                                      | single-event claims only, and only when `coalescedReminder` is absent (below)                                                                                                                                                                                                                                                       |
  | `urgency`     | `low` \| `normal` \| `high`                           |                                                                                                                                                                                                                                                                                                                                     |
  | `object_key`  | the event `objectKey`                                 | sanitized (§4.6)                                                                                                                                                                                                                                                                                                                    |
  | `event_id`    | the durable event ID                                  | passed back by the ack tool (§4.3); single-event claims only, and only when `coalescedReminder` is absent (below)                                                                                                                                                                                                                   |
  | `event_count` | number of pending events, stringified                 | coalesced events for a body-injection claim; the session's **unread total** for a reminder claim (§4.2.1) — never `0`; for a cross-monitor-coalesced claim (`coalescedReminder` set, issue #441), `events.length + coalescedNormalCount` — the surfaced high events PLUS the folded-in normal rows, since both are claimed together |
  | `lifecycle`   | `turn-interruptible` \| `turn-idle` \| `post-compact` |                                                                                                                                                                                                                                                                                                                                     |
  | `delivery_id` | a fresh random identifier per push (32 lowercase hex) | every push, including generic reminders that name no events; the host confirms a push by this identifier ([§4.5.2](#452-commit-only-on-host-confirmed-surfacing)) — it is not an event identifier and is never passed to the ack tool                                                                                               |

  **Cross-monitor-coalesced claims** (`DeliveryClaim.coalescedReminder` set, issue #441 §4.2.1 below):
  `monitor_id`/`event_id` are **never** emitted, even when `events.length === 1` — a coalesced claim
  always claims additional normal-urgency rows alongside its high event(s) (`claimDelivery` claims
  `surfacedCandidates` **and** `normalPending` together), so routing per-event meta to that one
  event's own IDs would invite a scoped ack (via `agentmon_ack`) that leaves the coalesced normal rows
  claimed-but-unacknowledged and outside that scoped acknowledgment. Those rows still require
  explicit handling and acknowledgment, even though fresh pending work remains eligible under
  002 §9.2. Such a claim is always summarized at the claim level, identically to a claim with
  multiple events.

The `source` attribute on the rendered `<channel>` tag is set by the host from the MCP server name
(e.g. `agentmonitors`), not by `meta`.

> **Stage-1 coverage.** The one-way server renders from a `DeliveryClaim`, whose
> `DeliveryEventSummary` carries `eventId`, `monitorId`, `urgency`, `body` (the raw monitor
> instructions), `diffText` (the change summary; optional), etc. but **not** `objectKey`. So stage 1
> emits `lifecycle`, `mode`, `event_count`, `urgency`, and (for a single event) `monitor_id` and
> `event_id`. `object_key` is target and requires further enrichment; it is not yet emitted.

#### 4.2.1 `content` rendering contract

> **Status: implemented.** `apps/cli/src/channel-render.ts`, sharing the per-event block builder
> `apps/cli/src/delivery-event-render.ts` with the hook-deliver transport (§5.1).

The channel is a **rendering surface over the same semantics** as the hook-deliver transport — "same
events, same urgency … only the surface" (§6). The tag body therefore carries the **same event
content the hook path injects**, not a lesser summary. Two claim shapes render differently:

- **Body-injection claim** (a settled high-urgency delivery, or a `post-compact` recap — `events` is
  populated): `content` renders **one block per event**, joined by a blank line. Each block is the
  transport-shared per-event block:

  ```text
  ### <monitor_id> (<urgency>)
  <title — the monitor's authored name, 002 §5.4>
  <newer-event line, only when the event has `newerEvent`>
  <objectDetail — the source's per-object text, omitted when identical to the title OR the body>
  <digest — the recipient-visible summary (Interpret digest when produced), omitted when identical to the title, the body, OR the objectDetail line above>

  <body — the monitor author's instructions for this event>

  Changes:
  <bounded diffText — the change summary>
  ```

  When the event has `newerEvent` (002 §9.5), the block carries
  `Not the latest: a newer change to the same object is recorded: <summary>` on one line, sanitized
  like every other field. It comes directly after the title, so an oversized detail, digest or body
  cannot push it out of a truncated block.

  When the event has `currentValue` instead of a diff (002 §9.1), the block ends with `New value:`
  and that value with **every line prefixed `| `**, so remote content cannot pass for an event
  heading or an acknowledge instruction. The framed value is bounded to the same 800 chars with
  `… (new value truncated)`, also added when `currentValueTruncated` is set; an empty or
  whitespace-only value renders as `(empty)`.

  The detail line is `DeliveryEventSummary.objectDetail` — the source's **deterministic** per-object
  text, never an Interpret digest (002 §1.1.8) — and it is what names the specific object that moved
  (`` `Git ref change: docs/specs/001.md (modified)` ``). It is omitted in two cases: when it repeats
  the title, which happens for a monitor with no authored `name` (002 §5.4's fallback); and when it
  repeats the body, which happens when a source supplies only `title` + `body` and materialization
  derives the absent `Observation.summary` from `body` (002 §5.1) — without this second check the body
  would render twice, once as the detail line and once below it. An additional digest line renders
  `DeliveryEventSummary.summary` — the recipient-visible field, which is an Interpret digest when one
  was produced for this recipient (§1.1.6/§1.1.8 of 002) — whenever it says something the lines above
  do not: it is omitted when it equals the title, the body, OR the `objectDetail` line (the common
  case where no digest was produced and `summary` degrades to the same deterministic chain as
  `objectDetail`, which would otherwise duplicate that line). This keeps both a multi-object source's
  object identity AND a successful Interpret summarization in the delivered text — dropping either
  would either silently lose which object an event is about, or silently discard the digest a
  multi-object `prose` monitor relies on (issue #449 review). The `Changes:` section appears only
  when the event carries a non-empty `diffText`. The change
  summary is **bounded** per event (currently 800 chars) with an explicit elision marker
  (`… (change summary truncated)`) — a raw diff can be arbitrarily large and the tag body lands in
  the agent's context window (§4.6). This is exactly the block the hook-deliver transport renders
  into `additionalContext` (§5.1); the only per-transport difference is content sanitization (the
  channel strips `<>[]` for tag safety, §4.6; the hook path preserves them) and the ceiling each
  applies (the hook path bounds a single turn's `additionalContext` at 4000 chars; the channel packs
  WHOLE blocks under its own, much larger content ceiling — §5.5 below). When the claim carries a
  coalesced normal-urgency reminder (`coalescedReminder` set, 002 §9.1.1), a cap-reserved footer is
  appended after the packed blocks: the runtime's transport-neutral reminder body **plus this
  transport's own acknowledge action step** (the `agentmon_ack` phrasing, identical to the reminder
  claim below — §5.1.1), so the coalesced reminder is self-sufficient and actionable rather than a
  bare "changes are pending" line.

- **Reminder claim** (`normal`/`low` — no event bodies, only a coalesced advisory `message`):
  `content` renders that generic message, sanitized for tag safety, **plus this transport's own
  action step** appended after it (§5.1.1, PR #445 review finding 2) — the runtime's message alone no
  longer names a CLI verb, so the channel appends "Run `agentmonitors events list --session <id>
--socket <path> --unread` to see them, then call the agentmon_ack tool with the event_id values of
  the ones you handled." Inspection is a **prerequisite**, not an "or" alternative to acking (§5.1.1,
  PR #445 review, round 2, finding 2) — a no-argument `agentmon_ack` call acknowledges every unread
  event across every urgency band, so the wording sequences list-then-scoped-ack rather than
  presenting the tool call as a shortcut around inspection. This combined string is still
  bounded by {@link MAX_CHANNEL_CONTENT} (PR #445 review finding 5) — latent today since the reminder
  is short, but this was previously the one render path in the file without the #442
  defense-in-depth ceiling — with **no** body injection.

`renderChannelEvent` renders **every event in the `DeliveryClaim` it is given**, in the common case —
it never drops a WHOLE block to fit a cap. The channel surface IS bounded (§5.5), but primarily by
packing WHOLE event blocks under a content ceiling **before reserving**, not by cutting an
already-claimed render: `channel serve` previews the settled high-urgency delivery, sizes how many
whole blocks fit
(`packChannelEventsUnderCap`, `apps/cli/src/channel-render.ts`), and reserves/claims exactly that many
(`reserveDelivery`'s `maxEvents`) — mirroring exactly how the hook-deliver transport sizes its
`additionalContext` cap (§5.1, issue #299). This is what makes boundedness compatible with §5.5's
**claimed-set-equals-rendered-set** invariant: capping the assembled `content` **after the claim was
already reserved** would have dropped later blocks from the rendered tag while the whole claim was
still eligible to be committed, silently omitting claimed-but-unrendered events — rendering (the
push) runs before the commit that marks monitor rows claimed (§5.5). Any
settled-high events that do not fit stay pending and
re-deliver on a later poll, with an explicit, bracket-free deferral marker appended to `content` (never
`<`/`>`/`[`/`]`, so it needs no `contentValue` sanitization pass of its own). Only the **per-event**
change summary is bounded independently of packing (above, and §4.6), so no single untrusted diff is
dumped wholesale regardless of how many events fit.

**Exception: a single reserved monitor event whose own block alone still exceeds the ceiling.** Sizing upstream cannot rule out this pathological case — `packChannelEventsUnderCap`
deliberately returns at least 1 for a non-empty preview (forward progress, §5.5), and a reserve can
race the earlier preview so the actually-reserved event was never measured. Only in this one case
does `renderChannelEvent` cut an already-reserved (not yet durably claimed) block: it mid-truncates
the lone event at a Unicode code-point boundary and appends a
DIFFERENT marker than the deferral marker above, because — unlike the deferred-remainder case, where
the whole block stayed unclaimed and genuinely re-delivers later — this render happens BEFORE the
reservation is committed, so at render time it is genuinely unknown which of THREE outcomes the commit
that follows will land on (issue #442, PR #442 round-12 review — collapsing these to two conflates a
definite outcome with a genuinely uncertain one): a commit that **resolves non-null** means the row is
claimed until its claim TTL expires or it is acknowledged; a monitor commit that **resolves null** (the
reservation's lease already lapsed, `'surfaced-uncommitted'`) means the row was definitely never
claimed and stays eligible for at-least-once redelivery; a commit that **rejects** (an IPC/transport
error) is neither of those — the daemon may have applied it before the response was lost, so whether
the row ends up claimed or still pending is genuinely UNCERTAIN, not a guaranteed redelivery (§5.5 has
the full mechanics and the reason the two markers must differ, and why the marker itself stays
outcome-neutral across all three cases). That marker names the exact, session- and socket-scoped
`agentmonitors events list --session <id> --socket <path> --unread` command (the socket path
transport-safe-escaped, issue #442, PR #442 round-8 review — see §5.5) as the recovery path that holds
regardless of that outcome, for the full, still-unread event — never the bare `--unread` form (`events
list --unread` requires `--session`, §5).

**Mixed case: the oversized single event AND a genuinely deferred remainder (issue #442, PR #442
round-12 review).** `moreDeferred` can be true in the SAME render as the mid-truncation exception above
— the claim's one (oversized) event is the only one actually reserved, but additional, distinct
settled-high work exists beyond it and stays genuinely pending. The two facts do not overlap (this
event's own cut tail vs. a separate deferred event) and neither implies the other, so `renderChannelEvent`
appends BOTH markers — the truncation marker above AND the deferral marker — sized together within
`MAX_CHANNEL_CONTENT`; appending only the truncation marker would silently drop the "more work is
pending" signal and violate this section's candidate-growth guarantee. This mirrors the hook-deliver
transport's `renderHookDelivery`, which renders both of its analogous markers in the identical mixed
case (§5.5).

A body-injection claim that rendered only its **title** — dropping the monitor body and the change
summary — is a **defect on this surface**, not a lighter rendering: the receiving agent would have to
already know what the monitor meant and separately run `events list` to see what changed, defeating
push delivery.

### 4.3 Two-way: acknowledgement tool

> **Status: implemented.** `agentmonitors channel serve` declares `capabilities.tools` and exposes
> the `agentmon_ack` tool (`apps/cli/src/channel-ack.ts`), routing it through `events.ack`. Arguments
> are validated defensively at the MCP boundary (`parseAckArgs`).

To close the unread→acknowledged loop in-session, the channel server **MAY** be two-way
(`capabilities.tools = {}`) and expose an acknowledgement tool, e.g.:

```jsonc
{
  "name": "agentmon_ack",
  "description": "Acknowledge AgentMon events surfaced in this workspace",
  "inputSchema": {
    "type": "object",
    "properties": {
      "event_ids": {
        "type": "array",
        "items": { "type": "string" },
        "description": "Event IDs from the <channel event_id=...> tags. Omit to acknowledge all unread, except any rows still leased by an in-flight delivery push, which stay unread until that push resolves.",
      },
    },
  },
}
```

The handler routes through the daemon's existing `events ack` IPC path. Following the reference
channels' "outbound gate" pattern, the server **MUST** re-authorize that each `event_id` belongs to
the bound session/workspace before acking. `events.ack` does this: if any id is not one of the bound
session's events, the call fails, naming those ids, and nothing is acknowledged
([005 §11.2](./005-cli-reference.md#112-events-ack)). An event can be retracted after it was shown, so
an agent whose call fails this way should retry without the named ids. The tool result reports how many events were
acknowledged. (Permission relay is **out of scope** — see §6.)

### 4.4 Workspace/session binding

Both identity signals a channel server needs are available to a process **spawned as an MCP server**.
The two **workspace** signals are **documented**; the **session-id** signal is **empirically observed
but undocumented**, so it is treated as observed behavior backed by a documented fallback:

- **`CLAUDE_PROJECT_DIR`** (documented) — set to the workspace path, and the server's cwd is the same
  path. <https://code.claude.com/docs/en/mcp.md>: "Claude Code sets `CLAUDE_PROJECT_DIR` in the
  spawned server's environment to the project root."
- **`roots/list`** (documented) — answered, returning the workspace as a single `file://` root (same
  reference: "Your server can also call the MCP `roots/list` request, which returns the directory
  Claude Code was launched from").
- **`CLAUDE_CODE_SESSION_ID`** (undocumented; empirically present) — inherited by the MCP-server
  subprocess and equal to the host session id (note the variable is `CLAUDE_CODE_SESSION_ID`, **not**
  `CLAUDE_SESSION_ID`). The current MCP reference documents only the two workspace signals above; it
  does **not** list `CLAUDE_CODE_SESSION_ID`. Its presence is confirmed empirically by the
  `experiments/channel-probe` run (Claude Code 2.1.157; see [roadmap.md](./roadmap.md) G7) and
  **re-confirmed against Claude Code 2.1.160** — in a live session the variable is present in
  MCP/child-process environments and its value exactly equals the live session id. Because this is
  observed-not-contracted, the workspace-binding fallback below is the robustness hedge if a future
  host stops setting it.

> **Contrast with hooks — different transport, different mechanism (and a real trap).** A Claude Code
> **hook** does **not** read its session id from `CLAUDE_CODE_SESSION_ID`: per
> <https://code.claude.com/docs/en/hooks.md> a hook receives `session_id` in its **stdin payload**,
> and the documented hook environment variables are `CLAUDE_PROJECT_DIR` / `CLAUDE_PLUGIN_ROOT` /
> `CLAUDE_PLUGIN_DATA` / `CLAUDE_EFFORT` / `CLAUDE_ENV_FILE` / `CLAUDE_CODE_REMOTE` — the session id is
> **not** among them. That is why the hook-deliver transport (§5.0) reads `session_id` from stdin
> while the channel server reads `CLAUDE_CODE_SESSION_ID` from its environment: a hook is a short-lived
> per-event command whose session context arrives as the event payload, whereas the channel server is
> a long-lived MCP subprocess with no per-event stdin (its stdin is the JSON-RPC channel), so it
> relies on the inherited process environment. Both resolve the **same** host session id; do not
> "unify" them onto one mechanism — each uses the channel its runtime actually provides.

Binding strategy, in preference order:

1. **Session binding (preferred — confirmed available):** read `CLAUDE_CODE_SESSION_ID` and bind
   directly to that host session. Unread/claimed accounting is then exact, matching the hook-state
   transport's precision, and the multi-lead ambiguity below does not arise. The channel server
   **MUST** confirm this id corresponds to a tracked AgentMon session — i.e. the same value the
   `SessionStart` hook passed to `session open --host-session-id …` (the runtime opens the session;
   the channel transport only attaches to it).
2. **Workspace binding (fallback):** if `CLAUDE_CODE_SESSION_ID` is absent (e.g. a future host that
   does not set it), read `CLAUDE_PROJECT_DIR` (or `roots/list`) for the workspace `W` and surface
   the lead session(s) projected for `W` ([002 §6](./002-runtime-delivery.md)).

**Single-lead-session assumption (workspace-binding fallback only).** When `W` has exactly one active
lead session (the common case), workspace binding is equivalent to session binding and unread/claimed
accounting is exact. When `W` has multiple concurrent lead sessions, the channel server **MUST**
degrade rather than guess: it surfaces the workspace's unread but **MUST NOT** claim on behalf of an
ambiguous session; the per-session hook-state transport (§3) remains the accurate surface in that
case. The runtime can detect the multi-lead condition because it tracks all sessions. Session
binding (1) avoids this case entirely, which is why it is preferred.

### 4.5 Cross-transport deduplication

Both transports key off the same `session_event_state`. When the channel transport surfaces a
delivery it marks the underlying rows **claimed** (BP2), so the hook-state transport sees them
already claimed and suppresses the duplicate reminder. No new dedup mechanism is required — the
existing claimed state ([002 §7](./002-runtime-delivery.md)) is the dedup boundary across transports.
The channel marks monitor rows claimed only once the host confirms it surfaced the push
([§4.5.2](#452-commit-only-on-host-confirmed-surfacing), issue #535); a push the host did not confirm
leaves monitor work to the hook transport.
Direct posts use a durable offer claim before output, as described in §4.5.1.

While a channel push is **in flight** — reserved but not yet committed (§4.5.1) — its rows are
**leased**: hidden from the hook transport's claim decision exactly as a claimed row would be, so the
two transports still cannot double-surface the same event during the push window. A lease is neither
a claim nor an acknowledgement. A transport consumes direct-post offers before output and commits
monitor claims after output.

### 4.5.1 Transport-state semantics: reserve → commit / release

> **Status: implemented** (issue #300). Verified: the core `reserveDelivery` / `commitDelivery` /
> `releaseDelivery` methods (`libs/core/src/runtime/service.ts`, backed by the in-memory
> `DeliveryReservationRegistry`), the channel's `hook.previewSelected` / `hook.reserveSelected` /
> `hook.commit` / `hook.release` daemon IPC methods, `runChannelDeliveryCycle`
> (`apps/cli/src/commands/channel.ts`), and the tests in
> `libs/core/src/runtime/delivery-reservations.test.ts` and `apps/cli/src/commands/cli.integration.test.ts`
> ("channel reserve → commit/release delivery cycle").

For **monitor events**, a transport that surfaces claims over a **fallible** channel (the channel MCP push can reject or the
transport can disconnect) **MUST NOT** mark a delivery claimed **before** it has actually surfaced it
— a claim timestamp (`first_notified_at`) means "**was surfaced**". Marking claimed first means a
transient push failure starts the claim TTL: the hook transport suppresses those rows until the
claim expires (§4.5) even though nothing surfaced them
(a P1 delivery-loss violation of the additive/fallback guarantee, §6/NP-CH).

The channel therefore surfaces monitor claims in three steps, per poll:

1. **Reserve** (`hook.previewSelected` → `hook.reserveSelected`): size the claim and **lease** the
   selected rows (§2.2, §4.5). The rows stay `unread` and **unclaimed**.
2. **Push** the claim as the `notifications/claude/channel` event.
3. Once the **host confirms** the push reached the session (§4.5.2), **commit** (`commitDelivery` →
   `hook.commit`): now mark the reserved rows claimed ("was surfaced", BP2 — still **not**
   acknowledged, SP4). A push call that merely resolves is not confirmation. On a **failed /
   disconnected** or **unconfirmed** push, **release** (`releaseDelivery` → `hook.release`): drop the
   lease so the rows return to `pending`, where the hook transport re-delivers them. The channel
   itself does not retry: after such a push it stops pushing for the rest of its process (§4.5.2).

Monitor delivery guarantees (issue #300):

- **No claim before surfacing.** `first_notified_at` is written only at commit, so a claim timestamp
  is always truthful ("was surfaced").
- **Failed pushes fall back.** A released (or self-expired) reservation leaves the rows `pending`, so
  the hook transport delivers them durably (§6/§6.1). The channel does not retry them: a failed or
  unconfirmed push ends its pushing for the rest of its process (§4.5.2).
- **Successful sends stay deduplicated only once the commit resolves non-null.** The lease (during
  the push) hides the rows from the hook transport for the in-flight window, but that hiding becomes
  a durable claim only after `commitDelivery` resolves **non-null**; a **null** resolution means the
  reservation's lease had already lapsed and the rows were never marked claimed at all (see below).
- **Rows stay unacknowledged throughout.** Neither reserve, commit, nor release acknowledges;
  acknowledgement remains the separate, explicit `agentmon_ack` / `events ack` act (§4.3, SP4).
- **At-least-once, never at-most-once — three distinct commit outcomes, not two.** After a
  successful push, `commitDelivery`'s outcome is one of three, and they are **not**
  interchangeable:
  1. **Resolves non-null** — the commit landed; the rows are now claimed ("was surfaced").
  2. **Resolves null** — the reservation's lease had already lapsed (for example, a daemon
     restart dropped the in-memory lease) before the commit could apply; the rows are
     **definitely** still `pending` and re-deliver via the hook path or the next poll.
  3. **Rejects** — an IPC/transport error on the commit call itself. Whether the daemon applied the
     commit before the response was lost is **genuinely uncertain**: the rows may be claimed, or may
     still be `pending`. The transport MUST treat this case as distinct from (2), never assuming
     "uncommitted" — it reports the uncertainty rather than asserting either state. The channel
     writes the uncertainty to stderr and retains the host confirmation in its heartbeat.
     Cases (2) and (3) both mean the transport **MUST NOT** treat the push as a successful claim, but
     only case (2) is a **known** re-deliverable-pending state; case (3) is a possible **duplicate**
     surface in that rare window, never a **lost** delivery (the safe direction, PP1).

While a reservation is in flight, the **diagnostic and hook-state projections are lease-aware too**:
the `hook deliver --debug` diagnosis (§5.2.1) and the per-session hook-state file
([002 §8](./002-runtime-delivery.md)) exclude leased rows from "pending claimable work", so they never
advertise a row the reservation makes momentarily unclaimable — staying consistent with what a claim
would decide. Reserving and releasing refresh the hook-state projection so it tracks the lease as it
is taken and dropped. (Leased rows remain **unread** — a lease is not an acknowledgement — so recap
and `events list --unread` still show monitor events. A direct post held by a live lease
stays visible in unread details and is ineligible for a second recap offer while leased.)

The reservation registry is **in-memory and daemon-local**: both transports drive the one daemon
runtime (§6.1). Losing a lease (daemon restart or an abandoned reservation) makes unconsumed
offers and uncommitted monitor claims eligible again.
A reservation self-expires after a short ceiling so a holder that neither commits nor releases cannot
hide rows from the hook transport indefinitely.

**Direct-post offers (_current_).** After rendering and before sending output, both transports
MUST call `hook.preparePosts` with the reservation and the IDs of the rendered posts. A partially
rendered post also carries its truncated event ID. The daemon consumes those offers in SQLite and
grants permission to send the payload once. After successful output, `hook.commit` applies monitor
claims and clears any remaining deadline for the truncated post in the same delivery transaction.
For example, if a hook writes a post and loses its commit, replaying the keyed request after
restart recovers the same ID and the consumed offer stays settled. A required-acknowledgement
post with remaining scheduled offers becomes eligible only at its next deadline. A consumed
final offer has no next deadline. Session-scoped unread history retains the full post.

A crash or lost permission reply between consuming the offer and writing output can skip that
presentation. If the transcript is lost after the channel opens it and obtains a delivery,
the channel still attempts the push. A failed or unconfirmed push leaves prepared offers consumed.
Later scheduled offers and unread history remain available. The direct-post integration tests exercise
a lost hook commit, a failed hook write with a reopened database, and a successfully presented
truncated post.

### 4.5.2 Commit only on host-confirmed surfacing

> **Status: implemented** (issue #535). Verified: `scanClaudeTranscriptForChannelPush` in
> `libs/core/src/adapter/claude-transcript.ts`, the transcript confirmer
> (`apps/cli/src/channel-push-confirmation.ts`), the hook-recorded transcript location
> (`apps/cli/src/host-evidence-record.ts`), the per-process route state
> (`apps/cli/src/channel-route.ts`), `runChannelDeliveryCycle` in `apps/cli/src/commands/channel.ts`,
> and the channel tests in `apps/cli/src/commands/cli.integration.test.ts`,
> `apps/cli/src/commands/channel-delivery-cycle.test.ts` and
> `apps/cli/src/commands/transport-health.integration.test.ts`.
> [`docs/uat/channel-transport.md`](../uat/channel-transport.md) Part C records the standalone
> flagged and unflagged probe on Claude Code 2.1.335.

A resolved push call proves nothing: a host that loaded the channel server without a channel
listener drops the event and still reports success (§12.6). A channel commit **MUST** therefore rest
on **host evidence** that the push reached the session, and the evidence **MUST NOT** cost a model
turn. A model-facing probe, such as a check event the agent must answer through a tool, is out of
contract: it spends input tokens, and after the host's prompt-cache window it resends the whole
conversation.

- **The confirmation step.** Sending the notification and observing host confirmation share one
  **5-second** deadline, within the reservation's 30-second ceiling. The channel polls for
  evidence every 200 ms after the send resolves. A rejected send, a send still pending at the
  deadline, or missing confirmation by the deadline **releases** the reservation so the hook path
  delivers pending monitor work (§6.1). Evidence first observed at or after the deadline never
  authorizes a commit. The host may still surface the late push, causing a duplicate (PP1).
- **Matching a push.** Each push carries a fresh random `delivery_id` in its notification metadata
  (§4.2), including generic reminders that name no events. Confirmation matches on that identifier,
  never on content alone.
- **Claude Code evidence.** In Claude Code 2.1.335, the session transcript records the accepted
  push in a channel-origin user entry. The separate `enqueue` and `dequeue` queue operations
  carry no message content. In the unflagged probe the host wrote no transcript. Confirmation
  uses a complete line appended **after** the push began whose JSON entry has:
  - `type: "user"`, `message.role: "user"`, `isMeta: true`, and `sessionId` equal to the channel's
    bound host session.
  - `origin.kind: "channel"` and `origin.server` exactly equal to the host-assigned identity
    configured with `--host-server-name` (default `agentmonitors`). The standalone probe uses
    `amprobe`. The shipped plugin explicitly configures `plugin:agentmonitors:agentmonitors`.
  - String `message.content` wrapped in `<channel …>…</channel>`. The opening tag must carry
    one `source` attribute equal to `origin.server` and one exact `delivery_id="<id>"` attribute
    for this push's identifier.

  The transcript format is undocumented host behaviour, so parsing it belongs to the Claude adapter
  (`libs/core/src/adapter/`), never to the runtime core.

- **Where the transcript is.** Claude Code passes `transcript_path` to its hooks. The Claude
  `session start` and `hook deliver` handlers record that path alone in
  `<dataRoot>/agentmonitors/host-evidence/claude-transcript-<sanitized host session id>.json`
  (`{schemaVersion, hostSessionId, transcriptPath, observedAt}`), accepting it only when it is
  absolute and names `<hostSessionId>.jsonl`. A later hook replaces the record (for example after
  the host moves the transcript). An unchanged report refreshes `observedAt` once it is an hour old,
  and a record is pruned 14 days after its `observedAt`, so only sessions that stopped reporting are
  pruned. The channel reads the record for its bound session when it pushes.
- **Read-only and bounded.** Before reserving or preparing any work, the channel opens the
  transcript read-only and without blocking, refusing symlinks and non-regular files. It reads
  through the same descriptor, starting at the size immediately before the send. Only complete
  lines containing the delivery id are parsed, regardless of JSON key order. The scan reads at
  most 8 MiB of appended transcript in total. It buffers an incomplete final line across polls,
  resumes at the next unread byte, and discards transcript contents after confirmation ends. A changed file identity,
  truncation below the read offset, missing path, or read error leaves the push unconfirmed.
- **No evidence means unproven, never loss.** If no transcript location is recorded or the file
  cannot be opened when the push would start, the channel does not push: it leaves the rows to the
  hook path and tries again on the next poll. After an unconfirmed or failed push the channel marks
  its route **unproven** for the rest of its process and stops pushing, so a session without a
  listener is not re-pushed every poll and a session whose evidence cannot be read does not see each
  event twice. Losing the evidence source after a confirmed push also stops pushing. The hook path
  can deliver pending monitor work while the channel route is unproven if a hook route is available. A new channel
  process starts unproven again and proves the route on its first confirmed push, even when the
  daemon's commit reply is lost.
- **Other hosts.** A host adapter with no confirmation source never confirms, so its channel route
  stays unproven and the hook path delivers. Adding channel delivery for a new host means adding that
  host's confirmation source.
- **Reporting.** The channel heartbeat carries the route (§12.4): `state` `confirmed` or `unproven`,
  `evidence` (`no-push-yet`, `no-transcript`, `unconfirmed-push`, `push-failed`, `confirmed-push`),
  and `lastConfirmedAt`. `doctor` reports a running channel as listening only while its route is
  confirmed. It raises `channel-route-unproven` otherwise and calls for a restart if a formerly
  confirmed process loses its evidence source ([005 §15](./005-cli-reference.md)). `verify`
  reports _confirmed_, _unproven_, _not running_, or _unavailable_. An unreadable registry,
  an unreadable channel file, or a newer heartbeat format (§12.9) yields _unavailable_ unless
  a readable heartbeat proves confirmation.
  Its pass is evidence from the verification session alone.

### 4.6 Content safety

Channel `content` is injected directly into the agent's context, and AgentMon event content can carry
text from watched sources (API bodies, file diffs) that AgentMon does not control. Therefore, for any
transport that injects content:

- `meta` string values **MUST** be sanitized against tag-breakout characters (strip
  `/[<>\[\]\r\n;]/`, matching the reference channels' `safeName`/`safeAttName`);
- surfaced `content` **SHOULD** be bounded/summarized rather than dumping full untrusted bodies;
- identity/routing references (`object_key`, paths) belong in `meta`, never interpolated into
  `content`, because `content` is attacker-influenceable.

This concern is not new to channels — the hook-state path surfaces the same content — but channels
make injection more direct, so it is stated here as a transport-level requirement.

## 5. Hook-Deliver Transport (Current — Plan D)

> **Status: implemented.** `agentmonitors hook deliver` (`apps/cli/src/commands/hook.ts`).

The **hook-deliver transport** is a CLI command designed to run directly inside a Claude Code
lifecycle hook. When invoked it reads the hook payload from **stdin**, claims any pending deliveries
for the session, and emits them as **advisory, non-blocking `additionalContext`** injected into the
agent at the turn boundary — the same format any hook can use to surface information without blocking
the tool call.

Because only some events honor `additionalContext` (see §5.4), the command derives the delivery
lifecycle from the firing event and **emits nothing** for events that would ignore the context. The
hook config is therefore the same single command line for every event: `agentmonitors hook deliver`.
The default output remains the Claude Code hook wire JSON; `--format json` selects that same wire
shape explicitly, while `--format text` prints only the rendered `additionalContext` for manual
inspection.

This transport is fully self-contained (no MCP server, no channel capability requirement) and works
in any environment that can run Claude Code hooks.

### 5.0 Input contract (stdin JSON)

Claude Code delivers hook input as a **JSON object on stdin**, not as environment variables. There
is **no `CLAUDE_CODE_SESSION_ID` environment variable** in a hook invocation — relying on one would
silently no-op in real sessions. The command reads all of stdin, parses it as JSON, and uses:

| Payload field     | Used for                                                                         |
| ----------------- | -------------------------------------------------------------------------------- |
| `session_id`      | the host session id, matched against tracked AgentMon sessions (no env fallback) |
| `hook_event_name` | the firing event, mapped to a delivery lifecycle (§5.4) and echoed in the output |
| `cwd`             | the workspace path for Codex, and for Claude Code without `CLAUDE_PROJECT_DIR`   |

The read is robust: if stdin is a TTY or empty/unparseable, the payload is treated as `{}` (the
command never hangs waiting for input).

**Workspace (_current_, issue #876):** Claude Code's `cwd` follows the agent after it runs `cd` or
enters a worktree, while the documented hook environment variable `CLAUDE_PROJECT_DIR` stays at the
directory the session started in (<https://code.claude.com/docs/en/hooks>). For Claude Code the
workspace is `CLAUDE_PROJECT_DIR`, then `cwd`, then the process cwd. For Codex it is `cwd`, then the
process cwd. The chosen path is made absolute and normalized, without resolving symlinks
(_current_, issue #877). `channel serve` normalizes its `--workspace` or `CLAUDE_PROJECT_DIR` value the
same way.

This stdin contract is shared by **all hook-invoked commands** — `hook deliver` **and** the lifecycle
commands `session start` / `session end` (§5.6). All three derive the host session id from
`session_id` and the workspace by the rule above; none of them read a session id from the
environment.

> **Input contract reference:** <https://code.claude.com/docs/en/hooks.md> (Hook Input — "Hooks
> receive data via stdin as JSON" with `session_id`, `cwd`, `hook_event_name`, `transcript_path`,
> `permission_mode`, plus event-specific fields).

### 5.1 Wire Contract

The hook reads its payload from stdin (§5.0), then prints a JSON object to stdout in the
default/json format and **MUST exit 0**. Non-zero exit or a missing `continue` field causes Claude
Code to ignore hook output, so installed hook commands use the default/json wire format. The wire
shape:

```json
{
  "continue": true,
  "hookSpecificOutput": {
    "hookEventName": "<EventName>",
    "additionalContext": "<rendered text>"
  }
}
```

- **`continue: true`** — advisory delivery never blocks the agent (BP2).
- **`hookEventName`** — echoes the event that fired the hook (e.g. `"PostToolUse"`,
  `"UserPromptSubmit"`). Taken from the stdin payload's `hook_event_name`; it must match the firing
  event or the host ignores the `additionalContext`.
- **`additionalContext`** — the rendered delivery, one of two shapes (§5.1.1):
  - **Body injection** (settled `high`-urgency events, or the `post-compact` recap) — an attributed
    lead line, a one-line acknowledge instruction, then one block per event with the monitor id,
    urgency, title, and the monitor's **body-instructions** (`DeliveryEventSummary.body`).
  - **Reminder-only** (`normal`/`low` claims with no event bodies) — a single attributed line
    carrying the runtime's semantic reminder message PLUS this transport's own session+socket-scoped
    action step (§5.1.1) appended directly after it. No header and no per-event blocks; §5.1.1's
    per-batch completion instruction is **not** repeated here — the reminder's own action step already
    names the acknowledge command.

  Both shapes are capped at 4000 characters. Unlike the channel transport (§4.6), this is a plain JSON string
  (`JSON.stringify` escapes it) and is **not** tag-delimited, so `<`, `>`, `[`, `]`, `;`, and
  newlines are preserved verbatim — a monitor body is trusted, user-authored markdown that
  legitimately contains code and links. Only raw C0/C1 control characters (except tab/newline) are
  stripped. **Truncation:** when the assembled context exceeds the 4000-char cap, it is truncated at
  a Unicode **code-point** boundary (never splitting a surrogate pair, which would corrupt the JSON)
  and an explicit marker is appended — but **which** marker depends on whether the omitted content
  genuinely re-delivers, mirroring the channel transport's split (§4.2.1) and detailed fully in §5.5:

  ```text
  [truncated — more monitor updates are pending; run `agentmonitors events list --session <id> --socket <path> --unread` to see the rest]
  ```

  is used when a WHOLE event block was left unclaimed (still pending — it genuinely re-delivers at
  the next context event), while

  ```text
  [truncated — this update was too large to show in full; the full copy stays unread — run `agentmonitors events list --session <id> --socket <path> --unread` to see it now]
  ```

  is used when a single event block or reminder exceeds the cap. The marker points to the full
  unread copy. A monitor claim can become eligible again after its TTL, and a truncated direct
  post ends its schedule when successful output is committed (§4.5.1). Both markers
  may appear together in the same `additionalContext` (issue
  #442, PR #442 round-8 review): when the sole claimed event is itself oversized (the second
  marker's case) AND further, different high-urgency work also stays genuinely pending beyond it
  (the first marker's case), both are rendered — they describe two non-overlapping facts and
  neither implies the other.

  `--unread` is per session and needs `--session <id>` (§5, issue #420 P2) — a bare
  `agentmonitors events list --unread` exits 1 — so each marker renders the exact, directly runnable
  command for the session that received THIS delivery, with the claim's own (sanitized) `sessionId`
  substituted in, not the bare form (issue #442). Each marker also carries an explicit `--socket
<path>` (issue #358, PR #442 round-7 review): `agentmonitors events list` resolves its own socket
  **env-first**, so a copy-pasted command with no `--socket` could silently query a stale
  `$AGENTMONITORS_SOCKET` left over from a different workspace rather than the daemon `hook deliver`
  actually resolved and claimed against. The socket path is rendered via the transport-shared
  `escapeShellPath` (`delivery-event-render.ts`, issue #442, PR #442 round-8 review) — the SAME
  helper the channel transport's `content` uses (§4.2.1) — so it is both shell-safe (spaces, quotes)
  and round-trips to the exact original path when the advertised command is run in `bash`/`zsh`. The
  final string including whichever marker(s) apply is still ≤ 4000 chars. Truncation never drops a
  durable event: see §5.5 (unread-recoverability).

- **No `permissionDecision` field** — advisory; the agent decides what to do.

When there is nothing pending, the command **MUST** print nothing and exit 0 in every format — an
empty stdout is the signal to Claude Code to proceed silently.

### 5.1.1 Attribution is transport-owned; delivered text is self-sufficient (issues #438, #434)

**Attribution belongs to the delivery surface, not to the message.** The runtime emits an
unattributed, semantic `DeliveryClaim.message` ([002 §9.2](./002-runtime-delivery.md#92-normal-urgency));
each transport then decides its own prefix:

| Transport         | Prefix       | Why                                                                                                                                       |
| ----------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Hook-deliver (§5) | `AgentMon: ` | `additionalContext` is injected into the agent's context window **unlabeled** — nothing else identifies the source.                       |
| Channel (§4)      | none         | The enclosing `<channel source="agentmonitors">` tag already names the source; a prefix here would **double-attribute** the same message. |

A transport **MUST NOT** rely on the runtime to supply its label, and the runtime **MUST NOT** embed
one. This is also what keeps the core host-agnostic: per-surface phrasing lives in the transport /
adapter. Adding a new surface means choosing its attribution there, not editing the runtime.

**The acknowledge instruction.** A body-injection delivery (settled high-urgency events at
`turn-interruptible`, or the `post-compact` recap surfaced at `SessionStart`) **claims** the events it
renders — and claiming is never acknowledging (BP2 / SP4). Under the fresh-batch policy
([002 §9.2–§9.3](./002-runtime-delivery.md#92-normal-urgency)), old claims remain unread but do not
block later pending events of any band. This applies after mixed-band recaps as well as ordinary
claims. The completion instruction is still required so recipients can explicitly acknowledge the
work they handled; it is not a prerequisite for notifying them about unrelated new work.

Therefore the hook transport's body-injection header **MUST** carry a completion instruction naming
the acknowledge command with the recipient's **real session id** and an explicit **`--socket
<path>`** (PR #445 review, round 2, finding 1 — BLOCKER; see below):

```text
AgentMon: monitored changes are pending — consider handling them before continuing.
When handled, acknowledge: agentmonitors events ack --session <id> --socket <path> --event-ids <id1>,<id2>

### <monitor-id> (<urgency>)
...
```

**Scoped to the ids actually rendered, not "ack everything unread" (PR #445 review, finding 1 —
BLOCKER).** `agentmonitors events ack --session <id>` with no `--event-ids` acknowledges **every**
unread event for the session, across every urgency band. A capped high-urgency delivery genuinely
defers some events beyond what fits under the 4000-char cap (§5.1) — they stay pending and re-deliver
at the next context event ([§5.5](#55-unread-recoverability-truncation-and-partial-delivery)) — and a
`post-compact` recap's own `events` array is only its rendered slice (up to 10, [002
§9.4](./002-runtime-delivery.md#94-recap)) of the recap candidates. A compliant agent that ran the blanket instruction after handling only what it was shown
would silently acknowledge — and thereby permanently drop from ordinary redelivery — events it never
saw: exactly the event-loss-during-batching class this project's review priorities rank first,
reintroduced by instruction text. The instruction therefore **MUST** interpolate `--event-ids`
(comma-separated, matching the CLI's own flag syntax) naming exactly the event ids THIS render
included — never the full candidate/claimed set, which can be larger for a recap.

Constraints:

- **Once per delivery batch, not per event.** It lives in the shared header, so a delivery carrying
  N event blocks still renders exactly one instruction line naming all N ids.
- **The header's own length now varies with how many ids it names AND with the resolved socket
  path's length**, which in turn depends on how many blocks fit under the header — a fixed point.
  Every sizing path that packs whole event blocks under the cap (`packEventsUnderCap`,
  `resolveHookClaimFit`, `renderHookDelivery`) resolves this by iterative narrowing: assume the full
  candidate set is included (the longest header), pack, and if fewer blocks actually fit than
  assumed, retry with the header narrowed to name only that many ids (shorter header, more room)
  until the header is self-consistent with what it renders.
- **Carries an explicit `--socket <path>` (PR #445 review, round 2, finding 1 — BLOCKER).** A prior
  revision left this instruction socket-less, reasoning it was merely an advisory next step. But
  `agentmonitors events ack` resolves its daemon socket **env-first**
  (`resolveManualDaemonSocketPath`, issue #335) — the same class of bug the truncation-recovery
  markers already guard against (issue #358): a copy-pasted ack run under a stale
  `$AGENTMONITORS_SOCKET` silently scopes the acknowledge to the **wrong** daemon, leaving the real
  session's events unread and unmuted while the recipient believes it acknowledged them. The
  instruction now threads the same resolved `socketPath` already carried by every other marker in
  this transport (`hook.ts`'s `socketPath`), so every recovery **and** ack command in a given
  delivery points at the same daemon.
- **Reminder-only deliveries do not repeat it.** A `normal`/`low` claim has no body-injection header;
  the transport instead appends its own action step directly to the runtime's semantic message
  ([002 §9.2](./002-runtime-delivery.md#92-normal-urgency)) — see below.

**Reminder-only deliveries: verb ownership is transport-owned too (PR #445 review, finding 2 —
BLOCKER).** The runtime's `DeliveryClaim.message` for a `normal`/`low` reminder claim is now purely
semantic and transport-neutral — `Monitored changes are pending.` — carrying **no** CLI verb baked in.
An earlier revision embedded the concrete `agentmonitors events list`/`events ack` commands directly in
this shared message, but the channel transport pushes it verbatim into its `<channel>` tag body, and a
channel-connected agent acknowledges through the `agentmon_ack` MCP tool (§4.3), not the CLI — baking
one transport's verb into the transport-neutral message put conflicting instructions on the channel
surface. Each transport now appends its **own** action step, socket-scoped (PR #445 review, finding 4):

```text
AgentMon: Monitored changes are pending. Run `agentmonitors events list --session <id> --socket <path> --unread` to see them, then acknowledge only the ones you handled, using their comma-separated ids from that list: `agentmonitors events ack --session <id> --socket <path> --event-ids <ids>`.
```

for the hook transport (`hook-deliver-render.ts`'s `buildHookReminderActionStep`), and

```text
Monitored changes are pending. Run `agentmonitors events list --session <id> --socket <path> --unread` to see them, then call the agentmon_ack tool with the event_id values of the ones you handled.
```

for the channel transport (`channel-render.ts`'s `buildChannelReminderActionStep`), which never repeats
the hook's CLI ack verb.

**Inspection is a prerequisite, not an "or" alternative (PR #445 review, round 2, finding 2 —
BLOCKER).** A prior revision of the channel action step presented `agentmon_ack` as an alternative to
listing details — "Call the agentmon_ack tool, **or** run `events list` ... for details." But the
`agentmon_ack` MCP tool, called with **no** `event_ids`, acknowledges **every** unread event for the
session across every urgency band (`channel-ack.ts`'s `ACK_TOOL`/`parseAckArgs`: omitting `event_ids`
means "all unread" — the same blanket-ack shape the per-batch hook instruction above was already
fixed to avoid, finding 1). Read literally, the "or" phrasing's **most direct** path — call
`agentmon_ack` with no arguments — silently acknowledges unseen, cross-band work the recipient never
inspected: e.g. a `low`-urgency reminder's bare ack call also clears unread `high`-urgency events. The
corrected wording sequences the two steps: list this session's unread events **first**, **then** call
`agentmon_ack` naming exactly the `event_id` values of the ones actually handled — never the bare,
no-argument form.

**Both reminder action steps scope the acknowledgement to ids the recipient has listed (issue #910).**
A reminder shows no events, so — unlike the per-batch instruction above — it has no rendered ids to
name. It **MUST** instead tell the recipient to list first and then acknowledge only the ids it
handled, and **MUST NOT** suggest a bare `events ack` or a no-argument `agentmon_ack`: either one also
acknowledges events of other urgency bands and events that arrived after the listing. The hook step
carries an unquoted `<ids>` placeholder as the command's last argument. Pasted unedited it is a shell
syntax error, so the mistake acknowledges nothing.

Verified by `apps/cli/src/delivery-text.integration.test.ts` (one runtime claim, both transports) and
the renderer cases in `apps/cli/src/hook-deliver-render.test.ts`. The list-then-ack sequence is run
through the built CLI, with an event arriving in between, by
`apps/cli/src/commands/delivery-state.integration.test.ts`.

### 5.2 Behavior

1. Read all of stdin and parse it as a JSON hook payload (§5.0). A TTY/empty/unparseable stream → `{}`.
2. `sessionId = payload.session_id`. If absent → exit 0, print nothing (not a tracked Claude session).
   There is **no** env-var fallback.
3. Derive the lifecycle from `payload.hook_event_name` (§5.4) unless `--lifecycle` is explicitly
   passed. If the event is not a context event (no mapping) → exit 0, print nothing.
4. Read `.claude/agentmonitors.local.md` from the workspace (§5.0).
   If `!enabled` or no socket → exit 0, print nothing on stdout (the no-socket case warns on
   stderr, §5.2.1). `session start` and `daemon run --detach` record the socket
   ([005 §9.2](./005-cli-reference.md#92-daemon-run--continuous-loop)).
5. Resolve the socket path via `resolveSocketPath` (flag → `.local.md` socket). Require an explicit
   per-workspace socket — do **not** fall back to the global default (that could cross workspaces).
   Ping the daemon once. If it answers with this CLI's protocol, continue at step 6 with **no**
   recovery work. Otherwise restore delivery or say exactly why not (issue #536, below).
6. Call `listSessionsClient(socket)`, find the session whose `hostSessionId` matches `sessionId`. If
   not found → exit 0, print nothing **on stdout**; ALSO write one line to **stderr**,
   unconditionally (regardless of `--debug`), naming the unresolved id (issue #329) — see the exact
   wording and rationale in §5.2.1.
7. **Reserve, recheck settled work and fit, render, write, then commit**
   (`reserveSizedHookDelivery` + `reserveRenderAndCommitHookDelivery` +
   `writeAndCommitHookDelivery`, issue #442, PR #442 rounds 8–9) — not a single direct
   `claimDeliveryClient(sessionId, lifecycle, socket, maxEvents)` call, and — critically — the durable
   monitor commit follows the write. For a `turn-interruptible` claim, sizing
   (`previewSettledHighDeliveryClient` + `packEventsUnderCap`) and the reservation itself are two
   SEPARATE IPC round-trips, so the events the reservation actually returns can differ from the ones
   the preview measured (a concurrent caller substitutes different, larger pending events into the
   same requested count). Claiming directly on an unvalidated count would let a substituted, oversized
   set pass the count check but still fail `renderHookDelivery`'s own repack — and because a claim
   marks the underlying rows claimed **synchronously**, it can suppress an omitted event without
   presenting it (§5.5). `reserveSizedHookDelivery` therefore **reserves** (leases, does not
   yet claim), then re-validates the fit of the **actual** reserved claim via `resolveHookClaimFit` —
   the same predicate `renderHookDelivery` uses — releasing and retrying with a tighter cap on a
   mismatch (bounded; the final attempt forces a single-event reservation, which always terminates).
   After every reservation, it computes `moreDeferred` from a fresh settled-high preview (§5.5).
   A preview failure releases the reservation before propagating. Once fit is
   confirmed, `renderHookDelivery` renders the RESERVATION's own claim (never a committed one) into
   `output`; the command writes that `output` to stdout FIRST, and only commits
   (`commitDeliveryClient`) AFTER the write has succeeded — see the at-most-once-loss rationale below.
   The write itself is awaited through `writeStreamChunk`'s completion callback (or the stream's own
   `'error'` event, whichever fires first) — **never** `stdout.write`'s synchronous return value, which
   signals backpressure (whether the internal buffer is full), not success: a write can return `true`
   immediately and still fail asynchronously afterward (e.g. `EPIPE` once Claude Code's hook consumer
   has already closed its end of the pipe), which would otherwise reopen the same at-most-once loss
   window this ordering fix closes (issue #442, PR #442 round-10 review). A write failure — synchronous
   OR the awaited async rejection — releases the reservation instead of committing (nothing durably
   claimed; the rows return to pending). Non-`turn-interruptible` lifecycles, and a reminder claim
   (`events: []`), reserve without a size limit. A bounded recap commit receives the IDs represented
   in the rendered context so that omitted posts keep their offers (§5.5).
   Reminder-only output shows the deferral marker when the preview finds settled work waiting.
   The `--debug` cap-deferral diagnostic applies to event-bearing, sized deliveries. If reservation
   returns nothing pending, or the commit itself returns `null` (the reservation's lease expired before
   commit, or the daemon restarted) → exit 0. In the lease-expired case the output — if any — was
   ALREADY written by this point, so this
   is a safe, intentional duplicate rather than a loss.
8. Render the reservation's claim and record which event blocks it presents. Before writing an
   output with direct posts, secure permission with `hook.preparePosts` (§4.5.1). If null (no event bodies and no reminder message),
   nothing is written and the reservation still commits unsized (there is nothing to lose by
   committing an empty render). Marker selection inside `renderHookDelivery` is **lifecycle-aware**
   (issue #442, PR #442 round-9 review). A `post-compact` recap renders a distinct marker for its
   own truncated content and can also show the deferral marker for settled work outside its reservation.
9. Write output (if any) and exit 0. The omitted/default format and `--format json` write compact hook
   wire JSON via `JSON.stringify(output)`. `--format text` writes only
   `output.hookSpecificOutput.additionalContext`. The commit (step 7) happens strictly AFTER this
   write succeeds.

**Monitor claims commit after the write (issue #442).** Rendering from the reservation and
committing monitor claims after a successful write lets a failed write release those rows back to
pending. A commit failure after a successful write can repeat a monitor event. Direct-post offers
use the separate durable permission step in §4.5.1.

**Any internal error MUST be swallowed.** The command is invoked by a Claude Code hook; an
unhandled error would interrupt the user's session. The wrapping try/catch ensures the command
always exits 0 regardless of IPC failures, missing state, or unexpected errors. Exit 0 is also
enforced once at the CLI entry for every host hook command, so no path — an uncaught exception, an
unhandled rejection or a stray `process.exitCode = 1` — can fail the host
([005 §10.4](./005-cli-reference.md)).

**Liveness: the next hook restores delivery or says why (_current_, issue #536).** When step 5's
ping finds no compatible daemon, `hook deliver` runs the shared start-or-join path of
[002 §10.2](./002-runtime-delivery.md#102-daemon-run--continuous-loop--unix-socket-server) and the
outcome is exactly one of:

| Outcome     | When                                                                                                      | What the hook does                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| ready       | A daemon answered after a start or join                                                                   | Delivers as usual in the same hook; a restart is noted on stderr only                              |
| `pending`   | Another starter holds the spawn lock, or a Codex hook handed the start to a detached child                | Context line: delivery is restarting; pending events arrive on a later turn                        |
| `backoff`   | Consecutive starts failed and the start-attempt backoff is in force                                       | Context line: failure count, when automatic starts resume, the restart command, and `doctor`       |
| `refused`   | A custom endpoint (non-default socket or database, `--socket`, `AGENTMONITORS_SOCKET`/`AGENTMONITORS_DB`) | Context line: no automatic restart, and the exact quoted `daemon run --detach … --socket …` to run |
| `refused`   | The daemon answers with another protocol version                                                          | Context line: no write was made, and the exact `agentmonitors daemon stop --socket …` to run       |
| `failed`    | The started daemon exited before it was ready                                                             | Context line: the exit code or signal and `agentmonitors doctor --workspace …`                     |
| `uncertain` | The socket accepts but does not answer, a started daemon did not answer within 8 s, or a check failed     | Context line: what could not be confirmed and `agentmonitors doctor --workspace …`                 |

The context line is the hook's single `additionalContext` envelope (`AgentMon: …`), written in the
host's wire format, and repeated on stderr. The envelope reaches the agent once per outage and
session: a marker beside the socket ([002 §10.2](./002-runtime-delivery.md#102-daemon-run--continuous-loop--unix-socket-server))
records what the session was told, a refusal or incompatible daemon is not repeated until the
notice changes, `pending`, `backoff`, `failed` and `uncertain` are announced again only when the
state changes, and the marker clears when the daemon answers again. A restart reuses the workspace database, so unread
events and source state survive, and the same hook then delivers them. Proven through real
processes by `apps/cli/src/commands/delivery-liveness.integration.test.ts`; that a hook with a
reachable daemon does no recovery work, and the once-per-outage notice, are proven by
`apps/cli/src/hook-reachable-no-recovery.test.ts`.

**The channel does not start a daemon.** A `channel serve` poll that loses its daemon writes one
stderr line per outage and keeps retrying; the next delivery hook restarts the daemon or reports why
it cannot. Pending work stays durable meanwhile.

### 5.2.1 `--debug` diagnosis (issue #334) and the always-on unknown-session warning (issue #329)

Every quiet-return step in §5.2 (steps 2–8) is, by design, indistinguishable **on stdout** from the
outside: an unknown `session_id`, a disabled workspace, an unreachable daemon, and genuinely "nothing
pending" all produce identical empty stdout + exit 0. That silence is the correct **stdout** contract
(§5.1) — a real hook invocation must never inject diagnostic noise into the agent's context — but
without a diagnostic it leaves the operator with no way to tell "correctly idle" from "misconfigured"
(blind DX study S3 F3).

**One branch is the exception (issue #329): step 6's unresolved `session_id`.** Every other
quiet-return branch is diagnosable only via `--debug`, opt-in, because each one either resolves
itself (the ~15s high-urgency claim-settle window, §9.1 of [002](./002-runtime-delivery.md)) or
reflects a genuinely idle state that is not worth warning about by default. An unresolvable
`session_id` is different: it can **never** resolve on its own, and its silent empty output was
reported as indistinguishable from the legitimate settle window — an operator would poll forever
against a session that will never deliver. So step 6 ALWAYS writes one line to stderr, regardless of
`--debug`:

```text
hook deliver: no session registered for host session id "<id>"
```

Stdout and the exit code are completely unaffected — only stderr gains this one line. Because
`session_id` is untrusted stdin input, `<id>` is rendered control-safe and bounded: it is
JSON-string-escaped (embedded quotes, newlines, and all other control characters appear as escape
sequences, never raw — including DEL, the C1 controls U+0080–U+009F, and the U+2028/U+2029
line/paragraph separators, which plain `JSON.stringify` would pass through) and truncated at 128
characters — cut at a Unicode code-point boundary — with a trailing `…`, so the warning is always
exactly one line of bounded length. Every other
quiet-return branch (disabled workspace, unreachable daemon, settle-window hold, nothing pending,
…) remains silent by default; diagnose those with `--debug` below.

`--debug` writes a parallel diagnosis to **stderr only**, one line per step of §5.2, naming which
branch was hit and, once a session is resolved, the unread (unacknowledged) counts by urgency and a per-band
hold reason for anything not yet deliverable:

- `settle-window` — pending high-urgency work exists but is not yet past the 15s claim-time settle
  window (§9.1 of [002](./002-runtime-delivery.md)).
- `no-new-work` — no fresh pending normal/low work remains. Previously surfaced work stays
  unread until explicitly acknowledged; a fresh observation can produce a new reminder independently.
- `reserved-in-flight` — a same-band reservation temporarily holds the reminder, whether or not
  older claimed rows coexist. Commit, release or expiry resolves it. Acknowledge is never its remedy.
- `already-claimed` / `coalesced-until-ack` — retained for older daemon responses only; current runtime decisions no
  longer emit this band-wide starvation hold.
- `deferred-by-cap` — the post-reservation recheck found settled high-urgency work beyond the
  reservation, the same condition that adds the pending-work marker to output. The remainder may be
  left by this transport's 4000-char cap (§5.5) or by the lifecycle's selection; the diagnostic
  reports counts, not a cause. It is a hold reason owned by this transport, not the runtime.

The query runs after this run's own claim. When the run emitted output, `--debug` **MUST NOT**
report `no-new-work` for an urgency band that output surfaced; holds for other bands, settle
windows and reservations are still reported.

Transport health treats `no-new-work` with no fresh work as an ordinary backlog, not a
broken delivery path. It still diagnoses legacy `already-claimed` / `coalesced-until-ack` responses from older daemons
as blocked fresh work.

**Criterion: stdout MUST be byte-identical between a `--debug` run and a non-`--debug` run of the
same payload against the same daemon state.** `--debug` adds at most one extra read-only daemon call
(the diagnosis query, `hook.diagnose`), only after the delivery attempt and never before stdout is
written. The call is skipped when the commit fails or reaches the Codex deadline. It never claims,
suppresses, or mutates state itself, and every diagnosis write targets `process.stderr`, never `process.stdout`. An
internal error is still swallowed on stdout (the always-exit-0 contract is unchanged); `--debug`
additionally names it on stderr instead of disappearing silently.

Every untrusted stdin field a `--debug` line interpolates — `session_id`, `hook_event_name`, and `cwd`
(including the workspace path derived from it) — gets the SAME control-safe rendering as the always-on
warning above (issue #365): JSON-string-escaped (DEL, the C1 controls, and U+2028/U+2029 included) and
truncated at 128 characters — cut at a Unicode code-point boundary — with a trailing `…`. `--debug` is
opt-in, but that must not make it acceptable to leak a hostile payload to the operator's terminal/logs
raw — both paths share one rendering function so they cannot drift.

See [005 §12.2.1](./005-cli-reference.md) for the exact line-by-line diagnosis contract.

### 5.3 Usage

The same single command line is registered on every event AgentMon cares about — the command derives
the lifecycle from the firing event and stays silent on events it should not inject into (§5.4).
Register it only on **context events** (the events that honor `additionalContext`):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [
          { "type": "command", "command": "agentmonitors hook deliver" }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          { "type": "command", "command": "agentmonitors hook deliver" }
        ]
      }
    ],
    "SessionStart": [
      {
        "matcher": "",
        "hooks": [
          { "type": "command", "command": "agentmonitors hook deliver" }
        ]
      }
    ]
  }
}
```

`--lifecycle` remains available as an **optional override** (primarily for tests); when omitted, the
lifecycle is derived from the event per §5.4. `--format text` is available for manual inspection but
is not used by hook registration because Claude Code expects the default/json wire object.

### 5.4 Event → lifecycle mapping & `additionalContext` support

`hookSpecificOutput.additionalContext` is honored only by **context events**: `UserPromptSubmit`,
`SessionStart`, and `PostToolUse`. It is **not** honored by `PreToolUse` (which uses
`permissionDecision`) or `Stop` (which uses a top-level `decision`). Emitting `additionalContext` on
a non-context event is useless — the host ignores it — so the command maps only context events to a
lifecycle and emits nothing otherwise.

> **Reference:** <https://code.claude.com/docs/en/hooks.md> — JSON Output Format → "Context events
> (SessionStart, PostToolUse): use `hookSpecificOutput.additionalContext`"; and the hooks guide:
> "For `UserPromptSubmit` hooks, use `additionalContext` to inject text."

| Hook event         | Honors `additionalContext`? | Derived `lifecycle`  | What is surfaced                                                                          |
| ------------------ | --------------------------- | -------------------- | ----------------------------------------------------------------------------------------- |
| `UserPromptSubmit` | yes                         | `turn-interruptible` | Settled high-urgency events (≥15 s old); normal as reminder (low surfaces at `turn-idle`) |
| `PostToolUse`      | yes                         | `turn-interruptible` | Settled high-urgency events (≥15 s old); normal as reminder (low surfaces at `turn-idle`) |
| `SessionStart`     | yes                         | `post-compact`       | Unread monitor events and eligible posts as a recap with bodies                           |
| `PreToolUse`       | **no** (permissionDecision) | — (emit nothing)     | nothing — additionalContext would be ignored                                              |
| `Stop`             | **no** (top-level decision) | — (emit nothing)     | nothing — additionalContext would be ignored                                              |

Note: for `turn-interruptible`, `normal` urgency (and `low` at `turn-idle`) returns `events: []`
(reminder text only, no body injection). The body is surfaced only for **high-urgency settled
events** and **post-compact recap**. "Reminder text only" is **not** silence: `hook deliver` renders
the claim's advisory `message` (the same line `hook claim` surfaces), sanitized and length-capped,
into `hookSpecificOutput.additionalContext`, so a default (`normal`-urgency) monitor produces a visible
mid-turn reminder — just without the per-event body block. The underlying rows are claimed but **not**
acknowledged (BP2 / SP4 — see §5.5), so the event stays unread and re-discoverable via
`agentmonitors events list --unread`. `renderHookDelivery` returns `null` (the command prints
nothing) only when the claim is `null` or carries neither events nor a reminder message.

### 5.5 Unread-recoverability & cap-bounded redelivery (truncation never loses an event)

A length-bounded transport (the hook-deliver 4000-char `additionalContext`, §5.1) may be unable to
surface every settled high-urgency event in a single context injection. The delivery guarantee is
that the events it cannot show **re-deliver at the next context event**, in order, until every item
has surfaced — never silently lost.

**The claimed set MUST equal the rendered set.** A transport **MUST NOT** claim an event it does not
surface. Concretely, the hook-deliver transport:

1. **previews** the settled high-urgency delivery without mutating state
   (`previewSettledHighDelivery` returns exactly the set a `turn-interruptible` claim would surface,
   in delivery order, applying the same per-recipient `net` collapse decision but persisting nothing);
2. **sizes** how many **whole** event blocks fit under the cap (never a partial block, which would be
   a claimed-but-unread event with no clean re-delivery boundary), reserving room for the truncation
   marker. _Current:_ sizing counts up from the first event and stops at the first that does not fit,
   so its work depends on what fits under the cap, not on the size of the backlog. A backlog of any
   size therefore drains across successive context events within a host's hook deadline
   ([#878](https://github.com/mike-north/agentmonitors/issues/878));
3. **reserves** (leases, does not yet claim) with that count as `maxEvents`;
4. **MUST compute `moreDeferred` from a fresh settled-high preview after every reservation.**
   The flag is true only if the preview contains an unreserved event outside the delivery's own
   reserved set. For example, a competing lease can hide the only settled event while a reminder is
   reserved. If the lease is released before the recheck, the reminder shows the marker. If another
   caller reserves the remainder of an over-cap preview and this delivery reserves the last event,
   the marker is omitted. A preview failure releases the reservation before propagating. For sized
   event batches, the transport uses the resulting flag to check the actual reserved claim against
   the renderer's budget (`resolveHookClaimFit` or `resolveChannelClaimFit`). A mismatch releases the
   reservation and retries with a tighter cap;
5. **Renders** the reservation's claim via `renderHookDelivery`, consumes represented direct-post
   offers (§4.5.1), **writes** the result to stdout, and **commits** the monitor claims
   (`commitDeliveryClient`). A write failure releases the uncommitted monitor claims. Deferred
   events stay eligible for the next context event.

Both transports MUST subtract the exact coalesced reminder footer their renderer emits when sizing
the preview and validating the reservation. The footer includes the leading blank line, sanitized
reminder text, and the transport's action instructions for the session and daemon socket. Validation
uses the reminder on the reserved claim because it can differ from the preview. If two event blocks
fit before adding the footer and only one fits with it, the second event stays pending.

This reserve → validate-fit → commit sequence exists specifically to close a substitution race a
direct sized claim (`claimDelivery(sessionId, lifecycle, maxEvents)`, the pre-#442-round-8
implementation) could not: preview and claim are two separate IPC round-trips, so a concurrent caller
could substitute different, larger pending events into the same requested COUNT — passing the count
check but still overflowing the cap. Because a claim marks the underlying rows claimed
**synchronously**, an event dropped from a mismatched claim's render could become temporarily
ineligible despite being unseen. Reserving
first (leasing, not claiming) makes the mismatch check-and-retry safe: nothing is durably consumed
until the fit is confirmed.

Because committing marks the underlying rows **claimed**, which is **not** acknowledgement (BP2 / SP4;
`unreadEventsForSession` filters on `acknowledgedAt IS NULL` only), every event — surfaced or
deferred — also **remains unread** and listable via `agentmonitors events list --unread` until
explicitly acknowledged.

The deferred-remainder truncation marker (§5.1) is appended whenever the render omits any pending
event — because a whole block did not fit **or** because the transport deferred more high-urgency
work — signposting that more updates are pending. The single pathological case where one event's own
block alone exceeds the cap is shown partially (mid-truncated at a code-point boundary) to guarantee
forward progress. **This case's own tail does not (ordinarily) re-deliver the way the
deferred-remainder case does**, but the marker used here (§5.1) deliberately does NOT assert that
outcome, or the claim's durable state, one way or the other: rendering happens BEFORE the reservation
is committed (§5.2, issue #442, PR #442 round-9/10 review), so at render time it is genuinely unknown
which of THREE outcomes the commit that follows will land on (issue #442, PR #442 round-12 review —
collapsing these to two conflates a definite outcome with a genuinely uncertain one). If the commit
**resolves non-null**, a monitor event remains claimed through its TTL and its omitted tail has
no separate offer; if it **resolves null** (the reservation's lease already
lapsed), the row was definitely never claimed, so the rows deliberately stay **pending** and WILL
redeliver normally — the opposite outcome; if it **rejects** (an IPC/transport error), neither
holds — the daemon may have applied the commit before the response was lost, so whether the row
ends up claimed or still pending is genuinely UNCERTAIN, not a guaranteed redelivery. A prior version
of this marker asserted the redeliver-will-not-happen outcome unconditionally ("it is claimed but NOT
acknowledged ... it will not redeliver automatically"), which was simply false whenever the commit
resolved null (issue #442, PR #442 round-10 review). The fixed wording
states only what is true regardless of outcome: the full body is not yet acknowledged, so it stays
unread and is recoverable right now via `agentmonitors events list --session <id> --unread` (issue
#442, PR #442 rounds 7 and 10). **The two markers can co-occur (issue #442, PR #442 round-8
review):** when the sole reserved event is itself this pathological oversized case AND further,
different high-urgency work also stays genuinely pending beyond it (`moreDeferred`),
`renderHookDelivery` renders BOTH markers together — they describe two non-overlapping facts (this
event's own tail vs. a separate, still-pending remainder) and neither implies the other, so omitting
either one would silently drop a real signal.

Normal and low reminders inject no per-event bodies. A bounded `post-compact` recap reports
which event blocks it presented when committing so that omitted post offers stay eligible.

**The channel transport (§4.2.1) applies the SAME reserve → validate-fit → commit pattern, against its
own, much larger content ceiling.** It is not exempt from boundedness — a coalesced high-urgency push previewed,
sized, and rendered without limit would make a single `notifications/claude/channel` payload
unbounded — but unlike the hook path it is not sizing to a single turn's context budget, so its
ceiling is deliberately generous. `channel serve` previews the claim via `hook.previewSelected`,
sizes whole high-priority blocks via `packChannelEventsUnderCap`
(`apps/cli/src/channel-render.ts`), and passes the result as `hook.reserveSelected`'s `maxEvents`.
For a standalone reminder it sends the measured claim (§2.2). With an older daemon that rejects
`hook.previewSelected`, it uses `hook.preview`, `hook.previewReminder`, and `hook.reserve`.
The channel's block joiner is `\n\n` with no fixed header. Its marker is bracket-free because the
channel sanitizes `<>[]` out of `content` (§4.6).

The channel rechecks for deferred work after leasing, including after a standalone reminder.
The bounded sizing, recheck, and reminder deferral cases are covered by
`channel-delivery-cycle.test.ts` and `delivery-core.integration.test.ts`. Hook cases are covered by
`hook-deliver-reserve.test.ts`.

**The single-event pathological case's marker differs from the deferred-remainder marker, because
rendering — and therefore this mid-truncation — happens BEFORE the reservation is committed (issue
#442, PR #442 round-11 review).** For the channel's reserve → push → commit cycle
(`runChannelDeliveryCycle`), `renderChannelEvent` mid-truncates a lone event whose own block still
exceeds the ceiling as PART OF the push itself; the commit that sets `first_notified_at` only runs
AFTER that push resolves. So at render time it is genuinely unknown which of THREE outcomes the commit
that follows will land on (issue #442, PR #442 round-12 review — collapsing these to two conflates a
definite outcome with a genuinely uncertain one):

- **Resolves non-null** — the monitor row is claimed for its TTL. The omitted tail has no separate
  offer. If the claim expires while the event is unread, the entire event can be offered again
  ([002 §7.1](./002-runtime-delivery.md#71-claim-expiry-current)).
- **Resolves null** — the reservation's lease already lapsed (`'surfaced-uncommitted'`): the row was
  definitely never claimed and stays eligible for at-least-once redelivery on a later poll — the
  opposite outcome from the bullet above.
- **Rejects** (an IPC/transport error) — this is NOT the same as resolving null: the daemon may have
  applied the commit before its response was lost, so whether the row ends up claimed or still pending
  cannot be determined from the rejection alone. Treating a rejection as a guaranteed redelivery would
  be as wrong as treating it as a guaranteed commit.

Either way — regardless of which of the three outcomes actually occurs — the durable, still-unread
copy of the full event is the recovery path that holds (claiming ≠ acking, BP2 / SP4), which is the
only thing the marker itself asserts. `--unread` is per session and needs
`--session <id>` (§5, issue #420 P2) — a bare `agentmonitors events list --unread` exits 1, so the
marker must render the exact, directly runnable
command for the session that received THIS delivery, not the bare form (issue #442, PR #442 round-6
review). It must also carry an explicit `--socket <path>` (issue #358, PR #442 round-7 review):
`events list` itself resolves its socket ENV-FIRST (`resolveManualDaemonSocketPath`, issue #335), so a
copy-pasted command with no `--socket` could silently query a stale `$AGENTMONITORS_SOCKET` left over
from a different workspace rather than the daemon `channel serve` is actually bound to.
`channel-render.ts` therefore signposts this case with a distinct marker, built by
`buildChannelTruncatedMarker(sessionId, socketPath)`, reading ``(this update was too large to show in
full; run `agentmonitors events list --session <id> --socket <path> --unread` to see the full
copy)`` — deliberately outcome-neutral, asserting only that the full copy stays unread and reachable
right now, never a specific claimed/redelivery outcome — with the claim's own (sanitized) `sessionId`
and the resolved `socketPath` substituted in. The socket path is rendered via the transport-shared
`escapeShellPath` (`delivery-event-render.ts`, issue #442, PR #442 round-8 review) — NOT a plain
POSIX single-quote (the prior approach): a single-quoted path preserves every byte literally,
including `<`/`>`/`[`/`]`, and this marker is appended into `content` AFTER `contentValue`'s own
tag-safety sanitization pass has already run, so a socket path carrying those bytes would otherwise
reintroduce them raw into the pushed `<channel>` body (006 §4.6). `escapeShellPath` instead renders
the path in bash/zsh ANSI-C quoting (`$'...'`), hex-escaping (`\xNN`) every byte outside a
conservative safe set — no forbidden byte can then appear in the tag body, while the path still
reconstructs exactly when the advertised command is run — reserving `CHANNEL_DEFERRED_MARKER`'s
"surface on a later poll" language for the case where a whole block genuinely stayed unclaimed and
pending.

**Mixed case: both markers together (issue #442, PR #442 round-12 review).** The single-event
pathological case above and the deferred-remainder case are not mutually exclusive: `moreDeferred` can
be true in the SAME render where the lone claimed event also had to be mid-truncated (its own block
exceeded the ceiling). The two facts describe different, non-overlapping events — this claim's own
truncated tail vs. a separate, genuinely-pending event beyond the claim — so `renderChannelEvent`
appends BOTH the truncation marker and `CHANNEL_DEFERRED_MARKER`, sized together within
`MAX_CHANNEL_CONTENT`. Appending only the truncation marker in this case would silently drop the
"more work is pending" signal, contradicting this section's candidate-growth guarantee. This mirrors
`renderHookDelivery`'s identical handling (below): when its analogous mixed case occurs, it renders
both `buildHookClaimedUnreadMarker` and `buildHookDeferredMarker` together rather than picking one.

**The hook-deliver transport ALSO uses two distinct, session- and socket-scoped markers, mirroring
the channel side (issue #442, PR #442 round-7 review), and (since round-8) reserves/commits through
the SAME two-phase sequence the channel side does (§5.5 above) rather than a single direct claim.**
Unlike round-8, the render (and its markers) now runs BEFORE `commitDelivery` marks the rows claimed
(sets `first_notified_at`) — see §5.2's render-before-commit ordering (issue #442, PR #442 round-9
review). `renderHookDelivery` receives the RESERVATION's own claim, still uncommitted at that point —
and, since round-10, its marker language no longer asserts the row's eventual claimed or redelivery
state at all, since that outcome is genuinely one of three distinct possibilities until the commit
that follows the write settles: it **resolves non-null** (the rows are now claimed), **resolves
null** (the lease had already lapsed — the rows are definitely still pending), or **rejects** (an
IPC/transport error whose effect on the rows is genuinely uncertain, not the same as a null
resolution). BOTH the single-event mid-truncation branch AND a truncated reminder message
describe THIS claim's own content being cut, not other pending work being deferred — that much is
known at render time regardless of the pending commit's outcome. Only the deferred-remainder branch
(a whole block genuinely left OUT of the render, still pending — never reserved at all) legitimately
promises a later redelivery, since those rows were never part of this reservation to begin with.
`hook-deliver-render.ts` therefore builds two markers from the SAME two inputs the channel side uses:
`buildHookDeferredMarker(sessionId, socketPath)` — "more monitor updates are pending", used only for
the genuinely-deferred-remainder branch — and `buildHookClaimedUnreadMarker(sessionId, socketPath)` —
used for the single-event mid-truncation branch and for a truncated reminder message, reading "this
update was too large to show in full; the full copy stays unread — run `agentmonitors events list
--session <id> --socket <path> --unread` to see it now". This wording states only what holds
whether or not the pending monitor commit lands or a direct-post offer was consumed. The full
unacknowledged copy stays unread and reachable via the recovery command. Monitor events can return
when their claim TTL expires. Truncated direct posts have no further offers.

**The two markers are NOT mutually exclusive (issue #442, PR #442 round-8 review).** When the sole
reserved event is itself the pathological mid-truncation case AND further, different high-urgency work
also stays genuinely pending beyond it (`moreDeferred`), `renderHookDelivery` renders BOTH markers in
the same `additionalContext` — the claimed-unread marker's outcome-agnostic "the full copy stays
unread" framing describes only THIS event's own omitted tail, and does not (and must not) speak for
the separate, genuinely-pending remainder, which the deferred marker signposts correctly.

**Bounded recap delivery (_current_).** A `post-compact` recap draws from unread monitor
events and direct posts eligible under [002 §7.2](./002-runtime-delivery.md#72-direct-posts-and-required-acknowledgement-current).
Eligible posts take priority under both the event-count and character limits. The hook renders
those posts before monitor events, so an oversized unread monitor event cannot crowd out a due
post. The hook MUST consume only the post offers represented in the rendered context. A partially
shown post counts as presented and ends resurfacing. The recap commit MUST claim only represented
monitor groups, including the folded rows for each shown group. An omitted monitor group keeps its
claim timing and object cursor, and an omitted post retains its current offer, including a final
needs-attention offer. For example, when an 8,000-character informational
post fills a recap and a short post is omitted, the next recap can show the short post.
The compiled hook regressions in `post.integration.test.ts` exercise this sequence and verify
that repeated recaps reach needs-attention despite unread monitor events at both limits.

Both truncation branches use the recap marker: "not everything fit in this recap; omitted
content stays unread and posts follow their delivery schedule". The marker includes the
session-scoped `events list --unread` command for retrieving full content.

No durable event is lost by truncation; the cap only bounds how much is injected into a single turn (or,
for the channel, into a single push).

### 5.6 Activation packaging (the `agentmonitors` plugin)

> **Status: implemented.** Activation ships as a **colocated [aipm](https://www.npmjs.com/package/@ai-plugin-marketplace/cli)
> marketplace** embedded in this repo: the single `agentmonitors` plugin under
> [`agent-plugins/`](../../agent-plugins/) is installed once into Claude Code, after which a project
> opts in with project-local state (no plugin reinstall per monitor). Generated marketplace
> registries (`.claude-plugin/marketplace.json`) are committed and freshness-checked by
> `aipm validate` in CI.

The plugin wires the host lifecycle to the already-built CLI verbs (the user installs the
`agentmonitors` bin globally — e.g. `npm i -g agentmonitors`):

| Hook event         | Command(s)                    | Purpose                                                                                                                                                                                                                             |
| ------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionStart`     | `agentmonitors session start` | Lazy-boot the per-workspace daemon + register the session, then surface the post-compact recap **in the same process** (a no-op when nothing is pending). NOT a chained `&& hook deliver` — see "single-process SessionStart" below |
| `UserPromptSubmit` | `agentmonitors hook deliver`  | Primary turn-boundary delivery (`turn-interruptible` per §5.4)                                                                                                                                                                      |
| `SessionEnd`       | `agentmonitors session end`   | Deregister the session so the idle daemon reaps itself                                                                                                                                                                              |

`hook deliver` reads the hook payload from **stdin** and derives the firing event from
`hook_event_name` (§5.0/§5.4) — it takes no `--hook-event-name` flag. `session start`/`session end`
read the **same stdin payload** (§5.0): the host session id is the payload's `session_id` (there is
**no `CLAUDE_CODE_SESSION_ID` env var** — reading one would silently no-op in a real session, so the
daemon would never boot and the session would never register), and the workspace follows §5.0. They take no `--host-session-id` flag. `PreToolUse`/`Stop` are intentionally **not** wired
(they ignore `additionalContext` — §5.4); `PostToolUse` is left as a documented future tunable (it
fires per-tool, so a daemon round-trip per tool is too costly for v1). Because the aipm v0.3.0 Claude
hooks transform only covers `PreToolUse`/`PostToolUse`/`Stop`/`UserPromptSubmit`, the lifecycle
events (`SessionStart`/`SessionEnd`) are authored as a host-native
[`hooks/hooks.json`](../../agent-plugins/agentmonitors/hooks/hooks.json), rather than via aipm's
YAML→JSON hook generation. Claude Code **auto-discovers** the conventional `hooks/hooks.json` path;
the plugin manifest must **not** also reference it (a `hooks` manifest entry may only name
_additional_ hook files — a reference resolving to the auto-discovered file is rejected at plugin
load as a duplicate hooks file, failing the install).

**Hardened command form.** The hook commands are not bare `agentmonitors …` invocations; each is
shell-guarded for the "installed plugin, missing CLI" case (a user who hasn't yet run
`npm i -g agentmonitors`, or whose PATH differs in the hook environment):

- **CLI-absent guard (all hooks).** Each command is wrapped `command -v agentmonitors >/dev/null 2>&1
&& … || true`, so an uninstalled CLI produces a silent exit 0 rather than a `command not found`
  (exit 127) surfaced to the user on every prompt in every project. The `SessionStart` hook goes
  further and turns the miss into onboarding: when the CLI is absent it emits a one-shot
  `additionalContext` hint pointing at `npm i -g agentmonitors`.
- **Monitors-found-but-disabled advisory (`SessionStart`, issue #269).** `session start`'s
  quick-exit for a project that has not opted in ([002 §10.2](./002-runtime-delivery.md) "Lazy
  boot") used to be **fully silent** in every case — including when the project already has
  monitor definitions under `.claude/monitors/` and the user simply never flipped `enabled: true`.
  That combination is the worst onboarding dead-end: monitors sit unobserved and nothing ever says
  why. `session start` now scans `.claude/monitors` (via the same `scanMonitors()` the `scan`/
  `validate` commands use) before quick-exiting on a disabled project. If it finds **zero**
  definitions, behavior is unchanged — a user who never opted in at all is never nagged, and the
  command exits 0 with no stdout. If it finds **one or more** (counting both files that parsed
  successfully and files that failed to parse — a malformed monitor is still evidence the user
  tried), it emits a single `additionalContext` advisory stating that monitoring is disabled, how
  many monitor definitions were found, the exact enable step (create
  `.claude/agentmonitors.local.md` with `enabled: true`), and a pointer to `agentmonitors doctor`
  for the full workspace-health picture (issue #331) — then still exits 0 **without** opening a
  session or booting a daemon (this scan-and-advise step never auto-enables the project or starts
  the runtime; it is advisory only, same as the CLI-absent hint above). Rendered by
  `renderMonitoringDisabledAdvisory()` (`apps/cli/src/hook-deliver-render.ts`), called from
  `apps/cli/src/commands/session.ts`'s `!state.enabled` branch.
- **Single-process `SessionStart` (one stdin stream).** A Claude Code hook invocation provides
  **one** stdin stream for the whole command. Both `session start` and `hook deliver` read the hook
  payload with `readHookPayload()` (which consumes all of stdin), so a chained
  `agentmonitors session start && agentmonitors hook deliver` is broken: `session start` consumes the
  payload, and the subsequent `hook deliver` sees EOF, parses `{}`, finds no `session_id`, and
  silently no-ops — killing the recap. Therefore `agentmonitors session start` reads the payload
  **once** and, after registering, performs the post-compact recap **itself** — reserving,
  rendering, writing (awaited to completion), and only then committing the `post-compact`
  reservation via the SAME shared `reserveRenderAndCommitHookDelivery` / `writeAndCommitHookDelivery`
  flow `hook deliver` uses (§5.2, issue #442, PR #442 round-16 review), printing the rendered
  `additionalContext` when there are recap candidates. Only posts represented in that context
  consume their current offer. Omitted posts remain eligible for later recaps or ordinary delivery. This closes the same at-most-once loss window
  §5.2 describes for `hook deliver`'s own commit ordering: committing the reservation BEFORE the
  recap was successfully written would durably claim the unread rows even if an asynchronous write
  failure (e.g. `EPIPE`) meant nothing ever reached the agent. The SessionStart hook runs the single
  command `agentmonitors session start`; there is no chained delivery. (This also avoids the
  parallel-execution race a two-entry form would have had.) The `UserPromptSubmit` and `SessionEnd`
  hooks are each their own invocation with their own stdin, so they remain single commands.

The channel MCP (§4) ships in the same plugin via
[`.mcp.json`](../../agent-plugins/agentmonitors/.mcp.json) (server key `agentmonitors`, preserving
the `<channel source="agentmonitors">` tag). A bundled `setup-monitors` skill walks the user through
enabling a project (the gitignored `.claude/agentmonitors.local.md` with `enabled: true`) and carries
plain-language monitoring intent through source selection, minimal config elicitation,
`.claude/monitors/<id>/MONITOR.md` authoring, `agentmonitors validate`, mandatory firing
verification, and `monitor explain`-based debugging.

## 6. Availability & Fallback

The channel transport is **optional and additive**. It depends on conditions a restricted environment
may deny:

- Claude Code **v2.1.80+**, channels in **research preview**;
- on Team/Enterprise, an admin must enable channels (`channelsEnabled`), and custom channels must be
  on the org's allowlist (or launched with the development flag);
- the broader class of MCP-server restrictions common in enterprise.

Accordingly (NP-CH):

- the **hook-state transport (§3) is always the default** and never depends on channels;
- enabling the channel transport **MUST NOT** change delivery semantics — same events, same urgency,
  same unread/claimed/acknowledged model — only the surface;
- if the channel is not loaded or is blocked, its notifications are dropped silently by the host;
  AgentMon **MUST** treat this as an expected condition (the durable event was already delivered via
  the hook path) and **MUST NOT** surface an error.

### 6.1 Operating without MCP (hooks-only mode)

> **Status: current.** Verified: `apps/cli/src/commands/cli.integration.test.ts`, describe block
> `hooks-only delivery parity (issue #270)`, test "daemon up, monitor fires, hook deliver claims a
> real stdin payload, events ack acknowledges, events list reflects it — zero MCP/channel
> involvement"; capability-parity assertions in
> `apps/cli/src/commands/channel-hooks-ipc-parity.test.ts`.

**MCP is never required.** The hook-deliver transport (§5) plus the CLI's `session`/`hook`/`events`
commands are the **complete** delivery surface: every capability the channel transport (§4) offers —
delivery, claiming, acknowledgement, status — is reachable through hooks and the CLI alone, over the
same daemon IPC (§2's "realization" note). This is not an aspiration; it is proven end to end by the
`hooks-only delivery parity` scenario, which drives daemon boot (`session start`, fed a real
`SessionStart` stdin payload), a monitor firing, delivery claim (`hook deliver`, fed a real
`UserPromptSubmit` stdin payload), acknowledgement (`events ack`), and confirmation (`events list`)
— without ever importing, starting, or referencing the channel/MCP code path.

Capability parity is not incidental, it is structural: the `agentmon_ack` MCP tool's entire
implementation (`apps/cli/src/commands/channel.ts`) routes through `acknowledgeEventsClient`, the
identical daemon-IPC client function the `events ack` CLI command calls (§4.3). The channel's outbound
push and `hook deliver` both drive the SAME underlying reserve → validate-fit → render → commit
sequence (§5.5) — `reserveDeliveryClient`/`commitDeliveryClient`/`releaseDeliveryClient`
(`channel.ts`'s `runChannelDeliveryCycle`, `hook.ts`'s `reserveRenderAndCommitHookDelivery` — issue
#442). Both transports call `preparePostDeliveryClient` before presenting rendered posts and commit
monitor claims after a successful write or push. Only the
manual, single-shot `hook claim` subcommand still calls `claimDeliveryClient` directly — it has no
fallible surface to defer a commit behind. Every path still bottoms out on the SAME core delivery
decision (`decideDelivery`/`applyDelivery`, `service.ts`) and the same `hook.claim` IPC method on the
daemon ([002 §10](./002-runtime-delivery.md)); every transport — hooks, CLI, or channel — drives the
same underlying decision. Disabling or stripping the MCP server therefore changes nothing about
_what_ is delivered, _when_, or _how_ urgency/lifecycle are honored (§6 above) — the only thing that
changes is which surface renders it: an `additionalContext` hook injection instead of a `<channel>`
tag, and an explicit `agentmonitors events ack` invocation instead of the in-session `agentmon_ack`
tool call.

This is the mode a restricted corporate environment that disallows unblessed MCP servers should use:
install the CLI, install the plugin's `hooks/hooks.json` (omit or block `.mcp.json`), and
delivery/acknowledgement continue to work exactly as documented in §5. See
[`agent-plugins/agentmonitors/README.md`](../../agent-plugins/agentmonitors/README.md) for the
practical hooks-only setup instructions and the CLI equivalents of the MCP affordances.

## 7. Out of Scope

- **Permission relay** (`claude/channel/permission`, `notifications/claude/channel/permission_request`
  / `permission`): AgentMon is a work-signal system, not a tool-approval bridge. Not implemented, not
  planned here.
- **AgentMon as a consumer of inbound channel messages** (a "channel" source): channels push into a
  session, not into the daemon; this is not the integration's shape.

## 8. Examples

### 9.1 A high-urgency delivery rendered as a channel event

A settled high-urgency `file-fingerprint` claim surfaces as:

```text
<channel source="agentmonitors" monitor_id="build-config-drift" urgency="high"
         object_key="/repo/package.json" event_id="01J…"
         event_count="1" lifecycle="turn-interruptible">
### build-config-drift (high)
package.json changed

Review whether build behavior or dependency state needs updating.

Changes:
- "version": "1.0.0"
+ "version": "1.1.0"
</channel>
```

**What this proves:** the same `DeliveryClaim` the hook path would surface is rendered into the
channel field schema, carrying the same event content (title + monitor body + bounded change
summary, §4.2.1) — not the title alone; `event_id` is available for the ack tool.

### 9.2 Acknowledgement round-trip

1. The agent reads the `<channel … event_id="01J…">` tag and calls
   `agentmon_ack({ event_ids: ["01J…"] })`.
2. The server re-authorizes that `01J…` belongs to the bound workspace's session, then routes through
   the daemon's `events ack` path.
3. The event moves unread → acknowledged (SP4); the claim made by the push did **not** already
   acknowledge it (BP2).

**What this proves:** the two-way reply mechanism maps cleanly onto AgentMon's distinct
claimed-vs-acknowledged states.

## 9. Validation Implications

Transport and integration tests should be able to prove:

- a transport renders a `DeliveryClaim` without re-deriving delivery decisions (same events as the
  runtime emitted);
- surfacing via any transport marks rows claimed but not acknowledged (BP2);
- a fallible transport does not mark a delivery claimed before it surfaces it: a rejected/disconnected
  push leaves the rows unclaimed and eligible for hook fallback, a successful push commits the claim,
  and neither path acknowledges (reserve → commit/release, §4.5.1, issue #300);
- a channel push and the hook path do not double-surface the same event (cross-transport dedup, §4.5),
  including while a reservation is in flight (leased rows are hidden from a concurrent hook claim);
- meta keys are identifier-safe and values are tag-breakout-sanitized (§4.6);
- with the channel transport disabled/blocked, delivery still completes via the hook path with no
  error (§5);
- workspace binding resolves the correct lead session when `W` has one lead, and degrades (no
  ambiguous claim) when `W` has multiple leads (§4.4).
- the full lifecycle (boot, fire, claim, acknowledge, confirm) completes via hooks + CLI alone, with
  no import/start/reference of the channel/MCP code path, and the ack/claim CLI commands drive the
  identical daemon-IPC client functions the MCP tool uses (§6.1).

## 10. Open Questions

- **Resolved (Claude Code 2.1.157; re-confirmed 2.1.160):** a stdio MCP server receives
  `CLAUDE_PROJECT_DIR` (= workspace), has its cwd set to the workspace, inherits
  `CLAUDE_CODE_SESSION_ID`, and can call `roots/list`. The binding strategy in §4.4 is therefore
  confirmed. **Caveat:** `CLAUDE_CODE_SESSION_ID` is _not_ in the documented MCP env contract (mcp.md
  lists only `CLAUDE_PROJECT_DIR` + `roots/list`), so its inheritance is observed-not-contracted and
  host-version-dependent — re-run the `experiments/channel-probe` diagnostic when targeting a new
  host, and keep the workspace-binding fallback (§4.4 #2) as the documented-safe path.
- **Resolved (Claude Code 2.1.160):** `CLAUDE_CODE_SESSION_ID` equals the `hostSessionId` the
  `SessionStart` hook passes to `session open`. The 2.1.160 re-verification above established that
  the env var's value exactly equals the live session id, and the hook (post stdin-input fix, §5.0)
  passes the stdin `session_id` — by the hooks contract, that same live session id. Both transports
  therefore resolve the same identifier. Same caveat as above: the env-var side is
  observed-not-contracted, so re-verify alongside the channel-probe diagnostic on new host versions.
- Decide whether the channel server should open a synthetic workspace-lead session when channels are
  used **without** the hook-driven `session open` flow, or require the hook flow as a precondition.
- **Deferred, not rejected (issue #434): should `hook deliver` auto-acknowledge events claimed by a
  PREVIOUS delivery to the same session when a NEWER delivery is surfaced?** That would make the
  abandoned-claim lifecycle self-healing without any agent cooperation. It is deliberately **not**
  built here. Auto-acking on delivery would collapse two of the three distinct delivery states
  (unread / claimed / acknowledged, [002 §9.4](./002-runtime-delivery.md)) into one: "acknowledged"
  would come to mean "a later delivery happened," not "a recipient handled this," which is precisely
  the distinction acknowledgment exists to carry (BP2 / SP4) and which `events list --unread`,
  `doctor`, and `monitor explain` all report against. It also silently discards the evidence that
  work was surfaced and dropped — the signal issue #425's transport-health surface depends on. The
  cheaper, non-destructive half of the fix (telling the recipient how to acknowledge, §5.1.1) is what
  ships instead; whether to additionally auto-ack is a deliberate model change that needs an explicit
  decision alongside issue #435, not an implementation detail of the delivery renderer.
- **Follow-ups from issue #438.** A channel-native tool and an agent-invocable skill for listing
  unread events and claiming deliveries remain separate proposals. Any such surface would use the
  runtime's session-scoped event pipeline ([002 §12](./002-runtime-delivery.md#12-durable-pending-work-current)).
- **Multi-host (§11):** the concrete per-host lifecycle-hook names, session-identity signals, and
  workspace-binding mechanisms for Codex and Cursor (CLI + desktop) are **not yet pinned** — they
  **MUST** be confirmed with a per-host probe diagnostic (the `experiments/channel-probe` pattern
  generalized) before each host's adapter is marked _current_. §11 fixes the adapter **contract**;
  the probe fills the matrix cells.

## 11. Multi-Host Adapter Matrix (_current / target_)

> **Status: current / target.** Claude Code and the Codex CLI TUI have implemented delivery paths;
> Codex desktop hook delivery and the Cursor adapter remain target. Each current surface requires
> `verified:` references to its implementation, integration test and host evidence. Scope is local
> hosts only ([NP5](./000-principles.md)).

### 11.1 The adapter contract, restated for N hosts

A new host is a **new adapter**, never a change to the runtime core (the host-agnostic-core
invariant, [002 §11.1](./002-runtime-delivery.md), AP3). Each host's adapter **MUST** satisfy the
existing `AgentRuntimeAdapter` contract ([002 §11.1](./002-runtime-delivery.md),
`libs/core/src/adapter/types.ts`) — `name`, `hookEventMap`, `defaultHookStatePath`,
`createSessionInput`, `materializeHookState` — plus provide, for its host, the following **contract
dimensions** (some are implied by the existing members; §11.2 makes them explicit so a matrix cell is
unambiguous):

1. **Lifecycle-event mapping** (`hookEventMap`) — map each of the seven `AgentLifecycleEvent`s
   (`session-opened`, `session-dormant`, `turn-interruptible`, `turn-ended`, `turn-idle`,
   `pre-compact`, `post-compact`) to the host's concrete lifecycle-hook name. A host that lacks an
   analogue for a given event **MUST** omit/degrade that event's delivery rather than invent one
   (the missing lifecycle simply does not fire; the durable event is still recoverable at the next
   supported lifecycle, PP1).
2. **Delivery lifecycle points** — identify which host events correspond to the three
   `DeliveryLifecycle`s (`turn-interruptible`, `turn-idle`, `post-compact`) **and** which of them
   honor **advisory, non-blocking context injection** (the `additionalContext` analogue of §5.4). The
   adapter **MUST** emit delivery only at events that honor advisory injection; emitting at an event
   that ignores it is a silent no-op (the §5.4 rule, generalized).
3. **Session identity** — a documented, stable way to resolve the **host session id**
   (`hostSessionId`) for a given invocation, so events project into the right session
   ([002 §6.1](./002-runtime-delivery.md)). Whether it arrives on **stdin** (Claude hooks, §5.0), in
   an **environment variable** (Claude MCP/channel, §4.4), or by a host-specific mechanism is the
   adapter's concern; the resolved value **MUST** be the same id the session was opened under
   (`session open --host-session-id …`).
4. **Workspace binding** — a documented way to resolve the **workspace path** (`workspacePath`) for
   the invocation (env var, process cwd, an MCP `roots/list` analogue, or an explicit flag), so
   per-workspace daemon isolation ([002 §10.2](./002-runtime-delivery.md)) and workspace-scoped
   projection hold.
5. **Delivery-surface state** (`defaultHookStatePath` / `materializeHookState`) — a per-session state
   location and serialization the host's integration reads (the hook-state file, or the
   host-appropriate equivalent). The default hook-state **path** shape
   (`<workspace>/.agentmonitors/sessions/<encoded-session>/hook-state.json`,
   [002 §11.3](./002-runtime-delivery.md)) is host-generic and SHOULD be reused unless a host
   requires otherwise.
6. **Availability & fallback** — a **portable baseline** transport that always works for the host
   (the hook-state / advisory-injection path, §3/§5), plus any **richer, additive** transport the
   host offers (a channel/MCP-push analogue, §4). The richer transport **MUST** be additive and
   **MUST NOT** change delivery semantics (the generalized NP-CH rule of §6): same events, same
   urgency, same unread/claimed/acknowledged model — only the surface.

### 11.2 Which parts of this document are Claude-specific vs host-generic

A new adapter re-implements the **Claude-specific** rows below and **inherits** the host-generic ones
unchanged. This classification is itself normative: a host-generic rule **MUST NOT** be re-decided
per host, and a Claude-specific rule **MUST NOT** be assumed to hold for another host without a probe.

| Concern                                                                                    | Host-generic (inherited) |  Claude-specific (re-provide per host)   |
| ------------------------------------------------------------------------------------------ | :----------------------: | :--------------------------------------: |
| Transport seam: consume `DeliveryClaim`, don't re-derive (§2)                              |            ✅            |                                          |
| Claimed-not-acknowledged (BP2); lead-only projection ([002 §6](./002-runtime-delivery.md)) |            ✅            |                                          |
| Urgency + lifecycle preservation ([002 §9](./002-runtime-delivery.md))                     |            ✅            |                                          |
| Cross-transport dedup via claimed state (§4.5)                                             |            ✅            |                                          |
| Content safety for any injecting transport (§4.6)                                          |            ✅            |                                          |
| Availability/fallback **principle** (§6, NP-CH generalized)                                |            ✅            |                                          |
| Interpret-adapter boundary exists (§2.1) — tool invocation behind an adapter               |            ✅            | concrete tool/argv is host/user-specific |
| `hookEventMap` **values** ([002 §11.2](./002-runtime-delivery.md))                         |                          |                    ✅                    |
| Hook **stdin** JSON contract: `session_id` / `hook_event_name` / `cwd` (§5.0)              |                          |                    ✅                    |
| Context-event set honoring `additionalContext` + wire shape (§5.1, §5.4)                   |                          |                    ✅                    |
| `<channel>` MCP push mechanism + field schema (§4.1–§4.2)                                  |                          |                    ✅                    |
| Binding signals `CLAUDE_CODE_SESSION_ID` / `CLAUDE_PROJECT_DIR` / `roots/list` (§4.4)      |                          |                    ✅                    |
| Activation packaging (aipm marketplace, `hooks.json`, `.mcp.json`) (§5.6)                  |                          |                    ✅                    |

### 11.3 The matrix

The Codex lifecycle map, CLI hook path and shared-daemon push are implemented. Desktop hook
delivery remains target. The live acceptance record distinguishes app-server push from hook delivery. In its first run the
SessionStart command was run by hand because project hooks were not loaded. In its hook-driven run,
with the workspace trusted and its hooks approved, Codex ran SessionStart, UserPromptSubmit and
SessionEnd itself.

Columns are the six local host surfaces in scope; rows are the §11.1 contract dimensions. The
**Claude Code** column is _current_ today (verified in `libs/core/src/adapter/claude.ts` and §3–§6
above); **Codex** has a current lifecycle map, isolated projection path, and CLI hook implementation;
desktop hook validation remains _target_ pending separate validation. **Cursor** is _target_; the observed desktop
chat was absent from the default control socket (artifact `defaultSocket.desktop`). Cursor's probe
cells require a per-host diagnostic (§11.6).
Codex evidence below refers to [`codex-cli-0.172.0.json`](../../experiments/host-probe/results/codex-cli-0.172.0.json)
(the artifact), with [sightings](../../experiments/host-probe/results/codex-cli-0.172.0-sightings.jsonl).
The hook observations are CLI evidence; desktop hook delivery is a target requiring separate
validation under §11.6.

| Contract dimension                                 | Claude Code (CLI / desktop)                                                                                                                | Codex (CLI / desktop)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Cursor (CLI / IDE)                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **Lifecycle mapping** (`hookEventMap`)             | current — SessionStart / SessionEnd / PreToolUse / Stop / TeammateIdle / PreCompact / PostCompact ([002 §11.2](./002-runtime-delivery.md)) | current CLI map (`verified: experiments/host-probe/results/codex-cli-0.172.0.json`); desktop target — opened: SessionStart; dormant: SessionEnd; interruptible: PreToolUse; ended: Stop; pre/post-compact: PreCompact/PostCompact; omit idle hook. In the CLI probe `hooks.SessionStart.fired`, `hooks.UserPromptSubmit.fired`, `hooks.PreToolUse.fired`, `hooks.PostToolUse.fired`, `hooks.Stop.fired`, `hooks.PreCompact.fired`, `hooks.PostCompact.fired`, and `hooks.SessionEnd.fired` were true; `hooks` lists no idle hook. These mappings are runtime bookkeeping, not proof of advisory delivery.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | _(probe)_ map to Cursor hooks; omit unsupported                      |
| **Delivery lifecycle points + advisory injection** | current — context events `UserPromptSubmit` / `PostToolUse` / `SessionStart` honor `additionalContext` (§5.4)                              | current CLI (`verified: experiments/host-probe/results/codex-cli-0.172.0.json`); desktop target — request `post-compact` at SessionStart and `turn-interruptible` at UserPromptSubmit, PreToolUse and PostToolUse. The CLI artifact reports `hooks.SessionStart.additionalContext`, `hooks.UserPromptSubmit.additionalContext`, `hooks.PreToolUse.additionalContext`, and `hooks.PostToolUse.additionalContext` as `echoed`. `hooks.Stop.additionalContext`, `hooks.PreCompact.additionalContext`, `hooks.PostCompact.additionalContext`, and `hooks.SessionEnd.additionalContext` were untested because valid output had no supported event-specific field; do not inject there. No advisory idle or post-compact hook is established: low work remains unread for the next SessionStart recap or another eligible hook delivery; compact bookkeeping is separate and the next SessionStart provides the recap.                                                                                                                                                                                                                                                                                           | _(probe)_ identify advisory-injection-capable events                 |
| **Session identity** (`hostSessionId`)             | current — stdin `session_id` (hooks, §5.0); `CLAUDE_CODE_SESSION_ID` (MCP, §4.4)                                                           | current CLI input (`verified: experiments/host-probe/results/codex-cli-0.172.0.json`); desktop target — hook stdin `session_id` equals the app-server `threadId` for the observed `codex --remote` session (artifact `identity.defaultSocketEquality`, `identity.defaultSocketRun`); workspace alone does not uniquely identify a thread.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | _(probe)_ host-provided id signal                                    |
| **Workspace binding** (`workspacePath`)            | current — `CLAUDE_PROJECT_DIR` → stdin `cwd` → cwd (§5.0); `roots/list` (§4.4)                                                             | current CLI input and verified binding (`verified: experiments/host-probe/results/codex-cli-0.172.0.json`); desktop target — hook stdin `cwd` (artifact `hooks.SessionStart.stdinFields`, `identity.defaultSocketRun.method`). Multiple threads can share a workspace (`identity.defaultSocketRun.loadedThreadsMatchingWorkspace`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | _(probe)_ env / cwd / workspace-folder analogue                      |
| **Delivery-surface state**                         | current — `hook-state.json` path (§3, [002 §11.3](./002-runtime-delivery.md))                                                              | current CLI path ([verified: Codex adapter](../../libs/core/src/adapter/codex.ts), [adapter tests](../../libs/core/src/adapter/codex.test.ts)); desktop target — use the Codex-specific `codex-sessions` directory; hook `session_id` and `cwd` supply its keys (artifact `hooks.SessionStart.stdinFields`; [002 §11.3](./002-runtime-delivery.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | inherit path shape unless host requires otherwise                    |
| **Portable baseline transport**                    | current — hook-deliver / hook-state (§3, §5)                                                                                               | current CLI hook delivery (`verified: experiments/host-probe/results/codex-cli-0.172.0.json`; [verified: live acceptance #hook-driven-run](../work-records/2026-11-29-codex-live-acceptance.md#hook-driven-run)); desktop validation remains target; the observed limitation is recorded in [verified: live acceptance #desktop](../work-records/2026-11-29-codex-live-acceptance.md#desktop). CLI artifact `hooks.SessionStart.additionalContext`, `hooks.UserPromptSubmit.additionalContext`, `hooks.PreToolUse.additionalContext`, and `hooks.PostToolUse.additionalContext` each report `echoed`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | _(probe)_ hook analogue; else best always-available advisory surface |
| **Richer additive transport**                      | current — Claude channel MCP push (§4)                                                                                                     | current CLI ([verified: live acceptance #tui-push](../work-records/2026-11-29-codex-live-acceptance.md#tui-push)); app-server push for verified CLI lead sessions on the shared control socket (§11.8); the observed desktop has no external endpoint and desktop hook delivery remains target. The measured plain TUI used the shared daemon and its status session ID matched a loaded thread (`surfaces.plainTui.evidence.identity`); the remote TUI's hook ID matched its loaded thread (`identity.defaultSocketRun.result`). The earlier plain TUI was embedded due to `-c` (`defaultSocket.plainTui.cause`). `delivery.combined.steer.response` succeeded and `delivery.combined.steer.marker.present` was true; `delivery.inject.response` succeeded, `delivery.inject.startedDuringObservation` was false for 1,500 ms, and `delivery.inject.marker.present` was true on the next turn. The observed desktop chat was absent from the default socket and used stdio without an external endpoint (`defaultSocket.desktop.result`, `surfaces.desktop.transport`); no IDE extension was tested (`surfaces.ideExtension.result`). Desktop hook delivery remains subject to separate §11.6 validation. | _(probe)_ MCP/push analogue if any; additive only                    |

### 11.4 CLI vs desktop surfaces

Each host is scoped with **two surfaces** (CLI and desktop/IDE). The default rule:

- a host's two surfaces **SHOULD** be served by **one adapter** for that host when they share the
  same lifecycle-hook, session-identity, and workspace-binding mechanisms;
- if a host's CLI and desktop surfaces expose **different** integration mechanisms (e.g. the CLI
  drives stdin hooks while the desktop only offers an MCP/extension surface), the adapter **MUST**
  branch on the surface internally (a `surface: 'cli' | 'desktop'` distinction inside the one
  host adapter) rather than misreport one surface's mechanism for the other. It **MUST NOT** be
  split into two unrelated adapters that duplicate the host's delivery semantics.

One Codex adapter serves these surfaces and MUST branch internally on verified push eligibility.
Plain TUIs without command-line overrides and `--remote` TUIs can use push when their session
binding is verified; embedded TUIs use hooks; the observed desktop has no external endpoint and desktop hook delivery remains unverified. Desktop hook delivery is a target
requiring separate §11.6 validation. The observed desktop chat was absent from the default control
socket and used a bundled app-server (artifact `defaultSocket.desktop`); desktop hooks and an IDE
extension were not tested (`surfaces.ideExtension.result`). If hook mechanisms differ, the adapter
MUST also branch internally for those differences as required above. Other hosts require their own
evidence.

### 11.5 Delivery semantics are invariant across hosts

Adding a host **MUST NOT** change any delivery semantic. For every adapter:

- events, urgency bands, settling, coalescing and claim state follow Claude's
  ([002 §9](./002-runtime-delivery.md)); a host changes the surface and trigger events, not what
  is worth delivering or when it settles (AP3/PP9). Codex app-server push defers standalone normal
  reminders until idle, while Claude can surface them mid-turn ([002 §11.5](./002-runtime-delivery.md#115-codex-adapter-target));
- surfacing marks rows **claimed**, never **acknowledged** (BP2); acknowledgement stays an explicit
  act (SP4);
- only **lead** sessions receive deliveries ([002 §6](./002-runtime-delivery.md));
- the agent-facing verbs and ephemeral-monitor declaration of
  [007](./007-agent-facing-interaction.md) resolve session identity through **this same adapter
  contract** (§11.1 dimension 3), so they work on every host an adapter supports.

Live acknowledgement evidence: [verified: live acceptance #acknowledgement](../work-records/2026-11-29-codex-live-acceptance.md#acknowledgement).
Shared delivery semantics are exercised for both adapters by
[`delivery-parity.integration.test.ts`](../../apps/cli/src/delivery-parity.integration.test.ts),
including installed hook commands, transport timing and restart recovery.

### 11.6 Validation implications

Per [004 §6](./004-validation-testing.md), each host adapter, when it ships, **MUST** carry:

- an **integration test** that drives the host's **real input contract** — the actual lifecycle-hook
  command string(s) and stdin/-env payload shape — end to end (boot, deliver, deregister), the
  [004 §3.5](./004-validation-testing.md) "config-drift" pattern already applied to the Claude
  `hooks.json`, not a hand-built approximation;
- a **binding-probe artifact** (the `experiments/channel-probe` pattern generalized) that records the
  host version and confirms the session-identity and workspace-binding signals the matrix cell
  claims, so an observed-not-contracted signal is re-verifiable on a new host version (the §4.4
  caveat, generalized);
- proof of the **shared delivery semantics** in §11.5: claimed-not-ack behavior (BP2), lead-only
  projection, urgency, settling and coalescing, including the stated host-specific trigger timing.

### 11.7 Bounded Codex ownership diagnostic (partial evidence only)

`experiments/host-probe/codex-owner.mjs` is a read-only diagnostic for an explicitly supplied,
existing App Server control socket and thread id. It initializes the connection, records the
server's self-reported version from `initialize.userAgent`, verifies the id in paginated
`thread/loaded/list`, reads `thread/read.id` and `thread/read.cwd` without turn history, and
rechecks that the thread remains loaded. Missing ownership, malformed responses, connection
failure, bounded-response overflow, or timeout produce refusal. It does not discover endpoints,
start servers, load/resume/fork sessions, send observations, or start/steer/interrupt turns.
Before returning evidence, it checks all failures observed through the final response's parsing
turn and subsequent read continuations. A valid final response cannot override a malformed frame,
peer request, duplicate response, or connection failure already observed in that interval. It
closes after this bounded snapshot; success makes no claim about later unobserved peer activity.

The diagnostic establishes only momentary ownership and metadata as reported by that supplied
server. The separate live CLI evidence is summarized in §11.3; a supported control endpoint for
an existing desktop chat has not been established. Synthetic
socket tests in `experiments/host-probe/codex-owner.test.ts` verify the diagnostic's refusal and
read-only behavior; they do not constitute a live binding-probe artifact or promote any §11.3
Codex matrix cell to _current_. The remaining §11.6 gates and #316 remain open.

<a id="118-codex-app-server-transport-target"></a>

### 11.8 Codex app-server transport (_current / target_)

**Status: current** for daemon binding verification, settled-high active steering,
reservation settlement, and doctor reporting of live binding and verification failure.
Codex 0.172.0 exposes no idle precondition for `thread/inject_items` or `turn/start`.
Idle Codex delivery goes through hooks. `wake-on-delivery` has no effect on Codex 0.172.0.
The transport MUST release idle reservations to hooks, even for `wake-on-delivery: true`.
For example, a normal reservation observed while idle could reach a user turn that starts
before the host accepts an injection. The [source analysis and live race receipts](../work-records/2026-11-29-codex-idle-guarantee.md)
show both active injection and wake steering. Idle wake, supported-host acceptance for idle
injection, and attachment discovery beyond control binding evidence remain target.

The Codex hook opens a lead session without a transport binding and does not
access the shared control socket. Binding verification belongs to this daemon-side
transport. Hook delivery uses `hookSpecificOutput.hookEventName` and
`hookSpecificOutput.additionalContext`, as emitted by `experiments/host-probe/codex-live.mjs`;
the 0.172.0 results artifact reports echoed context at SessionStart,
UserPromptSubmit, PreToolUse and PostToolUse. The pinned app-server schemas
`v2/TurnStartParams.json` and `v2/TurnSteerParams.json` describe app-server
`additionalContext`, not the hook output envelope.

Codex session opens and ends share a per-workspace, per-host-session directory
lock around the end-marker check or update and daemon mutation. Overlapping
mutations serialize in lock-acquisition order; a start whose entry time is not
after an already recorded end is skipped. Readiness waits occur outside the
lock. Acquisition and detached registration IPC are bounded. An orphaned lock
is never removed automatically and degrades that session to best-effort ordering;
lock or marker failures likewise fall back to best-effort hook behavior.
_Current:_ a lock wait inside a hook deadline ends at least 500 ms before the
work cutoff, so registration and deregistration still run behind an orphaned
lock. The advisory host observation that precedes a foreground start waits at
most 100 ms and is skipped if the lock is still held
([#879](https://github.com/mike-north/agentmonitors/issues/879)).

The daemon-side Codex transport, outside the host-agnostic runtime, consumes `DeliveryClaim`s
through §2 and §4.5.1. At session open it records a binding only for a Codex lead session whose
hook `session_id` is verified as a loaded thread on the shared control socket and whose thread
`cwd` matches the session workspace. An unverified or failed mapping MUST disable push for that
session, leaving hooks available. This includes plain TUIs without command-line overrides and
`codex --remote` TUIs when verified. TUIs embedded by `-c`, `--enable`, `--disable`, `--search`,
or `--no-daemon` use hook fallback. The observed desktop has no external endpoint; desktop hook
delivery remains unverified. The surface check measured no overrides, `-c`, and `--no-daemon`; the other override
flags are reported by the product warning (artifact `surfaces.plainTui.attachRule`). No
`agentmonitors codex` launcher is built.

The observed remote TUI loaded project hooks only after folder trust (artifact
`identity.defaultSocketRun.hooks`). Project hooks require folder trust in the target setup.
In the observed remote TUI, Daybreak enabled in the user configuration prevented turns when server
support could not be confirmed. In the observed run, `codex --remote unix://<codex-control-socket> -c daybreak=false`
allowed turns without selecting embedded mode; the socket is the Codex app-server control socket. Folder trust and individual hook approvals are saved in user
configuration. The first live push run registered the session by hand because project hooks were not loaded:
[verified: live acceptance #tui-push](../work-records/2026-11-29-codex-live-acceptance.md#tui-push).
With trust and approval in place, the hooks ran from Codex itself, and an idle thread received a
normal-urgency event at UserPromptSubmit:
[verified: live acceptance #hook-driven-run](../work-records/2026-11-29-codex-live-acceptance.md#hook-driven-run).
In `--remote` mode the app-server daemon runs the hook commands with its own `PATH` (#700).
`init --host codex` MUST print the exact setup step: accept the folder-trust prompt in the Codex
TUI for the workspace so its project hooks can load, and tell the user to approve the individual hooks with `/hooks` (the numbered next steps, [005 §2](./005-cli-reference.md#2-init--bootstrap-the-project-or-scaffold-a-monitor)). `doctor` MUST detect missing trust for
installed workspace hooks. For each Codex session, `doctor` reports the current route separately from
the target attachment mode: push is active-turn-only, verified idle threads need a fresh hook route,
and without a usable hook the route is nothing delivering. For a shared-daemon session with a failed
binding it MUST report the detectable verification failure, including ID, workspace or reconnect
failure. For each reported session, `doctor` MUST also state that idle delivery goes through hooks
and `wake-on-delivery` has no effect on Codex 0.172.0. It MUST retain a known attachment mode when
only the cause is unknown, and name any detectable cause of hooks-only operation, including
command-line override flags, `--no-daemon`, or desktop. For an embedded CLI session it MUST give the remedy: start `codex` without override
flags, or use `codex --remote unix://`. For desktop it MUST describe these as ways to open a CLI
session. An unknown attachment or unverified mapping MUST NOT be reported as push available.
Neither init nor doctor may pass or recommend `--dangerously-bypass-hook-trust`; they
MUST reject or warn on it where they encounter it. They MUST NOT read or copy credentials or
override `CODEX_HOME`.

The workspace installer validates the complete Codex hook file, then merges the seven lifecycle commands into `.codex/hooks.json` without
rewriting existing groups or duplicating equivalent handlers. It refuses the effective Codex home. In a linked worktree it refuses without writing and directs the user to install in the main checkout, create `.codex` in the worktree, enable monitoring there, and approve trust and hooks. The separate doctor installation check reads the actual hook source, including the main checkout for a linked worktree, verifies the worktree layer and opt-in, and reports nested linked layers as unsupported. It checks
only `config.toml` in the resolved Codex home; it checks the `hooks` feature, project trust and
individual normalized hook approvals. A SessionStart observation records only the host kind and
recognized flag names in the session projection. Process inspection is bounded, and missing or
ambiguous ancestry yields unknown. The live route still determines delivery availability; an
embedded mode is reported only when the shared server has confirmed that the thread is not loaded.
Each generated command names the real Node executable and the real CLI entry that performed init,
quoted for Codex's default POSIX hook shell (`$SHELL -lc`, falling back to `/bin/sh`). The launcher is resolved to its CLI rather than persisted as the
entry. Known temporary runner paths and non-filesystem Yarn PnP archives are refused before any
workspace write, because they cannot provide a durable direct Node command. The installer
distinguishes a Yarn `.zip` archive from a directory whose name ends in `.zip`; the directory remains
eligible as a persistent install. Doctor reports the parse error and repair path if either the
selected hooks file or the linked-worktree local hooks file contains invalid JSON, using the error
category and location when available without reproducing source excerpts. It fails when
Codex setup is required by the same evidence used for a missing hook; otherwise it skips with the
fix in the detail. Valid JSON retains schema validation. Codex workspace hooks are POSIX-only for
now; on Windows, use a supported POSIX workspace. Rerunning init migrates equivalent bare
AgentMon commands in place; changed command hashes require fresh approval in Codex. Canonical
commands end with the reserved shell comment `# agentmonitors:codex-hook:v1`, which identifies ownership after removal
of the original installation. Doctor checks the referenced package separately from ownership.
Init and doctor use the same package-identity check; a bundle without the CLI package manifest is
refused before installation.
If removing a duplicate would move an unrelated handler's approval position, init refuses the
merge. Paths containing backslashes or inside the Codex home are refused before writing. Doctor parses
the same command form and checks Node executability, entry availability, package identity and the
first Codex-capable CLI release (0.14.0), using SemVer precedence for a different CLI entry; it reports a different supported installation as
information. Entry identity is compared by real path. The CLI running doctor proves its own
capability even when its package version is below the floor, including unreleased development builds.
The installer writes and syncs a same-directory replacement before renaming it over the workspace hook file, preserving an existing file's mode and avoiding mutation of other hard links. The doctor check treats a Codex lead or an AgentMon Codex hook command as setup evidence; the host-neutral project opt-in alone does not make a missing or unrelated Codex hook file a failure. The `hooks` feature spelling takes precedence over its legacy `codex_hooks` alias.
Once installed Codex hooks establish setup, doctor requires the workspace monitoring opt-in for every checkout. It applies trusted workspace feature settings over the user configuration and reports feature enablement as unconfirmed when a relevant layer cannot be resolved within its read boundary. Init and doctor allow a `.codex` directory symlink only when its target stays inside the checkout and outside the Codex home.
An unconfirmed feature layer does not mask incomplete installation or missing approvals from the inspected user configuration: doctor reports those failures along with the uncertainty. A disabled-feature diagnosis identifies the inspected configuration and notes that a launch profile may override it.
The Desktop probe observed a separate stdio app-server process rather than an in-process Desktop
hook engine; a recognized Desktop parent identifies that case. No argument values or environment
are recorded.

The control socket uses WebSocket framing over a Unix socket. Initialize the JSON-RPC connection
and identify the bound loaded thread and its workspace before sending. On reconnect after a server
or daemon restart, reinitialize and revalidate the binding and current thread/turn state; never send
to a guessed or stale thread. If validation fails, leave delivery to hooks until a valid binding is
available. Schema shapes are pinned in [`schema/codex/0.172.0`](../../experiments/host-probe/schema/codex/0.172.0/).

For a ready reservation, an active turn permits `turn/steer` with its `expectedTurnId`. The runtime supplies the live reservation's wake decision over
its exact row set, including reminder-only rows, under [001 §3.8](./001-monitor-definition.md#38-wake-on-delivery-target).
A direct post or any row without affirmative permission vetoes waking. At idle, `thread/inject_items`
is the non-waking delivery route for a ready reservation, including settled high work. When the
transport does not wake and safe injection is available for the reservation, it MUST inject. An idle batch MAY use
`turn/start` only with that affirmative decision **and** a host-enforced idle precondition or
equivalent serialization that prevents a user turn starting between the idle check and acceptance.
An idle observation alone is insufficient: `turn/start` can steer an already-active turn. For an
idle-only claim, `thread/inject_items` MUST be used only when its idle-race safety has been established
in acceptance, independently of wake permission or support for guarded `turn/start`. When safe
injection for the reservation is unavailable and guarded `turn/start` cannot be used, the transport
MUST release the claim for hooks.
The observed idle injection alone does not establish safety when a user turn starts concurrently.
Acceptance must demonstrate that the supported host prevents an idle-only injected claim from
surfacing in the intervening turn.
A start consumes a model turn and tokens. Normal and low standalone pushes require an idle boundary;
the transport MUST ensure the selected idle operation cannot surface them mid-turn if the state
changes, or release. Settled high may push mid-turn, including its coalesced normal reminder
([002 §9.1.1](./002-runtime-delivery.md#911-cross-monitor-coalescing-window-issue-441)). The
runtime-owned idle claim sequence and Claude timing distinction are specified in
[002 §11.5](./002-runtime-delivery.md#115-codex-adapter-target); the transport MUST NOT rederive claims.

A steer error MUST release its reservation. For an immediate retry, revalidate binding and idle state,
then obtain a fresh reservation through the shared path; send only if that reservation succeeds. A
hook may acquire the rows between release and reacquisition, in which case the push MUST NOT send them.

Apply §4.6 to all injected text. Limit each rendered delivery to 64 KiB UTF-8 and each incoming
frame to 1 MiB; never commit rows omitted from output. If a complete eligible claim cannot fit,
release it for hook fallback rather than silently discarding it. Bound connection, initialization,
and each response to 5 seconds, and keep the entire reservation within its lease ceiling; release
when a bound cannot be met. A matching, valid JSON-RPC success commits the reservation; an error,
timeout, disconnect, or malformed frame releases it. A late response after release MUST NOT commit.
Commit outcomes and restart uncertainty follow §4.5.1: a lost lease permits redelivery, and an
uncertain commit can duplicate a surface rather than lose it. Delivery is at-least-once across such
failure windows, not an exactly-once guarantee.

On restart, an earlier request that was never sent or is known unable to apply cannot surface and
MUST NOT cause a duplicate. A sent request with unknown acceptance can still apply after restart;
it is an at-least-once case under §4.5.1, as is acceptance before restart without a persisted claim.
Unread work remains recoverable and redelivery may duplicate a surface. A live reservation followed
by successful commit still prevents a racing hook from surfacing the same claim.

The in-flight lease and committed claimed state are the shared dedup boundary with hook fallback
(§4.5); neither surfacing nor commit acknowledges any row (BP2). A hook racing a live reservation
cannot surface the same claim. Explicit acknowledgement remains separate. The Codex app-server
transport MUST release any reservation containing a direct post before preparation or send,
including batches that also contain monitor events. The hook path can then prepare and present
the offer under §4.5.1, which defines no restoration after a rejected push.

Transport integration tests MUST verify that a final direct-post offer remains available to hooks
exactly once when the verified client closes before writing. They MUST use a fake app-server that
validates requests against the pinned schema and cover successful active steer, successful safe idle injection, app-server unavailable at
send, Codex restart and reconnect mid-session, and isolation between two independently bound push
sessions. Transport validation MUST cover a user turn starting between idle observation and send and assert
that no idle-only claim surfaces in that intervening turn. Acceptance for safe idle injection MUST
exercise this race against each supported host and establish host-enforced idle safety or equivalent
serialization, rather than relying on an idle-only observation. It MUST also cover an active
normal-only reservation being released and available to a hook without active push reacquisition; a
summary-free opted-in reminder; a mixed reservation whose vetoing row is absent from `events`;
a steer rejected because the fake app-server ended the active turn first, followed by a hook
winning before reacquisition and being the only surface of that delivery; restart with an unsent or known-unable-to-apply
request, sent request of unknown acceptance (including acceptance after restart), and accepted but
uncommitted request as distinct cases; and a hook/push race during a live reservation through successful
commit. Tests MUST check the wake request is absent when the precondition or permission is missing.
An integration test MUST also show a shared-daemon session listed in `thread/loaded/list` receiving
push while an embedded session in the same workspace receives hook fallback when a fresh hook has
reported, or nothing delivering otherwise. Binding validation MUST cover mismatched IDs or workspaces and failed revalidation.

## 12. Transport Health & Heartbeats (_current_ — issue #425)

A transport that is **up** is not a transport that is **delivering**. Both transports can silently
diverge from the workspace they were meant to serve, and every divergence presents identically —
nothing arrives — while every surface looks green. Three distinct instances of this were observed in
a single day of dogfooding: a reaped daemon with no session to revive it; a channel server bound to
the home-directory workspace because the session was launched from `$HOME`; and correct, materialized
events whose reminders were withheld on every lead session by the former `coalesced-until-ack` guard
(002 §9.2/§9.3). The third is the important one: both transports were connected and correctly
configured, and the agent was still never told its PR's CI had broken.

### 12.1 Why each transport needs a heartbeat

The transports have different lifetimes and need records to expose their bindings:

- **`hook deliver`** spawns a fresh CLI per prompt, re-resolving its workspace, socket, and binary
  every time. It self-heals, but leaves no trace — so "are the hooks installed at all?" is
  unanswerable from outside, and "installed but idle" is indistinguishable from "never installed".
- **`channel serve`** is a long-lived MCP subprocess that **freezes** its environment (`HOME`,
  `CLAUDE_PROJECT_DIR`, resolved socket, CLI binary) at session start. It keeps looking connected
  long after any of those stops matching reality.
- **Codex push** runs in the workspace daemon and records each verified lead binding separately.
  Its short lease records transport activity, while the daemon's live verification determines
  whether push is currently available to that lead.

Each therefore writes a **transport heartbeat** naming the process, the exact binary and version
serving it, the environment it resolved, the workspace and socket it bound to, and when it last
actually delivered. `channel serve` refreshes its record on an independent timer (§12.2.1), not only
after each poll settles, and removes it on clean shutdown; `hook deliver` writes one per invocation
once it has resolved a session, plus a second — recording a delivery timestamp only when it actually
wrote output to the host — once it knows whether it surfaced anything. Every write is a
read-modify-write on the delivery timestamp specifically: a write that has nothing new to report
(an empty prompt, a poll cycle with no delivery) preserves whatever `lastDeliveryAt` the prior write
already recorded, rather than resetting it — a per-invocation whole-record overwrite that dropped this
would make `lastDelivery` read `never` on almost every hook invocation, inverting its diagnostic
purpose. The channel records relative socket paths as absolute using the writer's working directory.
It preserves path components for filesystem resolution.

`cliPath` records the invocation path. `cliRealPath` records the real path of the loaded entry at
process startup. Each refresh preserves that identity if the invocation symlink later changes.
Older heartbeats without `cliRealPath` remain readable.

Every write is also atomic and symlink-safe (issue #425 review, round 4), mirroring
`writePrivateFileAtomic` (000, local-permissions.ts): the record is written to a deterministic sibling
temp path, then renamed into place. Because the registry directory predates the 0700-owner-only
migration in some installs, the temp path cannot be trusted blindly — a symlink planted there while
the directory was still permissive would let a plain `writeFileSync` follow it and clobber whatever it
points at. The write therefore removes any pre-existing path at the temp location first (`rm` does not
follow symlinks) and (re)creates it with `O_EXCL`, which refuses to follow a symlink planted between
the two calls, before writing and renaming.

### 12.2.1 The channel heartbeat is not gated on the poll settling

`channel serve`'s heartbeat refreshes on its own timer, independent of how long any single poll's
reserve/commit/release IPC round trip takes. Refreshing only from inside the poll would tie this
transport's liveness signal to the daemon's latency: a daemon wedged longer than the channel's TTL
would make a live, correctly-bound server lapse to `heartbeat-stale` — blaming the transport for the
daemon's outage, the same class of mis-attribution the daemon-unreachable/transport-defect split in
§12.4 exists to avoid elsewhere.

### 12.2 Leases, not just timestamps

**Reaping is a WRITE-path responsibility, never a read.** An expired record is removed only when a
transport writes its own heartbeat — a live process re-registering, which is the genuine
reconciliation event. Reads never mutate the registry. Folding GC into the read made the health
surface destroy the evidence of the failure it had just reported: the first `doctor` reported a
stale channel and exited non-zero, and the second — with the same active lead, the same daemon, and
nothing recovered — found no record, took the "no transport has ever reported in" branch, and exited 0. A dead server appeared fixed purely because somebody looked at it, and `doctor` mutated state,
which 005 §15 says it never does. A lapsed transport therefore keeps reporting its failure on every
health check until something actually re-registers.

Every record carries an explicit `ttlMs` alongside `updatedAt`. A server killed without cleanup
(SIGKILL, host crash) leaves its file behind, so a reader must be able to judge the record dead
**without trusting the writer to have removed it**. Expressing the bound as an owner-declared TTL
rather than a reader-side constant keeps that judgement correct if a future writer heartbeats on a
different cadence, and gives a lease primitive a later daemon-lifetime policy can consume directly.
The channel uses a 30-second TTL by default, well above its refresh cadence. Readers cap a declared
channel TTL at 90 seconds. The hook TTL spans a day to cover pauses between prompts.

**A lapsed record is reaped, not left forever — but only via a write.** The registry is scanned
opportunistically on the WRITE path only (never on read, per the paragraph above); a record found
expired-past-its-own-TTL is still returned to whichever reader observed it in the meantime (so the ONE
report that catches it still reports `heartbeat-stale` accurately, potentially across many `doctor`
runs), but its backing file is removed on a subsequent transport write. A readable channel record
with a valid timestamp is eligible for cleanup when its wall-clock lease and 40 seconds of grace
have expired and its writer's PID is gone. This keeps a clock step from causing another write to
erase a live channel's evidence. A leftover record whose PID has been reused still expires for
daemon reaping if its file stops changing.
Without this, an uncleanly-killed transport's file would sit on disk forever — every subsequent
`doctor` run in that workspace would fail `[heartbeat-stale]` permanently, even long after no lead
session was ever open again, which is precisely the "cry wolf on nothing actually open" outcome the
health surface exists to avoid (005 §15).

For diagnostics and registry cleanup, an unparseable `updatedAt` is stale. For a channel timestamp up to 90 seconds ahead, the reader
uses its observation time as the lease start. This allows for backward clock corrections without
adding the future offset to the lease. Further-ahead channel timestamps are stale. The existing
5-second future tolerance applies to hook and push records.

### 12.3 Registry layout is load-bearing

Records live in a machine-wide registry under the resolved data root
(`<dataRoot>/agentmonitors/transports/`), **not** inside the per-workspace data directory. Storing a
channel heartbeat inside the workspace _it resolved_ would make the most important failure mode
undetectable by construction: a server bound to workspace X could never be seen by a health check
run in workspace Y. A flat registry lets the health surface enumerate every transport on the machine
and match a record to **this** session by host session id, turning "your channel is listening to a
different workspace" from an invisible absence into a reported finding.

**Both transports key their record by host session id when one is known** (`heartbeatKey`, issue #425
review, round 6 follow-up) — `hook deliver` no longer overwrites one workspace-wide record per
prompt. Each active lead's own invocation leaves its own record, bounded by SESSIONS rather than
prompts (a session overwrites only its own record; a stale one is reaped on the next write). This
fixed a permanent false RED: with the OLD workspace-keyed record, two active leads that had both just
run `hook deliver` successfully still produced only one file (the second prompt overwrote the first),
so the every-active-lead-covered rule (§12.5) could never tell that genuine gap apart from a
perfectly healthy multi-session workspace — whichever lead prompted second always read as uncovered.

**Cross-workspace matching, however, still applies only to `channel`.** `channel serve` is one
long-lived process per host session, so matching its record by host session id — across EVERY
workspace, not just this one — is exactly what detects the misbinding case above (§12.1 case 2): a
session whose channel record names a different workspace entirely. `hook` has no analogous
cross-workspace identity to misresolve — it is a fresh process per prompt with nothing that persists
between workspaces — so its heartbeats are still matched same-workspace-only.

**Within that same-workspace pool, `hook` selection is now filtered to ACTIVE leads first, matching
`channel` (issue #425 review, round 8).** Same-workspace is not the same as "evidence for THIS
diagnosis": a closed or non-lead session's still-in-TTL record lives in the same registry entry set
as an active lead's own record, and returning every same-workspace record unfiltered let it poison
the active aggregate — a direct probe with one healthy active-lead record plus one closed-session
record bound to an obsolete socket produced `socket-mismatch` and flipped a healthy workspace's
`reach`/`deliverable` to `none`/`false`. Records naming an ACTIVE lead are preferred; every
same-workspace record is returned only as a fallback when none of them match an active lead, so a
workspace with hook evidence but no lead currently open still shows what it has rather than reporting
"not configured". The every-active-lead-covered rule (§12.5) still needs the full set of ACTIVE lead
ids that have fired hook here, not a single representative — filtering to active-lead matches when
they exist does not reduce that to one, since several active leads each leave their own record.
Applying `channel`'s cross-workspace-first selection to `hook` too would let a session whose hook
last fired in workspace A — now leading workspace B, before its first prompt there — find no matching
record in B's workspace-filtered set at first prompt, when in fact that is the ordinary, self-healing
"not fired yet" case (`hook-lead-uncovered`, §12.5), not a misbinding.

A transport running under a genuinely different `HOME`/`XDG_DATA_HOME` resolves a different data root
and is invisible from here. That case is reported honestly as an **absence** whose wording names the
possibility — never as a clean bill of health.

**The registry key is collision-safe.** A host session id is untrusted input; the key sanitizer both
collapses everything outside a conservative filename allowlist to `_` (so a `/` or `..` cannot escape
the registry directory) AND appends a short hash of the RAW, unsanitized, untruncated id. Without the
hash suffix, two distinct ids that collapse to the same cleaned prefix (`run:1` and `run_1`) — or that
differ only past the truncation point — would silently share one file, letting one session's
heartbeat clobber another's and a reader judge the wrong session's binding.
Codex hook records use a separate filename namespace; existing Claude keys and
record format remain unchanged. Doctor matches hook evidence to the runtime
session ID, so equal host IDs on different adapters do not cover each other.
Legacy Claude records without a runtime session ID retain host-ID matching.
Uncovered hook leads identify the host in mixed workspaces and give that host's
hook remediation. Channel coverage applies to Claude leads, not Codex leads.

### 12.4 What the health surface must report

`agentmonitors doctor` renders the verdict (005 §15, "Delivery transports"). Its contract:

1. Name the listening method — `hook`, `channel`, `both`, or `none`.
2. Report each cause **distinctly**, never collapsed into one generic "unhealthy": an absent daemon,
   a workspace/socket/environment misbinding, muted reminders, and a lapsed heartbeat share only
   their symptom and have entirely different fixes.
3. Attach a concrete remediation — a command or a specific action — to every problem.
4. Separate "which method is listening" from "will anything actually arrive right now". Suppression
   is precisely where those two answers diverge, and reporting only the first is what hid a real CI
   failure.
5. Never report "unknown" as "healthy". Answering (4) requires asking the daemon, per lead session,
   whether a reminder is currently suppressed; if that ASK itself fails (an older daemon rejecting the
   request as unsupported, or a connection error), `doctor` must say so explicitly
   (`delivery-diagnosis-unavailable`, 005 §15) rather than silently treating a failed check the same
   as a check that ran and found nothing — the latter is exactly the false-green issue #425 review
   round 4 found.
6. "One active lead is covered" is not "every active lead is covered", and "the representative record
   is fine" is not "every matching record is fine" (issue #425 review, round 5) — see §12.5.
7. A stale hook record matched to a Codex lead recommends refreshing the Codex hook, including
   `agentmonitors hook deliver --host codex`, rather than Claude-specific setup.
8. The Codex app-server transport writes per-session `codex` records with the shared atomic,
   symlink-safe registry writer and short lease. It refreshes after verifying a live binding and
   records `lastDeliveryAt` after a surface; later refreshes preserve that timestamp. A record
   alone does not prove a current binding: doctor uses the daemon's live verification.
9. Doctor classifies each active Codex lead as app-server push, hook fallback, or nothing delivering.
   Push is active-turn-only, so an idle thread also needs a hook route. Hook fallback requires a fresh, correctly bound heartbeat for that lead; an unavailable push with
   a working hook is degraded and names the reason. The verdict requires a usable route for every
   active lead across hosts. Idle delivery remains subject to the limitation in §11.8.
   An uninspectable registry makes hook evidence `unverified`, not absent; doctor reports the registry
   path, its mode when known, and how a writer or `chmod 700` can restore private access. The verdict
   fails until inspection succeeds. Codex push state is refreshed after the delivery diagnoses.
   A push observation is valid only while its age is less than `CODEX_PUSH_VERIFICATION_TTL_MS`,
   the same 30-second bound as the Codex push heartbeat lease; older or missing observations cannot
   establish push reach and require a fresh hook route. At startup the daemon tightens an owned legacy
   registry before reading leases; an inaccessible or unsafe registry remains a failed inspection.
   A diagnosis connection failure does not prevent the final report attempt. If it succeeds, only
   failures for leads still active in that report remain; if the final report fails, the recipient
   snapshot is unverified even when the earlier live report had no leads.
   A fresh hook heartbeat does not establish hook reach when workspace monitoring is disabled:
   hook invocations stop before contacting the daemon. Independently verified push or channel
   routes are judged separately.
   A prior hook heartbeat also cannot prove current reach if the standard hook's current workspace
   socket is missing or resolves differently from doctor's daemon socket. Doctor resolves these
   separately and reports the mismatch; a separately supplied hook `--socket` override is not
   established by workspace state.
10. Count a channel as listening only on host evidence. A channel heartbeat carries its route
    (`channelRoute`: `state`, `evidence`, `lastConfirmedAt`, §4.5.2); a running channel whose route
    is not `confirmed` is reported as `channel-route-unproven` and is not a listening method (issue
    #535).

A channel server can be coherently bound and still unable to deliver anything: a session launched
from `$HOME` resolves the home-directory workspace, where monitoring is usually not enabled and no
monitors exist. `doctor` MUST flag a live channel bound to a workspace with no enabled project or no
monitors, naming that workspace and the remedy (`channel-workspace`, 005 §15).

### 12.5 Every active lead, not just one — and never a corrupt record (issue #425 review, round 5)

A fifth review round found that "ACTIVE leads only" (round 3) still let a workspace-wide aggregate
misreport per-session facts as a clean bill of health, and that a corrupt or forged record could win
representative selection over a valid one:

- **`hasLeadSession` must mean ACTIVE, consistently, everywhere.** `MonitorDoctorReport.leadSessions`
  includes sessions a prior `session close` already marked `dormant` — durable records the store keeps,
  not sessions with a live host process. `computeTransportHealth`'s own `leadHostSessionIds` input
  (round 3) was already filtered to active sessions, but `doctor`'s OTHER gates (`lead-session`,
  `daemon-reachable`'s idle/fail split, the per-monitor rollup, the JSON `leadSession` field, and the
  delivery-diagnosis fetch) read the unfiltered `hasLeadSession`/`leadSessions` instead — so a closed
  session's leftover, in-TTL heartbeat could read `deliveryWillReachThisSession: 'none'` while
  `lead-session` still reported `pass` for the same run. The ACTIVE lead-session set must be derived
  exactly once and threaded through every one of these consistently; a closed session is `idle`/exit 0
  everywhere, the same as a workspace with no lead session ever registered.
- **A channel record matching one active lead does not prove it matches all of them.** With two active
  leads and a channel heartbeat for only one, "at least one active lead has a matching channel
  heartbeat" is satisfied — the round-4 fix's own bar — while the SECOND active lead has no channel
  listener whatsoever. `channel-lead-uncovered` (005 §15) names every active lead a channel record
  exists for the workspace but not for that lead, and is blocking: it is unioned into the channel's
  problems and, per below, excludes the channel from the listening method.
- **A transport-owned blocking problem on ANY matched record — not just the representative one —
  disqualifies the listening method.** A stale sibling session's `heartbeat-stale` (or the
  `channel-lead-uncovered` problem above) is unioned into `problems` regardless of which record is
  chosen as representative, but "is this transport the listening method" must derive from that SAME
  union, not from the representative record's own staleness alone — otherwise a fresh, healthy
  representative can mask a broken sibling and still report `deliveryWillReachThisSession: 'channel'`,
  `deliverable: true`, and a verdict ending in "(healthy)".
- **Representative selection is freshness-first, not problem-count-first, and both unparseable and
  out-of-tolerance-future timestamps sort as oldest.** Round 4 picked the record with the MOST problems
  as representative, specifically so a broken sibling would be shown rather than hidden — but an
  unparseable `updatedAt` contributes its own `heartbeat-stale` problem, so that same rule could make a
  CORRUPT record the representative even alongside a valid, current one, reporting `running: false` for
  a transport that is actually up. Representative selection is now freshness-first (ties broken by
  problem count), with a corrupt or implausibly-future timestamp — the same conservative direction
  `isHeartbeatStale` already applies — sorting as oldest either way. Nothing is hidden by this: every
  matching record's problems are still unioned into the transport's `problems` regardless of which one
  is chosen as representative.

### 12.6 What a heartbeat cannot prove

During the channels research preview, Claude Code loads the plugin's channel MCP server as a _plain_
MCP server unless the session was started with
`--dangerously-load-development-channels plugin:agentmonitors@agentmonitors` (or the plugin is on the
approved channel allowlist). In that state the server connects and `mcp.notification()` resolves
normally, but the host **never registers a channel listener and drops the events with no error
returned to the server**. "Channel transport: connected" is therefore not sufficient for healthy, and
the server cannot detect the difference from its side.

A heartbeat therefore never proves the route. The route is proven per push from host evidence
([§4.5.2](#452-commit-only-on-host-confirmed-surfacing), issue #535): the channel commits only a push
the host confirmed, and the heartbeat reports the route's state. Until a push is confirmed, the
health surface treats the channel as **not listening** and raises `channel-route-unproven` with the
dev-flag remediation. Delivery can continue through an installed hook route. A model-facing probe
is ruled out (§4.5.2).

### 12.7 A hold's `claimedEventIds` is optional, and neither its absence nor emptiness is ever an ack-all fallback (issue #425 review, rounds 7–8)

`HookDeliveryHold.claimedEventIds` (round 6, §12.4 item 3 / 005 §15 "reminders-suppressed") is
**optional** on the `@agentmonitors/core` public type, not required. A `HookDeliveryDiagnosis`
crosses the daemon IPC boundary, so it can arrive from a build that predates the field entirely — the
type describes what THIS build produces, not what a remote peer actually sent on the wire.

`doctor` must treat a legacy suppressing (`already-claimed` or `coalesced-until-ack`) hold whose
`claimedEventIds` is not a real, NON-EMPTY array of non-empty strings as **diagnosis-unavailable for
that session** (`delivery-diagnosis-unavailable`, §12.4 item 5), never as:

- **A broken command.** Folding a missing field into the same ids list as a genuinely populated one
  renders a malformed, blank `--event-ids  --socket ...` flag — worse than treating it as untrustworthy,
  because it looks like a safe, scoped command while actually being broken.
- **An ack-all fallback.** Falling back to a bare `agentmonitors events ack --session <id>` (no
  `--event-ids`) would re-introduce exactly the blanket-acknowledgement defect round 6 fixed:
  clearing every unread row for the session, including work the agent never claimed or saw. This
  applies equally to a MISSING field (round 7) and to an EMPTY array (round 8): `classifyReminderHold`
  historically returned a `coalesced-until-ack` hold only when at least one event was
  claimed, so a well-formed legacy suppression names at least one id — an empty array reaching
  `doctor` can only mean the value came from something other than that classifier (a malformed daemon
  response, or a hand-built `HookDeliveryHold`) and must be treated exactly like a missing one, not
  folded into the scoped-remediation branch where an empty list renders as "omit the flag" and
  silently falls back to acknowledging every unread event.

An empty array (`[]`) IS still a valid, deliberate signal for `settle-window` holds — nothing is
claimed while pending work merely waits out the settle window — but `settle-window` never reaches
this check at all: only legacy `already-claimed` / `coalesced-until-ack` holds are suppressing transport-health holds.
`no-new-work` with no fresh work is an ordinary backlog, not a transport problem. Only a real, non-empty array of non-empty
strings is trustworthy.

### 12.8 The lease keeps the daemon alive for an idle channel-attached session (issue #435 Option A)

The heartbeat is not only a diagnostic input for the health surface — it is the mechanism that keeps
the daemon alive for the channel's core use case. Spec 006 sells the channel as the push surface for
an **idle** agent, while 002 makes daemon lifetime a function of hook activity; those two contracts,
uncombined, compose to "push works only while the session is active enough not to need it." An idle
listener fires no hooks, so its session goes dormant, the daemon reaps (`--reap-after-ms`, default
5 min), monitors stop ticking, and the channel goes permanently silent — the exact failure observed
in the 2026-07-18 dogfood (issue #435).

Option A resolves this using the lease this section already anticipated (§12.2: "a lease primitive a
later daemon-lifetime policy can consume directly"): **a non-stale `channel` heartbeat for a
workspace counts as reaper activity**, so the daemon stays alive and ticking while a channel server
is attached, even after the session it serves has gone dormant. The reaping contract itself lives in
[002 §10.2](./002-runtime-delivery.md); the properties that matter to the channel transport are:

- **The grace is bounded.** The daemon measures observed leases and the idle interval on its
  elapsed-time clock. A first observation from a potentially live writer and each observed
  refresh grant the capped TTL plus 40 seconds of grace from observation. A matching leftover
  heartbeat from a writer already known to have exited gets only the time remaining on its
  wall-clock lease and grace. Repeated scans of an unchanged heartbeat preserve its deadline
  through wall-clock changes. A shorter replacement or removal leaves previously granted
  protection in force. Once no matching record remains, the next check can start the idle interval.
  Reaping waits for both the outstanding protection and the required idle interval, including any
  boot grace. A channel that leaves no observed record adds no delay.
- **Only the `channel` transport qualifies.** A `hook` heartbeat's 24h TTL would keep the daemon
  alive for a day after a session ended; the hook path is self-healing and needs no persistent
  daemon between prompts, so it never exempts.
- **The channel writer must keep the lease fresh.** `channel serve` refreshes its heartbeat every
  10 seconds on a dedicated timer and after each poll, and removes it on clean shutdown (§12.2.1).
  Previously observed evidence remains subject to the same bounded grace after clean shutdown.
- **Binding uses workspace and socket identity.** An absolute heartbeat socket must match the
  daemon's own socket, including when multiple daemons share a workspace. For a record written by
  an older channel with a relative socket and no writer working directory, the reaper accepts a
  matching workspace because the socket binding cannot be determined from the record.
  Restart channels after upgrading to prevent older processes from deleting a live heartbeat
  after a wall-clock change.
- **A channel-only exemption never sets `hasSeenSession`.** That flag specifically means an actual
  session has been open, and gates the boot-grace window ([002 §10.2](./002-runtime-delivery.md)). A
  channel can attach before any session registers; if it then detaches cleanly before a session ever
  opens, the daemon must still apply `max(reapAfterMs, bootGraceMs)` on the next check, not the
  shorter post-session `reapAfterMs` as if a session had already been seen.
- **A registry read failure (transient `EMFILE`/`EACCES`/etc. on the transport registry directory)
  fails CLOSED, not open:** it is treated as "attached" for that tick only — never as "no channel
  attached" — because a scan that could not run cannot prove a live channel absent, and defaulting
  to "absent" would let the idle clock advance toward reaping a possibly-live channel, which is
  exactly the failure this lease exists to prevent; the next tick re-scans from scratch, so a
  genuinely absent channel resumes normal reaping as soon as reads succeed again.
- **Binding comparisons preserve filesystem identity.** Native path
  resolution follows symlinks before interpreting parent components. If a socket is absent, the
  comparison resolves its parent directory and appends the socket name. A missing workspace or
  an absent socket and parent use the normalized absolute spelling.
  The reaper compares identical spellings directly and resolves aliases in a child process.
  It groups repeated bindings and checks records that share the daemon's workspace or socket
  spelling first. Each idle check submits at most one batch while scheduled observations
  continue. A completed mismatch excludes the binding. An unresolved binding stays eligible
  while its heartbeat is fresh. This applies when the time, record, or native lookup budget
  runs out or the helper pool refuses admission. For example, a slow unrelated alias can use
  most of the batch time while a fresh heartbeat for a later alias still protects its session.
  The reaper uses the same binding decisions when rereading candidate heartbeats and checks
  for newly published heartbeats before stopping. A decision applies only to the record write
  it resolved: a heartbeat replaced or rewritten during the wait is unresolved again and stays
  eligible while fresh, because a restored alias can make the new write match (issue #776). Shutdown interrupts the wait. `doctor`
  reports a socket mismatch when the workspace identities match and the socket identities differ.

### 12.9 Schema versions and unreadable records (_current_)

> Verified: `apps/cli/src/transport-heartbeat.ts` (`canReadHeartbeatRecord`,
> `reapHeartbeatFileIfExpired`, `UNREADABLE_HEARTBEAT_REAP_AGE_MS`);
> `apps/cli/src/transport-heartbeat.test.ts` ("identity-checked heartbeat cleanup",
> "unreadable heartbeat retention"); `apps/cli/src/transport-health.test.ts`;
> `apps/cli/src/commands/transport-health.integration.test.ts` ("keeps unreadable files and reports
> newer formats without changing exit status", "keeps newer-schema diagnostics advisory with an
> active lead session").

`TRANSPORT_HEARTBEAT_SCHEMA_VERSION` changes only for incompatible field changes. On a bump,
`canReadHeartbeatRecord` remains the single shape-and-version interpretation predicate used by
registry reads and cleanup. Older versions, newer versions and malformed shapes are not interpreted;
invalid JSON is likewise unreadable. Readers perform no migration or deletion.

Both paths scan registry filenames ending in `.json`; atomic-write `.tmp` files are excluded.
On the write path, readable records expire according to their own `updatedAt` and `ttlMs` lease.
Unreadable files expire only when their filesystem mtime age is strictly greater than
`UNREADABLE_HEARTBEAT_REAP_AGE_MS` (48 hours, twice `HOOK_HEARTBEAT_TTL_MS`). Their payload's
timestamps and lease fields cannot establish retention. Files exactly at the boundary are retained.
Cleanup reads each candidate through an open descriptor and obtains its device, inode, size and
mtime from `fstat`. Both descriptor and final path observations use bigint stats, retaining the
precision the filesystem reports. Device, size and mtime must always agree. If both inode numbers
are non-zero, they must agree too: device/inode identifies the opened file exactly while its
descriptor remains open. If either inode is zero, ctime and birthtime must agree instead, in
addition to device, size and mtime. Two zero birthtimes agree, while zero versus a reported creation
time does not. An expired file is unlinked only after a matching final `lstat`; a mismatch defers
cleanup to a later pass.

On filesystems without inode identity, this comparison is **best-effort**. Ctime and birthtime can
be unavailable, synthesized or too coarsely resolved to separate files. Equal stat observations
therefore do not prove that the path still holds the file cleanup read. A heartbeat published
between cleanup's first read and its final path check can be removed on these filesystems.
Nanosecond representation does not create identity information the filesystem omitted.

The final path check and unlink are also separate operations on every filesystem, so a replacement
published after that check can be removed even when inode identity is exact. In every case cleanup
creates no files and does not rename records, and the next heartbeat write recreates a removed
record. These removal windows are part of the cleanup contract; writers and cleanup are not
synchronized. Unlink errors leave the original record in place for a subsequent cleanup attempt.

A parsed JSON object with an integer schema version greater than this CLI's version produces
`[heartbeat-newer-schema]`: a transport using a newer record format is present, but this CLI cannot
read it or determine its workspace binding. This advisory replaces empty-registry / not-configured
wording without establishing a listening route or changing doctor exit status. Older and malformed
records retain the existing diagnostic behavior. Doctor never reaps either fresh or old files;
only subsequent transport writes reconcile expired evidence.
